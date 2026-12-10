import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { denied, hash } from "../../packages/auth/index.ts";
import type { CrmHandler } from "./crm.ts";
import {
  found,
  page,
  pageParam,
  required,
  tenantId,
  type AdminContext,
} from "./operations.ts";
import { readPhoto } from "./crm-photos.ts";
import { lockPresenceWrites } from "./presence/store.ts";

const status = z.enum([
  "pending_payment",
  "pending_photo",
  "photo_review",
  "door_enrollment_pending",
  "id_sync_pending",
  "access_active",
  "access_expired",
]);
const tier = z.enum(["nomadic", "residence", "fellow", "other"]);
const source = z.enum(["manual", "stripe", "asaas", "fellow_core"]);
const end = z
  .union([
    z.iso.datetime({ offset: true }).transform((s) => new Date(s)),
    z
      .number()
      .int()
      .min(0)
      .max(253402300799999)
      .transform((n) => new Date(n)),
  ])
  .nullable();
const params = z.object({ personId: z.uuid() });
const summary =
  'id,id AS "personId",name,email,tier,admission_status AS status,membership_source AS source,membership_source AS "membershipSource",(extract(epoch from membership_starts_at)*1000)::float8 AS "startsAt",(extract(epoch from membership_ends_at)*1000)::float8 AS "endsAt",door_revision AS revision';

const invitability = `onboarding_step IS DISTINCT FROM 'done' AND (membership_ends_at IS NULL OR membership_ends_at>now())
  AND (admission_status IS NULL OR admission_status IN ('pending_photo','photo_review','door_enrollment_pending','id_sync_pending','access_active'))`;

const selfieBucket = () => process.env.PRESENCE_ONBOARDING_SELFIE_BUCKET;

async function audit(
  ctx: AdminContext,
  id: string,
  action: string,
  from: string | null,
  to: string | null,
) {
  await ctx.c.query(
    "INSERT INTO app.presence_admission_audits(id,tenant_id,at,actor,action,person_ref,from_status,to_status) VALUES($1,$2,now(),$3,$4,$5,$6,$7)",
    [randomUUID(), tenantId, ctx.actor, action, id, from, to],
  );
}
async function invite(ctx: AdminContext, id: string) {
  const token = Array.from({ length: 2 }, () =>
    randomBytes(32).toString("base64url"),
  ).join(".");
  const origin = new URL(
    process.env.PRESENCE_ONBOARDING_ORIGIN ??
      process.env.PRESENCE_ORIGIN ??
      "https://foundervillage.xyz",
  );
  if (
    origin.protocol !== "https:" &&
    !(process.env.FV_ENV === "local" && origin.protocol === "http:")
  )
    denied(503);
  const url = new URL(`/onboarding/${token}`, origin).href;
  const whatsappUrl = new URL("https://wa.me/");
  whatsappUrl.searchParams.set(
    "text",
    `Olá! Aqui está seu link de onboarding Founder Village: ${url}`,
  );
  const expiresAt = Date.now() + 7 * 86400 * 1000;
  await ctx.c.query(
    `INSERT INTO app.presence_onboarding_invites(id,tenant_id,person_id,token_hash,expires_at,created_at,email_due)
     VALUES($1,$2,$3,$4,$5,now(),false)`,
    [randomUUID(), tenantId, id, hash(token), new Date(expiresAt)],
  );
  return { personId: id, url, whatsappUrl: whatsappUrl.href, expiresAt };
}

export function registerAdmissionRoutes(
  route: (method: "GET" | "POST", path: string, handler: CrmHandler) => void,
) {
  const base = "/memberships";
  route("GET", base, async ({ c }, req) => {
    const input = pageParam
      .extend({ status: status.optional(), tier: tier.optional() })
      .parse(req.query);
    const result = page(
      (
        await c.query(
          `SELECT ${summary},coalesce(payment_eligible,false) AS "paymentEligible",onboarding_step AS "onboardingStep",
      coalesce((SELECT a.status FROM app.member_access a WHERE (a.tenant_id,a.member_id)=(p.tenant_id,p.member_id)),CASE WHEN member_id IS NULL THEN 'not_linked' ELSE 'linked' END) AS "accountStatus",
      (${invitability}) AS "canInvite",
      (${invitability} AND NOT active AND facial_id IS NULL AND door_confirmed_at IS NULL
        AND coalesce(admission_status,'') NOT IN ('id_sync_pending','access_active')) AS "canReset",
      CASE (SELECT j.change FROM app.presence_door_access_jobs j WHERE (j.tenant_id,j.person_id)=(p.tenant_id,p.id) AND j.status='pending' ORDER BY j.updated_at DESC LIMIT 1)
        WHEN 'restored' THEN 'restore_pending' WHEN 'removed' THEN 'removal_pending'
        ELSE CASE WHEN active AND admission_status='access_active' AND door_confirmed_at IS NOT NULL AND facial_id IS NOT NULL
          THEN 'confirmed' ELSE 'not_confirmed' END END AS "doorStatus"
      FROM app.presence_people p WHERE tenant_id=$1 AND kind='member'
      AND ($2::uuid IS NULL OR id>$2) AND ($3::text IS NULL OR admission_status=$3) AND ($4::text IS NULL OR tier=$4)
      ORDER BY id LIMIT 26`,
          [
            tenantId,
            input.cursor ?? null,
            input.status ?? null,
            input.tier ?? null,
          ],
        )
      ).rows,
      25,
    );
    return {
      page: result.page,
      isDone: !result.cursor,
      continueCursor: result.cursor,
    };
  });
  route("POST", base, async (ctx, req, reply) => {
    const input = z
      .object({
        name: required(180),
        email: z.email().max(254),
        tier,
        source,
        endsAt: end,
      })
      .strict()
      .parse(req.body);
    if (input.endsAt && input.endsAt.getTime() <= Date.now()) denied(400);
    const email = input.email.toLowerCase();
    await ctx.c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `presence-admission:${tenantId}`,
    ]);
    const existing = await ctx.c.query(
      `SELECT id FROM app.presence_people WHERE tenant_id=$1 AND (lower(email)=$2 OR lower(name)=lower($3))
      UNION ALL SELECT person_id FROM app.presence_person_emails WHERE tenant_id=$1 AND lower(email)=$2 LIMIT 1`,
      [tenantId, email, input.name],
    );
    if (existing.rows.length) denied(409);
    const person = (
      await ctx.c.query(
        `INSERT INTO app.presence_people(id,tenant_id,name,name_key,kind,active,email,tier,membership_source,
      membership_starts_at,membership_ends_at,admission_status,payment_eligible,onboarding_step,source_uuid,registration_origin)
      VALUES($1,$2,$3,lower($3),'member',false,$4,$5,$6,now(),$7,'pending_photo',true,'profile',$1::uuid::text,'manual') RETURNING ${summary}`,
        [
          randomUUID(),
          tenantId,
          input.name,
          email,
          input.tier,
          input.source,
          input.endsAt,
        ],
      )
    ).rows[0];
    await audit(
      ctx,
      person.id,
      "payment_recorded",
      "pending_payment",
      "pending_photo",
    );
    reply.code(201);
    return { person, ...(await invite(ctx, person.id)) };
  });
  route("POST", base + "/onboarding-links", async (ctx, req) => {
    const { cursor } = pageParam.parse(req.body ?? {});
    await ctx.c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `presence-admission:${tenantId}`,
    ]);
    const result = page(
      (
        await ctx.c.query(
          `SELECT id,name,email FROM app.presence_people WHERE tenant_id=$1 AND kind='member'
      AND admission_status IS NULL AND onboarding_step IS DISTINCT FROM 'done'
      AND (membership_ends_at IS NULL OR membership_ends_at>now()) AND ($2::uuid IS NULL OR id>$2)
      AND NOT app.operations_has_invite(tenant_id,id) ORDER BY id LIMIT 26`,
          [tenantId, cursor ?? null],
        )
      ).rows,
      25,
    );
    const issued = [];
    for (const { id, name, email } of result.page)
      issued.push({ name, email, ...(await invite(ctx, id)) });
    return {
      page: issued,
      isDone: !result.cursor,
      continueCursor: result.cursor,
    };
  });
  for (const action of [
    "onboarding-link",
    "onboarding-reset",
    "term",
    "expire",
    "restore",
  ] as const) {
    route("POST", `${base}/:personId/${action}`, async (ctx, req) => {
      const { personId: id } = params.parse(req.params);
      const reissue =
        action === "onboarding-link" || action === "onboarding-reset";
      if (reissue) await lockPresenceWrites(ctx.c);
      const person = found(
        (
          await ctx.c.query(
            `SELECT admission_status,facial_id,selfie_object_key,active,door_confirmed_at,
        membership_starts_at,membership_ends_at,onboarding_step,payment_eligible,consent_at
        FROM app.presence_people WHERE tenant_id=$1 AND id=$2 AND kind='member' FOR UPDATE`,
            [tenantId, id],
          )
        ).rows[0],
      );
      if (reissue) {
        if (
          person.onboarding_step === "done" ||
          (person.membership_ends_at &&
            person.membership_ends_at <= new Date()) ||
          ![
            null,
            "pending_photo",
            "photo_review",
            "door_enrollment_pending",
            "id_sync_pending",
            "access_active",
          ].includes(person.admission_status)
        )
          denied(409);
        if (action === "onboarding-reset") {
          if (
            person.active ||
            person.facial_id ||
            person.door_confirmed_at ||
            ["id_sync_pending", "access_active"].includes(
              person.admission_status,
            )
          )
            denied(409);
          const next =
            person.admission_status === null ? null : "pending_photo";
          await ctx.c.query(
            `UPDATE app.presence_people SET admission_status=$3,onboarding_step='profile',selfie_object_key=NULL,
            selfie_uploaded_at=NULL,photo_review_at=NULL,terms_version=NULL,terms_signed_at=NULL,terms_signed_name=NULL,
            consent_at=NULL,consent_version=NULL,door_revision=door_revision+1,updated_at=now() WHERE tenant_id=$1 AND id=$2`,
            [tenantId, id, next],
          );
          await audit(
            ctx,
            id,
            "onboarding_reset",
            person.admission_status,
            next,
          );
        }
        await ctx.c.query("SELECT app.invalidate_operations_invites($1,$2)", [
          tenantId,
          id,
        ]);
        return invite(ctx, id);
      }
      const endsAt =
        action === "expire"
          ? new Date()
          : z.object({ endsAt: end }).parse(req.body).endsAt;
      if (action !== "expire" && endsAt && endsAt.getTime() <= Date.now())
        denied(400);
      if (action === "expire" && person.admission_status === "access_expired")
        return { ok: true };
      if (
        (action === "expire" && !person.admission_status) ||
        (action === "restore" &&
          (person.admission_status !== "access_expired" ||
            !person.payment_eligible ||
            !person.consent_at ||
            !person.facial_id ||
            !person.door_confirmed_at ||
            !person.selfie_object_key)) ||
        (action === "term" &&
          (person.admission_status === "access_expired" ||
            !person.membership_starts_at))
      )
        denied(409);
      const next =
        action === "expire"
          ? "access_expired"
          : action === "restore"
            ? "access_active"
            : person.admission_status;
      const changed = (
        await ctx.c.query(
          `UPDATE app.presence_people SET admission_status=$3,membership_ends_at=$4,
        active=CASE WHEN $5='expire' THEN false WHEN $5='restore' THEN true ELSE active END,
        door_revision=door_revision+CASE WHEN $5='term' THEN 0 ELSE 1 END,updated_at=now()
        WHERE tenant_id=$1 AND id=$2 RETURNING ${summary}`,
          [tenantId, id, next, endsAt, action],
        )
      ).rows[0];
      if (action !== "term" && person.facial_id) {
        await ctx.c.query(
          "INSERT INTO app.presence_door_access_jobs(id,tenant_id,person_id,change,status,facial_id) VALUES($1,$2,$3,$4,'pending',$5)",
          [
            randomUUID(),
            tenantId,
            id,
            action === "expire" ? "removed" : "restored",
            person.facial_id,
          ],
        );
      }
      await audit(
        ctx,
        id,
        action === "expire"
          ? "access_revoked"
          : action === "term"
            ? "term_extended"
            : "status_change",
        person.admission_status,
        next,
      );
      return { ok: true, person: changed };
    });
  }
  route("GET", base + "/photo-review", async ({ c }, req) => {
    const { cursor } = pageParam.parse(req.query);
    const result = page(
      (
        await c.query<{ id: string; revision: number }>(
          `SELECT ${summary} FROM app.presence_people WHERE tenant_id=$1 AND admission_status='photo_review'
      AND selfie_object_key IS NOT NULL AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT 16`,
          [tenantId, cursor ?? null],
        )
      ).rows,
      15,
    );
    return {
      page: result.page.map((p) => ({
        ...p,
        url: `/api/admin/founder-village/crm/memberships/${p.id}/photo-review?revision=${p.revision}`,
      })),
      isDone: !result.cursor,
      continueCursor: result.cursor,
    };
  });
  const review = base + "/:personId/photo-review";
  route("GET", review, async ({ c }, req, reply) => {
    const { personId } = params.parse(req.params);
    const { revision } = z
      .object({ revision: z.coerce.number().int().nonnegative() })
      .parse(req.query);
    const photo = found(
      (
        await c.query(
          "SELECT selfie_object_key FROM app.presence_people WHERE tenant_id=$1 AND id=$2 AND admission_status='photo_review' AND door_revision=$3 AND selfie_object_key IS NOT NULL",
          [tenantId, personId, revision],
        )
      ).rows[0],
    );
    const { mime, body } = await readPhoto(
      photo.selfie_object_key,
      selfieBucket(),
    );
    reply
      .header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff")
      .type(mime);
    return body;
  });
  route("POST", review, async (ctx, req) => {
    const { personId } = params.parse(req.params);
    const { revision, decision } = z
      .object({
        revision: z.number().int().nonnegative(),
        decision: z.enum(["approve", "reject"]),
      })
      .parse(req.body);
    const photo = found(
      (
        await ctx.c.query(
          "SELECT selfie_object_key,door_revision,admission_status,payment_eligible FROM app.presence_people WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
          [tenantId, personId],
        )
      ).rows[0],
    );
    if (
      photo.admission_status !== "photo_review" ||
      photo.door_revision !== revision ||
      !photo.selfie_object_key ||
      !photo.payment_eligible
    )
      denied(409);
    const approve = decision === "approve";
    if (
      approve &&
      (await readPhoto(photo.selfie_object_key, selfieBucket())).mime !==
        "image/jpeg"
    )
      denied(409);
    const next = approve ? "door_enrollment_pending" : "pending_photo";
    const person = (
      await ctx.c.query(
        `UPDATE app.presence_people SET admission_status=$3,door_revision=door_revision+1,
      selfie_object_key=CASE WHEN $4 THEN selfie_object_key ELSE NULL END,
      selfie_uploaded_at=CASE WHEN $4 THEN selfie_uploaded_at ELSE NULL END,photo_review_at=now(),
      onboarding_step=CASE WHEN $4 THEN onboarding_step ELSE 'photo' END,updated_at=now()
      WHERE tenant_id=$1 AND id=$2 RETURNING ${summary}`,
        [tenantId, personId, next, approve],
      )
    ).rows[0];
    await audit(ctx, personId, "status_change", "photo_review", next);
    return { person };
  });
}
