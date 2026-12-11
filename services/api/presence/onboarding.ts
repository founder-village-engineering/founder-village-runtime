import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { bearer, type Identity } from "../../../packages/auth/index.ts";
import {
  COOKIE,
  MAX_SELFIE_BYTES,
  SESSION_SECONDS,
  TOKEN,
  isOnboardingJpeg,
  messages,
  readSession,
  sign,
  tokenHash,
} from "./onboarding-body.ts";
import { presenceObjects } from "./objects.ts";
import { header, rawBodies, samePresenceOrigin } from "./protocol.ts";
import {
  normalizePhone,
  presenceContext,
  presenceTenant,
  publicId,
  type Person,
} from "./store.ts";
import { queueLumaGrant } from "./stripe.ts";

type Invite = Person & {
  invite_id: string;
  source_invite_id: string;
  source_token_hash: string;
  replacement: boolean;
  expires_at: Date | null;
  used_at: Date | null;
  send_lease_until: Date | null;
  membership_ends_at: Date | null;
  admission_status: string | null;
  onboarding_step: string | null;
  member_id: string | null;
  phone_e164: string | null;
  linkedin_url: string | null;
  bio: string | null;
  selfie_object_key: string | null;
  photo_received_email_at: Date | null;
  payment_eligible: boolean | null;
  door_confirmed_at: Date | null;
  terms_signed_at: Date | null;
  consent_at: Date | null;
  consent_version: string | null;
};

async function loadInvite(c: pg.PoolClient, hash: string) {
  const rows = (
    await c.query<Invite>(
      `WITH invites AS (
       SELECT id AS invite_id,id AS source_invite_id,token_hash AS source_token_hash,
         false AS replacement,person_id,expires_at,used_at,send_lease_until
       FROM app.presence_onboarding_invites WHERE tenant_id=$1 AND token_hash=$2 AND revoked_at IS NULL
       UNION ALL
       SELECT r.id,i.id,i.token_hash,true,i.person_id,r.expires_at,r.used_at,i.send_lease_until
       FROM app.presence_onboarding_replacement_invites r JOIN app.presence_onboarding_invites i
         ON (i.tenant_id,i.id,i.token_hash)=(r.tenant_id,r.source_invite_id,r.source_token_hash)
       WHERE r.tenant_id=$1 AND r.token_hash=$2 AND i.revoked_at IS NULL
     )
     SELECT p.*,i.invite_id,i.source_invite_id,i.source_token_hash,i.replacement,i.expires_at,i.used_at,i.send_lease_until
     FROM invites i JOIN app.presence_people p ON p.tenant_id=$1 AND i.person_id=p.id LIMIT 2`,
      [presenceTenant, hash],
    )
  ).rows;
  const row = rows[0];
  if (!row || rows.length !== 1 || !["member", "staff"].includes(row.kind))
    return;
  const status = row.admission_status;
  if (
    !status ||
    ["pending_photo", "photo_review", "door_enrollment_pending"].includes(
      status,
    ) ||
    (["id_sync_pending", "access_active"].includes(status) &&
      (!row.membership_ends_at ||
        row.membership_ends_at.getTime() > Date.now()) &&
      ["wifi", "account", "done"].includes(row.onboarding_step ?? ""))
  )
    return row;
}

function validSession(row: Invite, stamp?: number) {
  return (
    stamp !== undefined &&
    row.used_at?.getTime() === stamp &&
    stamp + SESSION_SECONDS * 1000 > Date.now()
  );
}

function emailOf(input: unknown) {
  const email = typeof input === "string" ? input.trim().toLowerCase() : "";
  return email.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ? email
    : undefined;
}
async function recipient(c: pg.PoolClient, row: Invite) {
  return (
    emailOf(row.email) ??
    (
      await c.query<{ email: string }>(
        "SELECT email FROM app.presence_person_emails WHERE tenant_id=$1 AND person_id=$2 ORDER BY created_at,email",
        [presenceTenant, row.id],
      )
    ).rows
      .map(({ email }) => emailOf(email))
      .find(Boolean)
  );
}
function allowedPhoto(row: Invite) {
  return Boolean(
    row.full_name &&
    row.phone_e164 &&
    row.company &&
    row.linkedin_url &&
    row.bio &&
    row.terms_signed_at &&
    row.consent_at &&
    row.consent_version &&
    (row.admission_status !== "pending_photo" ||
      (row.payment_eligible && !row.facial_id && !row.door_confirmed_at)),
  );
}

function clean(value: unknown, max: number, multiline = false) {
  if (typeof value !== "string") return;
  const text = (multiline ? value.replace(/\r\n?/g, "\n") : value).trim();
  const controls = multiline ? /[\x00-\x09\x0b-\x1f\x7f]/ : /[\x00-\x1f\x7f]/;
  return text && [...text].length <= max && !controls.test(text)
    ? text
    : undefined;
}

async function write(
  c: pg.PoolClient,
  row: Invite,
  fields: Record<string, unknown>,
) {
  const values = Object.entries(fields);
  await c.query(
    `UPDATE app.presence_people SET ${values.map(([key], i) => `${key}=$${i + 3}`).join(",")},updated_at=now()
     WHERE tenant_id=$1 AND id=$2`,
    [presenceTenant, row.id, ...values.map(([, value]) => value)],
  );
}
async function audit(
  c: pg.PoolClient,
  row: Invite,
  action: string,
  from?: string,
  to?: string,
) {
  await c.query(
    `INSERT INTO app.presence_admission_audits (id,tenant_id,at,actor,action,person_ref,from_status,to_status)
     VALUES ($1,$2,now(),'onboarding',$3,$4,$5,$6)`,
    [randomUUID(), presenceTenant, action, publicId(row), from, to],
  );
}
type Mail = { email: string; id: string; url?: string };
async function advance(
  c: pg.PoolClient,
  row: Invite,
  input: Record<string, unknown>,
  identity?: Identity,
): Promise<{ result: string; mail?: Mail }> {
  const step = row.onboarding_step ?? "profile";
  if (step !== input.step) return { result: "step" };
  if (step === "profile") {
    const fullName = clean(input.fullName, 120),
      phone = clean(input.phone, 24),
      company = clean(input.company, 120);
    const bio = clean(input.bio, 280, true),
      linkedin = clean(input.linkedin, 2048)
        ?.split(/[?#]/, 1)[0]
        ?.toLowerCase();
    const phoneE164 =
      phone && /^\+[0-9][0-9 ().-]+$/.test(phone) && normalizePhone(phone);
    if (!fullName || !company || !bio) return { result: "profile" };
    if (!phoneE164 || !/^\+[1-9][0-9]{7,14}$/.test(phoneE164))
      return { result: "phone" };
    if (
      !linkedin ||
      !/^https:\/\/(www\.)?linkedin\.com\/in\/[a-z0-9_%-]{3,100}\/?$/.test(
        linkedin,
      )
    )
      return { result: "linkedin" };
    if (
      (
        await c.query(
          "SELECT 1 FROM app.presence_people WHERE tenant_id=$1 AND id<>$2 AND phone_e164=$3 LIMIT 1",
          [presenceTenant, row.id, phoneE164],
        )
      ).rowCount
    )
      return { result: "phone-taken" };
    await write(c, row, {
      full_name: fullName,
      phone,
      phone_e164: phoneE164,
      company,
      linkedin_url: linkedin,
      bio,
      onboarding_step: "terms",
    });
  } else if (step === "terms") {
    const name = clean(input.signedName, 120);
    if (input.agree !== true || !name) return { result: "terms" };
    await write(c, row, {
      terms_version: "member-terms-1",
      terms_signed_at: new Date(),
      terms_signed_name: name,
      onboarding_step: "consent",
    });
  } else if (step === "consent") {
    if (input.agree !== true) return { result: "consent" };
    await write(c, row, {
      consent_at: new Date(),
      consent_version: "photo-lgpd-1",
      onboarding_step: "photo",
    });
    await audit(c, row, "consent_recorded");
  } else if (step === "wifi") {
    if (!row.selfie_object_key) return { result: "step" };
    await write(c, row, { onboarding_step: "account" });
  } else if (step === "account") {
    const email = await recipient(c, row);
    if (
      !identity ||
      identity.claims.email_verified !== true ||
      !email ||
      emailOf(identity.claims.email) !== email ||
      !row.selfie_object_key
    )
      return { result: "account" };
    const member = (
      await c.query<{ id: string | null }>(
        "SELECT app.current_member_id($1) AS id",
        [presenceTenant],
      )
    ).rows[0]?.id;
    if (!member || (row.member_id && row.member_id !== member))
      return { result: "account" };
    if (
      (
        await c.query(
          `SELECT 1 FROM app.presence_people p WHERE tenant_id=$1 AND id<>$2 AND
       (member_id=$3 OR (p.kind='member' AND NOT $5 AND (lower(email)=$4 OR EXISTS (
          SELECT 1 FROM app.presence_person_emails a WHERE a.tenant_id=p.tenant_id AND a.person_id=p.id AND lower(a.email)=$4
       )))) LIMIT 1`,
          [presenceTenant, row.id, member, email, Boolean(row.member_id)],
        )
      ).rowCount
    )
      return { result: "account" };
    await write(c, row, { member_id: member, onboarding_step: "done" });
    if (
      !row.membership_ends_at ||
      row.membership_ends_at.getTime() > Date.now()
    )
      await queueLumaGrant(c, row.id, true);
    return {
      result: "ok",
      mail: row.photo_received_email_at ? undefined : { email, id: row.id },
    };
  } else return { result: "step" };
  return { result: "ok" };
}

async function deliver(
  db: pg.Pool,
  mail: Mail,
  options: { mailKey?: string; mailFrom?: string },
) {
  if (!options.mailKey || !options.mailFrom) return;
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    headers: {
      authorization: `Bearer ${options.mailKey}`,
      "content-type": "application/json",
      "idempotency-key": mail.url
        ? `presence-resume/${tokenHash(mail.url)}`
        : `presence-complete/${mail.id}`,
    },
    body: JSON.stringify({
      from: options.mailFrom,
      to: mail.email,
      subject: mail.url
        ? "Resume Founder Haus onboarding"
        : "Founder Haus onboarding complete",
      text: mail.url
        ? `Continue your Founder Haus onboarding: ${mail.url}\n\nThis link expires in seven days. If you did not request it, you can ignore this email.`
        : "Your Founder Haus onboarding is complete. This confirmation does not activate door access; the Founder Haus team will let you know when access is ready.",
    }),
  });
  if (!response.ok) throw new Error("Onboarding email delivery failed");
  if (!mail.url)
    await presenceContext(db, "onboarding", true, async (c) => {
      await c.query(
        "UPDATE app.presence_people SET photo_received_email_at=now() WHERE tenant_id=$1 AND id=$2",
        [presenceTenant, mail.id],
      );
    });
}

function finish(reply: FastifyReply, result: string) {
  if (result === "ok") return reply.send({ ok: true });
  if (result === "invalid")
    return reply.code(404).send({ error: "This invitation is not available." });
  if (result === "step")
    return reply
      .code(409)
      .send({ error: "This step has changed. Reload the page to continue." });
  return reply
    .code(400)
    .send({ error: messages[result] ?? "This step is not available." });
}

export function registerOnboarding(
  app: FastifyInstance,
  db: pg.Pool,
  options: {
    origin: string;
    secret: string;
    wifiSsid?: string;
    mailKey?: string;
    mailFrom?: string;
    privateBucket?: string;
  },
) {
  const unavailable = { error: "Onboarding is temporarily unavailable." };
  const invalid = { state: "invalid" };
  const now = Date.now;
  const host = new URL(options.origin).host;
  const send = (mail: Mail) =>
    void deliver(db, mail, options).catch(() =>
      console.error("Presence onboarding email delivery failed"),
    );
  app.register(async (routes) => {
    rawBodies(routes);
    const route = {
      config: { presenceSameOrigin: true },
      onRequest: async (req: FastifyRequest, reply: FastifyReply) => {
        if (req.host !== host) return reply.code(404).send();
        reply.headers({
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        });
        if (!samePresenceOrigin(req, options.origin))
          return reply.code(403).send({ error: "forbidden" });
      },
    };
    routes.setErrorHandler((error: { code?: string }, _req, reply) =>
      error.code === "FST_ERR_CTP_BODY_TOO_LARGE"
        ? reply
            .code(413)
            .send({ error: "Invalid or oversized onboarding submission." })
        : reply.code(503).send(unavailable),
    );
    routes.post(
      "/api/onboarding",
      { ...route, bodyLimit: 8 * 1024 },
      async (req, reply) => {
        let body: Record<string, unknown> = {};
        if (
          /^application\/json(?:\s*;|$)/i.test(header(req, "content-type")) &&
          Buffer.isBuffer(req.body)
        ) {
          try {
            const value: unknown = JSON.parse(req.body.toString("utf8"));
            if (value && typeof value === "object" && !Array.isArray(value))
              body = value as Record<string, unknown>;
          } catch {
            return reply
              .code(400)
              .send({ error: "Invalid or oversized onboarding submission." });
          }
        }
        const action = body.action;
        const token = body.token;
        if (typeof token !== "string" || !TOKEN.test(token)) {
          if (action === "view") return invalid;
          return finish(reply, action === "resume" ? "ok" : "invalid");
        }
        if (options.secret.length < 32)
          return reply.code(503).send(unavailable);
        const hash = tokenHash(token),
          stamp = readSession(header(req, "cookie"), hash, options.secret);
        if (action === "view")
          return presenceContext(db, "onboarding", false, async (c) => {
            const row = await loadInvite(c, hash);
            if (!row) return invalid;
            const step = row.onboarding_step ?? "profile";
            if (!validSession(row, stamp))
              return step !== "done" &&
                !row.used_at &&
                (row.expires_at?.getTime() ?? 0) > now()
                ? { state: "start" }
                : invalid;
            return {
              state: "active",
              step,
              ...(step === "profile"
                ? {
                    profile: {
                      fullName: row.full_name ?? row.name,
                      phone: row.phone_e164 ?? row.phone ?? "",
                      company: row.company ?? "",
                      linkedin: row.linkedin_url ?? "",
                      bio: row.bio ?? "",
                    },
                  }
                : {}),
              ...(step === "account" ? { email: await recipient(c, row) } : {}),
              ...(step === "wifi" ? { ssid: options.wifiSsid } : {}),
            };
          });
        if (action === "start") {
          const started = await presenceContext(
            db,
            "onboarding",
            true,
            async (c) => {
              const row = await loadInvite(c, hash);
              if (
                !row ||
                row.onboarding_step === "done" ||
                row.used_at ||
                (row.expires_at?.getTime() ?? 0) <= now()
              )
                return;
              const at = now();
              const table = row.replacement
                ? "presence_onboarding_replacement_invites"
                : "presence_onboarding_invites";
              await c.query(
                `UPDATE app.${table} SET used_at=$3 WHERE tenant_id=$1 AND id=$2`,
                [presenceTenant, row.invite_id, new Date(at)],
              );
              return at;
            },
          );
          if (!started) return finish(reply, "invalid");
          return finish(
            reply.header(
              "set-cookie",
              `${COOKIE}=${started}.${sign(hash, started, options.secret)}; Path=/api/onboarding; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_SECONDS}`,
            ),
            "ok",
          );
        }
        if (action === "resume") {
          if (options.mailKey && options.mailFrom) {
            const mail = await presenceContext(
              db,
              "onboarding",
              true,
              async (c) => {
                const row = await loadInvite(c, hash);
                const time = now();
                if (
                  !row ||
                  row.onboarding_step === "done" ||
                  (row.send_lease_until?.getTime() ?? 0) > time ||
                  (row.used_at
                    ? validSession(row, row.used_at.getTime())
                    : (row.expires_at?.getTime() ?? 0) > time)
                )
                  return;
                const email = await recipient(c, row);
                if (!email) return;
                const replacement = [randomBytes(32), randomBytes(32)]
                  .map((part) => part.toString("base64url"))
                  .join(".");
                await c.query(
                  "UPDATE app.presence_onboarding_invites SET send_lease_until=now()+interval '10 minutes' WHERE tenant_id=$1 AND id=$2",
                  [presenceTenant, row.source_invite_id],
                );
                await c.query(
                  `INSERT INTO app.presence_onboarding_replacement_invites (id,tenant_id,source_invite_id,source_token_hash,token_hash,expires_at)
               VALUES ($1,$2,$3,$4,$5,now()+interval '7 days')`,
                  [
                    randomUUID(),
                    presenceTenant,
                    row.source_invite_id,
                    row.source_token_hash,
                    tokenHash(replacement),
                  ],
                );
                return {
                  email,
                  id: row.id,
                  url: `${options.origin}/onboarding/${replacement}`,
                };
              },
            );
            if (mail) send(mail);
          }
          return finish(reply, "ok");
        }
        if (action === "advance") {
          if (stamp === undefined) return finish(reply, "invalid");
          if (
            !body.input ||
            typeof body.input !== "object" ||
            Array.isArray(body.input)
          )
            return reply
              .code(400)
              .send({ error: "Enter the required fields." });
          const input = body.input as Record<string, unknown>;
          let identity: Identity | undefined;
          if (input.step === "account") {
            try {
              identity = await bearer(req);
            } catch {
              return reply.code(401).send({ error: messages.account });
            }
          }
          const { result, mail } = await presenceContext(
            db,
            "onboarding",
            true,
            async (c): Promise<{ result: string; mail?: Mail }> => {
              const row = await loadInvite(c, hash);
              return row && validSession(row, stamp)
                ? advance(c, row, input, identity)
                : { result: "invalid" };
            },
            identity?.actor,
          );
          if (mail) send(mail);
          return finish(reply, result);
        }
        return reply.code(400).send({ error: "Unknown onboarding action." });
      },
    );
    routes.post(
      "/api/onboarding/photo",
      { ...route, bodyLimit: MAX_SELFIE_BYTES },
      async (req, reply) => {
        const token = header(req, "x-onboarding-token");
        if (!TOKEN.test(token)) return finish(reply, "invalid");
        if (options.secret.length < 32)
          return reply.code(503).send(unavailable);
        const hash = tokenHash(token),
          stamp = readSession(header(req, "cookie"), hash, options.secret);
        if (stamp === undefined) return finish(reply, "invalid");
        const bytes = req.body;
        if (
          !/^image\/jpeg(?:\s*;|$)/i.test(header(req, "content-type")) ||
          !Buffer.isBuffer(bytes) ||
          !isOnboardingJpeg(bytes)
        )
          return finish(reply, "photo");
        const state = (row: Invite | undefined) =>
          !row || !validSession(row, stamp)
            ? "invalid"
            : row.onboarding_step !== "photo" || !allowedPhoto(row)
              ? "step"
              : "ok";
        const checked = await presenceContext(
          db,
          "onboarding",
          false,
          async (c) => state(await loadInvite(c, hash)),
        );
        if (checked !== "ok") return finish(reply, checked);
        const objects = presenceObjects(options.privateBucket);
        const key = `presence-onboarding/${randomUUID()}.jpg`;
        await objects.put(key, bytes, "image/jpeg");
        const result = await presenceContext(
          db,
          "onboarding",
          true,
          async (c) => {
            const row = await loadInvite(c, hash),
              result = state(row);
            if (result !== "ok" || !row) return result;
            const promote = row.admission_status === "pending_photo";
            await write(c, row, {
              selfie_object_key: key,
              selfie_uploaded_at: new Date(),
              photo_review_at: new Date(),
              onboarding_step: "wifi",
              ...(promote
                ? { admission_status: "photo_review", active: false }
                : {}),
            });
            if (promote)
              await audit(
                c,
                row,
                "status_change",
                "pending_photo",
                "photo_review",
              );
            return "ok";
          },
        );
        if (result !== "ok")
          await objects
            .remove(key)
            .catch(() =>
              console.error("Unused onboarding photo cleanup failed"),
            );
        return finish(reply, result);
      },
    );
  });
}
