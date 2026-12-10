import { randomUUID } from "node:crypto";
import { isIP, SocketAddress } from "node:net";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { header, samePresenceOrigin, signed } from "./protocol.ts";
import {
  addEvent,
  frontDoor,
  nameKey,
  normalizePhone,
  presenceContext,
  presenceTenant,
} from "./store.ts";
import { spDay, spDayEnd, spDayStart } from "./time.ts";
import {
  cookieAttributes,
  kioskPattern,
  maskedEmail,
  parse,
  presenceWelcomeSender,
  seal,
  welcomeCookie,
  type Options,
  type Result,
  type Visit,
} from "./visit-body.ts";

async function allow(
  c: pg.PoolClient,
  visit: Visit,
  ip: string,
  email?: string,
) {
  const suggest = visit.intent === "suggest";
  const scope = suggest
    ? "visita_suggest"
    : visit.intent === "lookup"
      ? "visita_lookup"
      : "visita_checkin";
  const limits = (
    await c.query<{
      ip_short: number;
      ip_day: number;
      email_hour: number;
      email_day: number;
    }>(
      `SELECT count(*) FILTER (WHERE ip=$3 AND at>=now()-$5::interval)::int AS ip_short,
       count(*) FILTER (WHERE ip=$3)::int AS ip_day,
       count(*) FILTER (WHERE email=$4 AND at>=now()-interval '1 hour')::int AS email_hour,
       count(*) FILTER (WHERE email=$4)::int AS email_day
     FROM app.presence_rate_limits WHERE tenant_id=$1 AND scope=$2 AND (ip=$3 OR email=$4)
       AND at>=now()-interval '1 day'`,
      [presenceTenant, scope, ip, email, suggest ? "1 minute" : "10 minutes"],
    )
  ).rows[0];
  if (
    !limits ||
    limits.ip_short >= (suggest ? 120 : 60) ||
    limits.ip_day >= (suggest ? 800 : 500) ||
    limits.email_hour >= 6 ||
    limits.email_day >= 12
  )
    return false;
  await c.query(
    "INSERT INTO app.presence_rate_limits (id,tenant_id,scope,ip,email,at) VALUES ($1,$2,$3,$4,$5,now())",
    [randomUUID(), presenceTenant, scope, ip, email],
  );
  return true;
}

type Guest = {
  id: string;
  name: string;
  email: string | null;
  active: boolean;
  welcome_sent_at: Date | null;
};
async function guestByEmail(c: pg.PoolClient, email: string) {
  return (
    await c.query<Guest>(
      `SELECT p.id,p.name,p.email,p.active,p.welcome_sent_at FROM app.presence_people p WHERE p.tenant_id=$1 AND kind='guest'
       AND (lower(p.email)=$2 OR EXISTS (SELECT 1 FROM app.presence_person_emails a WHERE
            a.tenant_id=p.tenant_id AND a.person_id=p.id AND lower(a.email)=$2)
         OR EXISTS (SELECT 1 FROM app.presence_registered_guests g WHERE
            g.tenant_id=p.tenant_id AND g.person_id=p.id AND lower(g.email)=$2))
       ORDER BY EXISTS (SELECT 1 FROM app.presence_person_emails a WHERE a.tenant_id=p.tenant_id
         AND a.person_id=p.id AND lower(a.email)=$2) DESC, (lower(p.email)=$2) DESC NULLS LAST, created_at,id LIMIT 1`,
      [presenceTenant, email],
    )
  ).rows[0];
}

export function submitVisit(
  db: pg.Pool,
  { visit, ip, emailKey, sendWelcome }: Parameters<Options["submit"]>[0],
): Promise<Result> {
  return presenceContext(db, "visit", true, async (c) => {
    if (!(await allow(c, visit, ip, emailKey))) return { status: "rate" };
    if (visit.intent === "lookup")
      return {
        status: "lookup",
        next: (await guestByEmail(c, visit.email))?.active
          ? "reason"
          : "register",
      };
    const kiosk =
      visit.kiosk &&
      (
        await c.query<{ id: string }>(
          `SELECT id FROM app.entrance_tablets WHERE tenant_id=$1 AND asset='founder-haus'
       AND code=$2 AND expires_at>now()`,
          [presenceTenant, visit.kiosk],
        )
      ).rows[0];
    if (visit.intent === "suggest") {
      return {
        status: "suggest",
        matches: kiosk
          ? (
              await c.query<{ personId: string; name: string; email: string }>(
                `SELECT p.id AS "personId",p.name,p.email FROM app.presence_people p
         WHERE p.tenant_id=$1 AND p.kind='guest' AND p.active AND p.email IS NOT NULL
           AND (starts_with(lower(p.email),$2) OR EXISTS (
             SELECT 1 FROM unnest(regexp_split_to_array(lower(p.name),'\\s+')) AS name_word
             WHERE starts_with(name_word,$2)))
           AND EXISTS (SELECT 1 FROM app.presence_events e WHERE e.tenant_id=p.tenant_id
             AND e.person_id=p.id AND e.area=$3 AND e.type='in')
         ORDER BY starts_with(lower(p.email),$2) DESC,p.name,p.id LIMIT 5`,
                [presenceTenant, visit.prefix, frontDoor],
              )
            ).rows
          : [],
      };
    }
    let person = visit.email ? await guestByEmail(c, visit.email) : undefined;
    if (!person && visit.intent === "known" && kiosk && visit.personId) {
      person = (
        await c.query<Guest>(
          "SELECT id,name,email,active,welcome_sent_at FROM app.presence_people WHERE tenant_id=$1 AND id=$2 AND kind='guest'",
          [presenceTenant, visit.personId],
        )
      ).rows[0];
    }
    if ((person && !person.active) || (!person && visit.intent !== "register"))
      return { status: "unknown" };
    const id = person?.id ?? randomUUID();
    const newGuest = !person;
    if (!person && visit.intent === "register") {
      const name = `${visit.firstName} ${visit.lastName}`;
      person = (
        await c.query<Guest>(
          `INSERT INTO app.presence_people (id,tenant_id,name,full_name,name_key,kind,active,email,phone,phone_e164)
         VALUES ($1,$2,$3,$3,$4,'guest',true,$5,$6,$7) RETURNING id,name,email,active,welcome_sent_at`,
          [
            id,
            presenceTenant,
            name,
            nameKey(name),
            visit.email,
            visit.whatsapp,
            normalizePhone(visit.whatsapp),
          ],
        )
      ).rows[0];
      await c.query(
        `INSERT INTO app.presence_person_emails (id,tenant_id,person_id,email,source) VALUES ($1,$2,$3,$4,'checkin')`,
        [randomUUID(), presenceTenant, id, visit.email],
      );
    }
    const now = Date.now(),
      expires = spDayEnd(now);
    const prior = (
      await c.query(
        `SELECT 1 FROM app.presence_events WHERE tenant_id=$1 AND person_id=$2 AND area=$3 AND source='guest'
       AND type='in' AND at>=$4 AND at<$5 LIMIT 1`,
        [
          presenceTenant,
          id,
          frontDoor,
          new Date(spDayStart(spDay(now))),
          new Date(expires),
        ],
      )
    ).rowCount;
    if (!prior) {
      const host = visit.memberName
        ? (
            await c.query<{ id: string }>(
              `SELECT id FROM app.presence_people WHERE tenant_id=$1 AND name_key=$2 AND active
         AND kind IN ('member','staff') ORDER BY created_at,id LIMIT 1`,
              [presenceTenant, nameKey(visit.memberName)],
            )
          ).rows[0]
        : undefined;
      await addEvent(c, {
        person: id,
        area: frontDoor,
        type: "in",
        at: new Date(now),
        source: "guest",
        device: kiosk ? "platform-tablet" : undefined,
        reason: visit.reason,
        reasonDetail: visit.memberName ?? visit.otherText,
        hostName: visit.memberName,
        hostPerson: host?.id,
        meta:
          visit.intent === "register"
            ? { returning: visit.returning }
            : undefined,
      });
      if (newGuest && visit.intent === "register")
        await c.query(
          `INSERT INTO app.presence_registered_guests
           (tenant_id,person_id,email,first_name,last_name,whatsapp,reason,member_name,other_text,id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            presenceTenant,
            id,
            visit.email,
            visit.firstName,
            visit.lastName,
            visit.whatsapp,
            visit.reason,
            visit.memberName,
            visit.otherText,
            randomUUID(),
          ],
        );
    }
    if (kiosk)
      await c.query(
        "UPDATE app.entrance_tablets SET code=NULL,expires_at=NULL WHERE tenant_id=$1 AND id=$2",
        [presenceTenant, kiosk.id],
      );
    const email = visit.email ?? person?.email;
    const welcome =
      sendWelcome && email && !person?.welcome_sent_at
        ? {
            email,
            firstName:
              newGuest && visit.intent === "register"
                ? visit.firstName
                : (person?.name.split(/\s+/)[0] ?? ""),
          }
        : null;
    if (welcome)
      await c.query(
        "UPDATE app.presence_people SET welcome_sent_at=now() WHERE tenant_id=$1 AND id=$2",
        [presenceTenant, id],
      );
    return {
      status: "checked_in",
      duplicate: Boolean(prior),
      expires,
      welcome,
    };
  });
}

function canonicalIp(address: string) {
  const family = isIP(address);
  if (!family || address.includes("%")) return undefined;
  return new SocketAddress({
    address,
    family: family === 6 ? "ipv6" : "ipv4",
  }).address.replace(/^::ffff:(?=\d+\.)/, "");
}

function visitClientIp(trustedProxyIps: string) {
  const trusted = new Set(
    trustedProxyIps
      .split(",")
      .map((address) => address.trim())
      .filter(Boolean)
      .map((address) => {
        const ip = canonicalIp(address);
        if (!ip) throw new Error("invalid PRESENCE_VISIT_TRUSTED_PROXY_IPS");
        return ip;
      }),
  );
  return (req: FastifyRequest) => {
    const peer = canonicalIp(req.ip) ?? req.ip;
    if (!trusted.has(peer)) return peer;
    const forwarded = header(req, "x-forwarded-for").split(",").at(-1)?.trim();
    return (forwarded && canonicalIp(forwarded)) || peer;
  };
}

export function registerVisit(
  app: FastifyInstance,
  {
    origin,
    secret,
    submit,
    welcome,
    trustedProxyIps = "",
  }: Options & { origin: string; trustedProxyIps?: string },
) {
  const clientIp = visitClientIp(trustedProxyIps);
  app.register(async (routes) => {
    routes.setErrorHandler((error: { code?: string }, _req, reply) =>
      reply
        .code(error.code === "FST_ERR_CTP_BODY_TOO_LARGE" ? 413 : 400)
        .send({ error: "invalid" }),
    );
    routes.post<{ Body: Record<string, unknown> }>(
      "/api/visita",
      {
        bodyLimit: 8 * 1024,
        config: {
          presenceSameOrigin: true,
          rateLimit: { keyGenerator: clientIp },
        },
        onRequest: async (req, reply) => {
          if (req.host !== new URL(origin).host) return reply.code(404).send();
          reply.headers({
            "cache-control": "private, no-store",
            "x-robots-tag": "noindex, nofollow",
          });
          if (!samePresenceOrigin(req, origin))
            return reply.code(403).send({ error: "forbidden" });
        },
      },
      async (req, reply) => {
        const body = req.body;
        if (
          !/^application\/json(?:\s*;|$)/i.test(header(req, "content-type")) ||
          !body ||
          typeof body !== "object" ||
          Array.isArray(body)
        )
          return reply.code(400).send({ error: "invalid" });
        if (body.intent === "reset" && Object.keys(body).length === 1)
          return reply
            .header(
              "set-cookie",
              `fh_visit=0; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; ${cookieAttributes}`,
            )
            .send({ ok: true });
        if (secret.length < 32)
          return reply.code(503).send({ error: "unavailable" });
        const kiosk =
          typeof body.k === "string" && kioskPattern.test(body.k)
            ? body.k
            : undefined;
        const visit = parse(body, kiosk, secret);
        if (!visit)
          return body.intent === "suggest"
            ? { ok: true, suggestions: [] }
            : reply.code(400).send({ error: "invalid" });
        try {
          const result = await submit({
            visit,
            ip: signed(secret, `visita:ip:${clientIp(req)}`),
            emailKey:
              "email" in visit && visit.email
                ? signed(secret, `visita:email:${visit.email}`)
                : undefined,
            sendWelcome: Boolean(welcome),
          });
          if (result.status === "rate")
            return reply
              .header("retry-after", "600")
              .code(429)
              .send({ error: "rate" });
          if (result.status === "lookup")
            return { ok: true, next: result.next };
          if (result.status === "suggest")
            return {
              ok: true,
              suggestions: kiosk
                ? result.matches.map(({ personId, name, email }) => ({
                    name,
                    email: maskedEmail(email),
                    token: seal(secret, kiosk, personId),
                  }))
                : [],
            };
          if (result.status !== "checked_in")
            return reply.code(400).send({ error: "unknown" });
          if (welcome && result.welcome)
            void welcome(result.welcome).catch(() =>
              console.error("Presence welcome email failed"),
            );
          return reply
            .header("set-cookie", welcomeCookie(secret, result.expires))
            .send({ ok: true, duplicate: result.duplicate });
        } catch {
          return reply.code(503).send({ error: "unavailable" });
        }
      },
    );
  });
}

export { presenceWelcomeSender };
