import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { denied } from "../../packages/auth/index.ts";
import {
  adminBase,
  adminContext,
  found,
  idParam,
  page,
  pageParam,
  required,
  tenantId,
  text,
  type AdminContext,
} from "./operations.ts";
import { registerAdmissionRoutes } from "./crm-admission.ts";
import { registerCrmPhotos } from "./crm-photos.ts";
import { retryBancoFaceClock } from "./banco.ts";
import { lockPresenceWrites, normalizePhone } from "./presence/store.ts";

export const crmBase = adminBase + "/crm";
const kind = z.enum(["member", "staff", "guest", "unknown"]);
const reason = z.enum(["day_pass", "event", "member_guest", "other"]);
const personFields = z.object({
  name: required(180),
  kind,
  active: z.boolean().optional(),
  email: z
    .union([z.email().max(254), z.literal("").transform(() => null)])
    .nullable(),
  phone: text(60).nullable(),
  company: text(180).nullable(),
  notes: text(5000).nullable(),
  linkedinUrl: z
    .union([
      z.url({ protocol: /^https$/ }).max(500),
      z.literal("").transform(() => null),
    ])
    .nullable(),
  fullName: text(180).nullable(),
  bio: text(3000).nullable(),
  facialId: text(60)
    .transform((value) => value || null)
    .nullable(),
  klausUserId: z
    .union([z.uuid(), z.literal("").transform(() => null)])
    .nullable(),
  emailAliases: z
    .array(
      z
        .email()
        .max(254)
        .transform((value) => value.toLowerCase()),
    )
    .max(50),
  facialAliases: z.array(required(60)).max(50),
});
const personColumns =
  'id, name, kind, active, email, phone, company, notes, linkedin_url AS "linkedinUrl", photo_version AS "photoVersion"';
const directoryColumns = `p.id AS "personId",p.full_name AS "fullName",p.bio,p.facial_id AS "facialId",p.member_id AS "klausUserId",
  coalesce(p.photo_url LIKE 'https://%',false) AS "hasExternalPhoto",
  EXISTS (SELECT 1 FROM app.presence_person_photos a WHERE (a.tenant_id,a.person_id)=(p.tenant_id,p.id)) AS "hasPhoto",
  ARRAY(SELECT DISTINCT a.email FROM app.presence_person_emails a WHERE (a.tenant_id,a.person_id)=(p.tenant_id,p.id)
    AND lower(a.email) IS DISTINCT FROM lower(p.email) ORDER BY a.email) AS "emailAliases",
  ARRAY(SELECT DISTINCT a.facial_id FROM app.presence_person_facial_ids a WHERE (a.tenant_id,a.person_id)=(p.tenant_id,p.id)
    AND a.facial_id IS DISTINCT FROM p.facial_id ORDER BY a.facial_id) AS "facialAliases"`;
const guestColumns =
  'id, id AS "_id", person_id AS "personId", first_name AS "firstName", last_name AS "lastName", email, whatsapp, reason, member_name AS "memberName", other_text AS "otherText", (extract(epoch from created_at)*1000)::float8 AS "createdAt"';

async function directoryPerson(c: pg.PoolClient, id: string) {
  return found(
    (
      await c.query(
        `SELECT ${personColumns},${directoryColumns} FROM app.presence_people p WHERE tenant_id=$1 AND id=$2`,
        [tenantId, id],
      )
    ).rows[0],
  );
}

async function updateAliases(
  ctx: AdminContext,
  id: string,
  input: Partial<z.output<typeof personFields>>,
) {
  if (input.emailAliases !== undefined) {
    await ctx.c.query(
      `DELETE FROM app.presence_person_emails a USING app.presence_people p
      WHERE (a.tenant_id,a.person_id)=(p.tenant_id,p.id) AND p.tenant_id=$1 AND p.id=$2
      AND lower(a.email) IS DISTINCT FROM lower(p.email) AND NOT lower(a.email)=ANY($3::text[])`,
      [tenantId, id, input.emailAliases],
    );
    await ctx.c.query(
      `INSERT INTO app.presence_person_emails(id,tenant_id,person_id,email,source)
      SELECT gen_random_uuid(),$1,$2,email,'admin' FROM (SELECT DISTINCT unnest($3::text[]) AS email) wanted
      WHERE NOT EXISTS (SELECT 1 FROM app.presence_person_emails a WHERE a.tenant_id=$1 AND a.person_id=$2 AND lower(a.email)=wanted.email)`,
      [tenantId, id, input.emailAliases],
    );
  }
  if (input.facialAliases !== undefined || input.facialId) {
    const faces = [
      ...(input.facialAliases ?? []),
      ...(input.facialId ? [input.facialId] : []),
    ];
    const conflicts = await ctx.c.query(
      `SELECT 1 FROM app.presence_people WHERE tenant_id=$1 AND id<>$2 AND facial_id=ANY($3::text[])
      UNION ALL SELECT 1 FROM app.presence_person_facial_ids WHERE tenant_id=$1 AND person_id<>$2 AND facial_id=ANY($3::text[])`,
      [tenantId, id, faces],
    );
    if (conflicts.rowCount) denied(409);
  }
  if (input.facialAliases !== undefined) {
    await ctx.c.query(
      `DELETE FROM app.presence_person_facial_ids a USING app.presence_people p
      WHERE (a.tenant_id,a.person_id)=(p.tenant_id,p.id) AND p.tenant_id=$1 AND p.id=$2
      AND a.facial_id IS DISTINCT FROM p.facial_id AND NOT a.facial_id=ANY($3::text[])`,
      [tenantId, id, input.facialAliases],
    );
    await ctx.c.query(
      `INSERT INTO app.presence_person_facial_ids(id,tenant_id,person_id,facial_id)
      SELECT gen_random_uuid(),$1,$2,face FROM (SELECT DISTINCT unnest($3::text[]) AS face) wanted
      WHERE NOT EXISTS (SELECT 1 FROM app.presence_person_facial_ids a WHERE a.tenant_id=$1 AND a.person_id=$2 AND a.facial_id=wanted.face)`,
      [tenantId, id, input.facialAliases],
    );
  }
}
const visitProfile = z
  .object({
    firstName: required(80),
    lastName: required(80),
    email: z
      .email()
      .max(120)
      .transform((email) => email.toLowerCase()),
    whatsapp: text(40).refine(
      (value) =>
        !value ||
        (/^\+?[0-9][0-9 ().-]*$/.test(value) &&
          /^\d{8,15}$/.test(value.replace(/\D/g, ""))),
    ),
  })
  .strict();
const eventColumns =
  'e.id, e.person_id AS "personId", p.name, p.kind, e.area, e.type, e.at, e.source, e.reason, e.reason_detail AS "reasonDetail", e.host_person_id AS "hostPersonId", e.host_member_name AS "hostMemberName"';
const retryableClock = `(status IN ('failed_auth','failed_request')
  OR (status='pending' AND last_error IS NOT NULL AND updated_at<=now()-interval '2 minutes'
    AND (attempts>=5 OR last_error IN ('hub_429','hub_5xx','network'))))`;
const clockSummary = `id,person_id AS "personId",slug,sp_day::text AS date,sp_day::text AS "spDay",
  clock_hhmm AS at,clock_hhmm AS "clockHhmm",status,attempts,last_error AS "lastError",${retryableClock} AS retryable`;

async function lockEvents(c: pg.PoolClient) {
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `presence-events:${tenantId}`,
  ]);
}

async function guestDeletable(c: pg.PoolClient, person: string, ids: string[]) {
  const { rows } = await c.query<{ allowed: boolean }>(
    "SELECT app.operations_guest_deletable($1,$2,$3) AS allowed",
    [tenantId, person, ids],
  );
  return rows[0]?.allowed === true;
}

type Movement = {
  id: string;
  personId: string;
  name: string;
  kind: string;
  area: string;
  type: string;
  at: Date;
  source: string | null;
  reason: string | null;
  reasonDetail: string | null;
  hostMemberName: string | null;
};
async function visitPair(c: pg.PoolClient, id: string) {
  const events = `SELECT ${eventColumns} FROM app.presence_events e JOIN app.presence_people p
    ON p.tenant_id=e.tenant_id AND p.id=e.person_id`;
  const movement = found(
    (
      await c.query<Movement>(
        `${events} WHERE e.tenant_id=$1 AND e.id=$2 AND e.type IN ('in','out')`,
        [tenantId, id],
      )
    ).rows[0],
  );
  const after = movement.type === "in";
  const neighbor = (
    await c.query<Movement>(
      `${events} WHERE e.tenant_id=$1 AND e.person_id=$2 AND e.area=$3 AND e.type IN ('in','out')
    AND (e.at,e.seq) ${after ? ">" : "<"} (SELECT at,seq FROM app.presence_events WHERE tenant_id=$1 AND id=$4)
    ORDER BY e.at ${after ? "ASC" : "DESC"},e.seq ${after ? "ASC" : "DESC"} LIMIT 1`,
      [tenantId, movement.personId, movement.area, id],
    )
  ).rows[0];
  return {
    movement,
    entry: after ? movement : neighbor?.type === "in" ? neighbor : null,
    exit: after ? (neighbor?.type === "out" ? neighbor : null) : movement,
  };
}

export type CrmHandler = (
  ctx: AdminContext,
  req: FastifyRequest,
  reply: FastifyReply,
) => Promise<unknown>;
export async function crmAudit(
  ctx: AdminContext,
  action: string,
  person: string,
  fields: string[],
  event?: string,
  outcome = "updated",
) {
  await ctx.c.query(
    "INSERT INTO app.presence_admin_audits(id,tenant_id,at,actor,action,person_ref,fields,event_ref,outcome) VALUES($1,$2,now(),$3,$4,$5,$6,$7,$8)",
    [
      randomUUID(),
      tenantId,
      ctx.actor,
      action,
      person,
      fields,
      event ?? null,
      outcome,
    ],
  );
}

export function registerCrmRoutes(app: FastifyInstance, db: pg.Pool) {
  const route = (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    run: CrmHandler,
  ) =>
    app.route({
      method,
      url: crmBase + url,
      handler: (req, reply) =>
        adminContext(db, req, (ctx) => run(ctx, req, reply)),
    });

  route("GET", "/agora", async ({ c }) => ({
    rows: (
      await c.query(
        `
      WITH latest AS (
        SELECT DISTINCT ON (person_id) person_id, type, at, area, id FROM app.presence_events
        WHERE tenant_id=$1 AND area='front-door' AND type IN ('in','out')
        ORDER BY person_id, at DESC, seq DESC
      )
      SELECT e.id, e.person_id AS "personId", p.name, p.kind, e.at, e.area, e.type
      FROM latest e JOIN app.presence_people p ON p.tenant_id=$1 AND p.id=e.person_id
      WHERE p.active AND (e.type='in' OR e.at >= now()-interval '24 hours')
      ORDER BY e.type='in' DESC, e.at DESC, e.id LIMIT 200`,
        [tenantId],
      )
    ).rows,
  }));
  const peopleQuery = pageParam.extend({
    q: text(100).optional(),
    kind: kind.optional(),
  });
  const listPeople = async (
    ctx: AdminContext,
    req: FastifyRequest,
    picker: boolean,
  ) => {
    const { q, kind, cursor } = peopleQuery.parse(req.query);
    if (picker && !q) denied(400);
    const { rows } = await ctx.c.query(
      `SELECT ${picker ? "id, name, kind" : personColumns + "," + directoryColumns}
      FROM app.presence_people p WHERE tenant_id=$1 AND ($2::uuid IS NULL OR id > $2)
      AND ($3::text IS NULL OR strpos(lower(name),lower($3)) > 0)
      AND ($4::text IS NULL OR kind=$4) AND (NOT $5::boolean OR active)
      ORDER BY id LIMIT 21`,
      [tenantId, cursor ?? null, q || null, kind ?? null, picker],
    );
    const result = page(rows);
    return {
      people: result.page,
      ...(picker ? {} : { cursor: result.cursor }),
    };
  };
  route("GET", "/people/picker", (ctx, req) => listPeople(ctx, req, true));
  route("GET", "/people", (ctx, req) => listPeople(ctx, req, false));
  route("POST", "/people", async (ctx, req, reply) => {
    const input = personFields
      .partial()
      .required({ name: true, kind: true })
      .strict()
      .parse(req.body);
    const { rows } = await ctx.c.query(
      `
      INSERT INTO app.presence_people(id,tenant_id,name,name_key,kind,active,email,phone,company,notes,linkedin_url,full_name,bio,facial_id,member_id)
      VALUES($1,$2,$3,lower($3),$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [
        randomUUID(),
        tenantId,
        input.name,
        input.kind,
        input.active ?? true,
        input.email?.toLowerCase() ?? null,
        input.phone ?? null,
        input.company ?? null,
        input.notes ?? null,
        input.linkedinUrl ?? null,
        input.fullName ?? null,
        input.bio ?? null,
        input.facialId ?? null,
        input.klausUserId ?? null,
      ],
    );
    await updateAliases(ctx, rows[0].id, input);
    await crmAudit(ctx, "person_create", rows[0].id, Object.keys(input));
    reply.code(201);
    return { person: await directoryPerson(ctx.c, rows[0].id) };
  });
  route("PATCH", "/people/:id", async (ctx, req) => {
    const { id } = idParam.parse(req.params);
    const input = personFields.partial().strict().parse(req.body);
    if (input.facialId !== undefined) {
      const current = found(
        (
          await ctx.c.query(
            `SELECT facial_id, admission_status IS NOT NULL OR door_confirmed_at IS NOT NULL AS managed
             FROM app.presence_people WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
            [tenantId, id],
          )
        ).rows[0],
      );
      if (
        current.managed &&
        current.facial_id !== null &&
        current.facial_id !== input.facialId
      )
        denied(409);
    }
    const columns = {
      name: "name",
      kind: "kind",
      active: "active",
      email: "email",
      phone: "phone",
      company: "company",
      notes: "notes",
      linkedinUrl: "linkedin_url",
      fullName: "full_name",
      bio: "bio",
      facialId: "facial_id",
      klausUserId: "member_id",
    } as const;
    const keys = Object.keys(input);
    if (!keys.length) denied(400);
    const fields = keys.filter((key): key is keyof typeof columns =>
      Object.hasOwn(columns, key),
    );
    const values = fields.map((key) =>
      key === "email" ? (input.email?.toLowerCase() ?? null) : input[key],
    );
    const { rows } = await ctx.c.query(
      `UPDATE app.presence_people SET updated_at=now()
      ${fields.map((key, i) => `,${columns[key]}=$${i + 3}`).join("")}
      ${input.name === undefined ? "" : `,name_key=lower($${fields.indexOf("name") + 3})`}
      WHERE tenant_id=$1 AND id=$2 RETURNING id`,
      [tenantId, id, ...values],
    );
    found(rows[0]);
    await updateAliases(ctx, id, input);
    await crmAudit(ctx, "person_update", id, keys);
    return { person: await directoryPerson(ctx.c, id) };
  });
  route("DELETE", "/people/:id", async (ctx, req) => {
    const { id } = idParam.parse(req.params);
    const { expectedActive } = z
      .object({ expectedActive: z.boolean().optional() })
      .parse(req.body ?? {});
    const current = found(
      (
        await ctx.c.query(
          "SELECT active,kind,admission_status FROM app.presence_people WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
          [tenantId, id],
        )
      ).rows[0],
    );
    if (expectedActive !== undefined && expectedActive !== current.active)
      denied(409);
    if (
      current.kind === "member" &&
      current.admission_status === "access_active"
    )
      denied(409);
    await ctx.c.query(
      "UPDATE app.presence_people SET active=false,updated_at=now() WHERE tenant_id=$1 AND id=$2",
      [tenantId, id],
    );
    await crmAudit(ctx, "person_delete", id, ["active"]);
    return { deleted: true };
  });
  route("POST", "/people/:id/link", async (ctx, req) => {
    const { id } = idParam.parse(req.params);
    const { targetId } = z.object({ targetId: z.uuid() }).parse(req.body);
    if (id === targetId) denied(400);
    await lockPresenceWrites(ctx.c);
    const { rows } = await ctx.c.query(
      "SELECT id,kind,active,member_id,facial_id FROM app.presence_people WHERE tenant_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE",
      [tenantId, [id, targetId]],
    );
    const source = found(rows.find((row) => row.id === id));
    const target = found(rows.find((row) => row.id === targetId));
    if (
      source.kind !== "unknown" ||
      !source.active ||
      source.member_id ||
      target.kind === "unknown" ||
      !target.active
    )
      denied(409);
    await ctx.c.query(
      "UPDATE app.presence_events SET person_id=$3 WHERE tenant_id=$1 AND person_id=$2",
      [tenantId, id, targetId],
    );
    for (const relation of [
      "presence_person_emails",
      "presence_person_facial_ids",
    ]) {
      await ctx.c.query(
        `UPDATE app.${relation} SET person_id=$3 WHERE tenant_id=$1 AND person_id=$2`,
        [tenantId, id, targetId],
      );
    }
    if (source.facial_id !== null && source.facial_id !== target.facial_id)
      await ctx.c.query(
        `INSERT INTO app.presence_person_facial_ids(id,tenant_id,person_id,facial_id)
        SELECT gen_random_uuid(),$1,$2,$3
        WHERE NOT EXISTS (SELECT 1 FROM app.presence_person_facial_ids
          WHERE tenant_id=$1 AND person_id=$2 AND facial_id=$3)`,
        [tenantId, targetId, source.facial_id],
      );
    await ctx.c.query(
      "UPDATE app.presence_people SET active=false,facial_id=NULL,updated_at=now() WHERE tenant_id=$1 AND id=$2",
      [tenantId, id],
    );
    await crmAudit(ctx, "person_link", id, ["personId", "active", "facialId"]);
    return { person: await directoryPerson(ctx.c, targetId) };
  });
  route("GET", "/guests", async ({ c }, req) => {
    const { cursor } = pageParam.parse(req.query);
    const result = page(
      (
        await c.query(
          `SELECT ${guestColumns} FROM app.presence_registered_guests
      WHERE tenant_id=$1 AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT 21`,
          [tenantId, cursor ?? null],
        )
      ).rows,
    );
    return { guests: result.page, cursor: result.cursor };
  });
  route("PATCH", "/guests/:id", async (ctx, req) => {
    const { id } = idParam.parse(req.params);
    const input = z
      .object({
        firstName: required(100),
        lastName: required(100),
        email: z.email().max(254),
        whatsapp: text(60),
        reason,
        memberName: text(180),
        otherText: text(500),
      })
      .partial()
      .strict()
      .parse(req.body);
    const guest = found(
      (
        await ctx.c.query(
          `UPDATE app.presence_registered_guests SET
      first_name=COALESCE($3,first_name),last_name=COALESCE($4,last_name),email=COALESCE($5,email),
      whatsapp=COALESCE($6,whatsapp),reason=COALESCE($7,reason),member_name=COALESCE($8,member_name),
      other_text=COALESCE($9,other_text),updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING ${guestColumns}`,
          [
            tenantId,
            id,
            input.firstName ?? null,
            input.lastName ?? null,
            input.email?.toLowerCase() ?? null,
            input.whatsapp ?? null,
            input.reason ?? null,
            input.memberName ?? null,
            input.otherText ?? null,
          ],
        )
      ).rows[0],
    );
    const name =
      input.firstName !== undefined || input.lastName !== undefined
        ? `${guest.firstName} ${guest.lastName}`.trim()
        : null;
    const email = input.email === undefined ? null : guest.email;
    const phoneChanged = input.whatsapp !== undefined;
    const phone = guest.whatsapp || null;
    if (name !== null || email !== null || phoneChanged) {
      const { rowCount } = await ctx.c.query(
        `UPDATE app.presence_people SET
        name=COALESCE($3,name),full_name=COALESCE($3,full_name),name_key=COALESCE(lower($3),name_key),
        email=COALESCE($4,email),phone=CASE WHEN $5 THEN $6 ELSE phone END,
        phone_e164=CASE WHEN $5 THEN $7 ELSE phone_e164 END,updated_at=now()
        WHERE tenant_id=$1 AND id=$2 AND kind='guest'`,
        [
          tenantId,
          guest.personId,
          name,
          email,
          phoneChanged,
          phone,
          phoneChanged ? normalizePhone(phone) : null,
        ],
      );
      if (!rowCount) denied(404);
    }
    await crmAudit(ctx, "guest_update", guest.personId, Object.keys(input));
    return { guest };
  });
  route("DELETE", "/guests/:id", async (ctx, req) => {
    const { id } = idParam.parse(req.params);
    const guest = found(
      (
        await ctx.c.query(
          "DELETE FROM app.presence_registered_guests WHERE tenant_id=$1 AND id=$2 RETURNING person_id",
          [tenantId, id],
        )
      ).rows[0],
    );
    await crmAudit(
      ctx,
      "guest_delete",
      guest.person_id,
      [],
      undefined,
      "deleted",
    );
    return { deleted: true };
  });
  route("POST", "/checkin", async (ctx, req) => {
    const { personId, type } = z
      .object({ personId: z.uuid(), type: z.enum(["in", "out"]) })
      .parse(req.body);
    await lockEvents(ctx.c);
    const person = found(
      (
        await ctx.c.query(
          "SELECT name,kind FROM app.presence_people WHERE tenant_id=$1 AND id=$2 AND active FOR UPDATE",
          [tenantId, personId],
        )
      ).rows[0],
    );
    const row = found(
      (
        await ctx.c.query(
          `INSERT INTO app.presence_events(id,tenant_id,person_id,seq,area,type,at,source)
      SELECT $1,$2,$3,COALESCE(max(seq),0)+1,'front-door',$4,now(),'admin' FROM app.presence_events WHERE tenant_id=$2
      RETURNING id,person_id AS "personId",area,type,at,source`,
          [randomUUID(), tenantId, personId, type],
        )
      ).rows[0],
    );
    await crmAudit(ctx, "visit_create", personId, ["type"], row.id);
    return { row: { ...row, ...person } };
  });
  route("GET", "/face-clocks", async ({ c }) => ({
    rows: (
      await c.query(
        `SELECT ${clockSummary} FROM app.presence_face_clock_ins WHERE tenant_id=$1
      AND (status IN ('failed_auth','failed_request') OR (status='pending' AND last_error IS NOT NULL))
      ORDER BY updated_at DESC,id LIMIT 20`,
        [tenantId],
      )
    ).rows,
  }));
  route("POST", "/face-clocks/:id/retry", async (ctx, req) => {
    const { id } = idParam.parse(req.params);
    const current = found(
      (
        await ctx.c.query(
          `SELECT person_id,slug,sp_day::text AS date,clock_hhmm,attempts,${retryableClock} AS retryable
          FROM app.presence_face_clock_ins WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
          [tenantId, id],
        )
      ).rows[0],
    );
    if (!current.retryable) denied(409);
    const result = await retryBancoFaceClock(
      ctx,
      current.slug,
      current.date,
      current.clock_hhmm,
    );
    const [status, lastError] =
      result === "blocked"
        ? ["failed_auth", "hub_403"]
        : result === "missing"
          ? ["failed_request", "hub_422"]
          : [result, null];
    const { rows } = await ctx.c.query(
      `UPDATE app.presence_face_clock_ins SET status=$3,attempts=least(attempts+1,5),hub_status=NULL,last_error=$4,updated_at=now()
      WHERE tenant_id=$1 AND id=$2 RETURNING ${clockSummary}`,
      [tenantId, id, status, lastError],
    );
    await crmAudit(
      ctx,
      "face_clock_retry",
      current.person_id ?? id,
      ["status"],
      id,
    );
    return { row: rows[0] };
  });
  route("GET", "/history", async ({ c }, req) => {
    const input = z
      .object({
        from: z.iso.date(),
        to: z.iso.date(),
        group: z.enum(["day", "week", "month"]).default("day"),
        type: z.enum(["in", "out", "denied", "all"]).default("in"),
        area: required(64).optional(),
        person_id: z.uuid().optional(),
        event_page: z.coerce.number().int().min(1).max(10000).default(1),
        person_page: z.coerce.number().int().min(1).max(10000).default(1),
      })
      .parse(req.query);
    if (
      input.from > input.to ||
      Date.parse(input.to) - Date.parse(input.from) > 366 * 86400000
    )
      denied(400);
    const zone = "America/Sao_Paulo";
    const filters = [input.area ?? null, input.person_id ?? null];
    const dateRange = `e.tenant_id=$1 AND e.at >= ($2::date::timestamp AT TIME ZONE $4)
        AND e.at < (($3::date+1)::timestamp AT TIME ZONE $4) AND e.type IN ('in','out','denied')`;
    const rangeValues = [tenantId, input.from, input.to, zone];
    const rows = (
      await c.query<Movement & { day: string; period: string }>(
        `SELECT ${eventColumns}, (e.at AT TIME ZONE $4)::date::text AS day,
      date_trunc($5,e.at AT TIME ZONE $4)::date::text AS period
      FROM app.presence_events e JOIN app.presence_people p ON p.tenant_id=e.tenant_id AND p.id=e.person_id
      WHERE ${dateRange}
        AND ($6::text IS NULL OR e.area=$6) AND ($7::uuid IS NULL OR e.person_id=$7)
      ORDER BY e.at DESC,e.seq DESC LIMIT 5001`,
        [...rangeValues, input.group, ...filters],
      )
    ).rows;
    if (rows.length > 5000) denied(400);
    const bucket = () => ({
      movements: 0,
      denied: 0,
      people: new Set<string>(),
      days: new Set<string>(),
      lastVisit: null as number | null,
    });
    const count = (
      summary: ReturnType<typeof bucket>,
      row: (typeof rows)[number],
    ) => {
      if (row.type === "denied") summary.denied++;
      else {
        summary.movements++;
        summary.people.add(row.personId);
        summary.days.add(row.day);
        summary.lastVisit = Math.max(summary.lastVisit ?? 0, row.at.getTime());
      }
    };
    const periods = new Map(
      (
        await c.query<{ period: string }>(
          `SELECT DISTINCT date_trunc($3,day)::date::text AS period
      FROM generate_series($1::date::timestamp,$2::date::timestamp,interval '1 day') AS days(day) ORDER BY period`,
          [input.from, input.to, input.group],
        )
      ).rows.map(({ period }) => [period, bucket()]),
    );
    const totals = bucket();
    const byPerson = new Map<string, ReturnType<typeof bucket>>();
    const areas = new Set<string>();
    const names = new Map<string, string>();
    const timeline = [];
    const options = filters.some(Boolean)
      ? (
          await c.query<Pick<Movement, "area" | "personId" | "name">>(
            `SELECT DISTINCT e.area,e.person_id AS "personId",p.name
          FROM app.presence_events e JOIN app.presence_people p ON p.tenant_id=e.tenant_id AND p.id=e.person_id
          WHERE ${dateRange}`,
            rangeValues,
          )
        ).rows
      : rows;
    for (const row of options) {
      areas.add(row.area);
      names.set(row.personId, row.name);
    }
    for (const row of rows) {
      const matches = input.type === "all" || input.type === row.type;
      if (matches)
        timeline.push({
          id: row.id,
          type: row.type,
          area: row.area,
          source: row.source,
          at: row.at.getTime(),
          name: row.name,
        });
      if (!matches && row.type !== "denied") continue;
      const summary = byPerson.get(row.personId) ?? bucket();
      count(summary, row);
      byPerson.set(row.personId, summary);
      count(totals, row);
      count(periods.get(row.period)!, row);
    }
    const people = [...names]
      .map(([personId, name]) => ({ personId, name }))
      .sort(
        (a, b) =>
          a.name.localeCompare(b.name, "pt-BR") ||
          a.personId.localeCompare(b.personId),
      );
    const perPerson = people
      .flatMap((person) => {
        const row = byPerson.get(person.personId);
        return row
          ? [
              {
                ...person,
                movements: row.movements,
                denied: row.denied,
                daysPresent: row.days.size,
                lastVisit: row.lastVisit,
              },
            ]
          : [];
      })
      .sort((a, b) => b.movements - a.movements);
    const pageSize = 50;
    const slice = <T>(results: T[], index: number) =>
      results.slice((index - 1) * pageSize, index * pageSize);
    const counts = (row: ReturnType<typeof bucket>) => ({
      movements: row.movements,
      denied: row.denied,
      people: row.people.size,
    });
    return {
      timezone: zone,
      week_starts: "monday",
      pageSize,
      totals: counts(totals),
      periods: [...periods].map(([period, row]) => ({
        period,
        ...counts(row),
      })),
      per_person: slice(perPerson, input.person_page),
      per_person_total: perPerson.length,
      events: slice(timeline, input.event_page),
      event_total: timeline.length,
      areas: [...areas].sort(),
      people,
    };
  });
  const visit = "/visits/:id";
  route("GET", visit, async ({ c }, req) => {
    const { id } = idParam.parse(req.params);
    const { movement, entry, exit } = await visitPair(c, id);
    const guest =
      entry && movement.kind === "guest"
        ? (
            await c.query(
              `SELECT first_name AS "firstName",last_name AS "lastName",email,coalesce(whatsapp,'') AS whatsapp
      FROM app.presence_registered_guests WHERE tenant_id=$1 AND person_id=$2 ORDER BY updated_at DESC LIMIT 1`,
              [tenantId, movement.personId],
            )
          ).rows[0]
        : null;
    const summary = (row: Movement | null) =>
      row && {
        id: row.id,
        area: row.area,
        type: row.type,
        at: row.at.getTime(),
        source: row.source,
      };
    return {
      entry: summary(entry),
      exit: summary(exit),
      name: movement.name,
      personKind: movement.kind,
      reason: entry?.reason ?? null,
      reasonDetail: entry?.reasonDetail ?? null,
      hostMemberName: entry?.hostMemberName ?? null,
      profile: guest ?? null,
      personDeletable:
        entry !== null &&
        movement.kind === "guest" &&
        (await guestDeletable(
          c,
          movement.personId,
          exit ? [entry.id, exit.id] : [entry.id],
        )),
    };
  });
  route("PATCH", visit, async (ctx, req) => {
    const { id } = idParam.parse(req.params);
    const input = z
      .object({
        entryAt: z.number().int().min(0).max(253402300799999),
        exitAt: z.number().int().min(0).max(253402300799999),
        details: z
          .object({
            reason,
            reasonDetail: text(500).optional(),
            hostMemberName: text(180).optional(),
          })
          .strict(),
        profile: visitProfile,
      })
      .partial()
      .strict()
      .parse(req.body);
    await lockEvents(ctx.c);
    const { movement, entry, exit } = await visitPair(ctx.c, id);
    if (
      (!entry &&
        (input.entryAt !== undefined || input.details || input.profile)) ||
      (!exit && input.exitAt !== undefined)
    )
      denied(409);
    if (
      [input.entryAt, input.exitAt].some(
        (value) => value !== undefined && value > Date.now() + 60_000,
      )
    )
      denied(400);
    const edits = [
      [entry, input.entryAt],
      [exit, input.exitAt],
    ] as const;
    const timestamps = edits.flatMap(([row, at]) =>
      row && at !== undefined && at !== row.at.getTime()
        ? [{ id: row.id, at: new Date(at) }]
        : [],
    );
    if (timestamps.length) {
      const { rows } = await ctx.c.query<{ crossed: boolean }>(
        `WITH edits AS (SELECT * FROM jsonb_to_recordset($4::jsonb) AS patch(id uuid, at timestamptz))
        SELECT EXISTS (
          SELECT 1 FROM edits patch
          JOIN app.presence_events event ON event.tenant_id=$1 AND event.id=patch.id
          JOIN app.presence_events peer ON peer.tenant_id=$1 AND peer.person_id=$2
            AND peer.area=$3 AND peer.type IN ('in','out') AND peer.id<>event.id
          LEFT JOIN edits peer_patch ON peer_patch.id=peer.id
          WHERE ((event.at,event.seq) < (peer.at,peer.seq))
            <> ((patch.at,event.seq) < (COALESCE(peer_patch.at,peer.at),peer.seq))
        ) AS crossed`,
        [
          tenantId,
          movement.personId,
          movement.area,
          JSON.stringify(timestamps),
        ],
      );
      if (rows[0]?.crossed) denied(400);
    }
    if (input.profile) {
      if (movement.kind !== "guest") denied(409);
      const profile = input.profile;
      const guest = found(
        (
          await ctx.c.query<{ id: string }>(
            `SELECT id FROM app.presence_registered_guests
        WHERE tenant_id=$1 AND person_id=$2 ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,
            [tenantId, movement.personId],
          )
        ).rows[0],
      );
      const duplicate = await ctx.c.query(
        `SELECT 1 FROM app.presence_registered_guests
        WHERE tenant_id=$1 AND lower(email)=$2 AND id<>$3 LIMIT 1`,
        [tenantId, profile.email, guest.id],
      );
      if (duplicate.rowCount) denied(409);
      await ctx.c.query(
        `UPDATE app.presence_registered_guests SET first_name=$3,last_name=$4,email=$5,whatsapp=$6,updated_at=now()
        WHERE tenant_id=$1 AND id=$2`,
        [
          tenantId,
          guest.id,
          profile.firstName,
          profile.lastName,
          profile.email,
          profile.whatsapp || null,
        ],
      );
      const name = `${profile.firstName} ${profile.lastName}`;
      await ctx.c.query(
        `UPDATE app.presence_people SET name=$3,full_name=$3,name_key=lower($3),email=$4,phone=$5,
        phone_e164=CASE WHEN phone IS DISTINCT FROM $5 THEN NULL ELSE phone_e164 END,updated_at=now()
        WHERE tenant_id=$1 AND id=$2`,
        [
          tenantId,
          movement.personId,
          name,
          profile.email,
          profile.whatsapp || null,
        ],
      );
    }
    for (const { id, at } of timestamps)
      await ctx.c.query(
        "UPDATE app.presence_events SET at=$3 WHERE tenant_id=$1 AND id=$2",
        [tenantId, id, at],
      );
    if (entry && input.details)
      await ctx.c.query(
        `UPDATE app.presence_events SET reason=$3,reason_detail=$4,host_member_name=$5
      WHERE tenant_id=$1 AND id=$2`,
        [
          tenantId,
          entry.id,
          input.details.reason,
          input.details.reasonDetail ?? null,
          input.details.hostMemberName ?? null,
        ],
      );
    await crmAudit(
      ctx,
      "visit_update",
      movement.personId,
      Object.keys(input),
      entry?.id ?? id,
    );
    return { ok: true };
  });
  route("DELETE", visit, async (ctx, req) => {
    const { id } = idParam.parse(req.params);
    const { expectedExitId, also_delete_guest } = z
      .object({
        expectedExitId: z.uuid().nullish(),
        also_delete_guest: z.boolean().optional(),
      })
      .strict()
      .parse(req.body ?? {});
    await lockEvents(ctx.c);
    const { movement, entry, exit } = await visitPair(ctx.c, id);
    if ((entry ? (exit?.id ?? null) : null) !== (expectedExitId ?? null))
      denied(409);
    const ids = [entry?.id, exit?.id].filter(
      (eventId): eventId is string => !!eventId,
    );
    if (also_delete_guest) {
      await ctx.c.query(
        "SELECT id FROM app.presence_people WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
        [tenantId, movement.personId],
      );
      if (!entry || !(await guestDeletable(ctx.c, movement.personId, ids)))
        denied(409);
    }
    await ctx.c.query(
      "UPDATE app.presence_haus_access_events SET presence_event_id=NULL WHERE tenant_id=$1 AND presence_event_id=ANY($2::uuid[])",
      [tenantId, ids],
    );
    await ctx.c.query(
      "DELETE FROM app.presence_events WHERE tenant_id=$1 AND id=ANY($2::uuid[])",
      [tenantId, ids],
    );
    if (also_delete_guest) {
      for (const relation of [
        "presence_registered_guests",
        "presence_person_emails",
        "presence_person_photos",
      ]) {
        await ctx.c.query(
          `DELETE FROM app.${relation} WHERE tenant_id=$1 AND person_id=$2`,
          [tenantId, movement.personId],
        );
      }
      try {
        const { rowCount } = await ctx.c.query(
          "DELETE FROM app.presence_people WHERE tenant_id=$1 AND id=$2",
          [tenantId, movement.personId],
        );
        if (!rowCount) denied(409);
      } catch (error) {
        if ((error as { code?: string }).code === "23503") denied(409);
        throw error;
      }
    }
    await crmAudit(
      ctx,
      "visit_delete",
      movement.personId,
      [],
      entry?.id ?? id,
      also_delete_guest ? "events_and_guest" : "events",
    );
    return { ok: true };
  });
  registerAdmissionRoutes(route);
  registerCrmPhotos(app, db, route);
}
