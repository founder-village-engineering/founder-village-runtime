import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { denied } from "../../../packages/auth/index.ts";
import { communityId } from "../../../packages/frontend-contracts/founder-village-app/members.ts";
import {
  audience,
  bountyFields,
  httpsUrl,
  platformAccess,
  text,
  tokenBalance,
  type PlatformContext,
} from "./platform-store.ts";

const note = z.string().trim().min(3).max(2000);
const idempotencyKey = z.string().trim().min(8).max(128);
const uuid = z.uuid();
const inviteRoles = z.enum(["admin", "founder_in_residence", "visitor"]);
const inviteInput = z
  .object({
    email: z.string().trim().toLowerCase().pipe(z.email().max(320)),
    roles: z.array(inviteRoles).min(1).max(3),
    note,
    idempotencyKey,
  })
  .strict();
const decisionStatus = z.enum(["approved", "rejected", "revoked"]);
const decisionInput = z
  .object({
    requestId: uuid,
    status: decisionStatus,
    note,
    idempotencyKey,
  })
  .strict();
const target = { memberId: uuid, reason: note, idempotencyKey };
const balanceInput = z
  .object({ ...target, tokenBalanceUnits: tokenBalance })
  .strict();
const memberSinceInput = z
  .object({ ...target, memberSince: z.iso.date() })
  .strict();
const calendarDate = z.number().int().min(0).max(253402300799999);
const calendarInput = z
  .object({
    title: text(160),
    start: calendarDate,
    end: calendarDate,
    venue: text(160),
    url: httpsUrl,
  })
  .strict()
  .refine(({ start, end }) => end > start);
const bountyKey = {
  key: z.string().min(1).max(256),
  version: z.number().int().min(0).max(2147483646),
};
const bountySave = z
  .object({
    ...bountyKey,
    title: text(100),
    description: text(1200),
    audience,
    status: z.enum(["draft", "published"]),
    actionUrl: httpsUrl,
  })
  .strict();
const bountyDelete = z.object(bountyKey).strict();
const page = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  })
  .strict();

const requestFields = `id,member_id AS "memberId",email,display_name AS "displayName",
  category,status,requested_at AS "requestedAt",reviewed_at AS "reviewedAt",
  reviewed_by AS "reviewedBy",review_note AS "reviewNote",updated_at AS "updatedAt"`;
const inviteFields = `id,email,roles,status,invited_by AS "invitedBy",invite_note AS note,
  claimed_by AS "claimedBy",claimed_at AS "claimedAt",created_at AS "createdAt",updated_at AS "updatedAt"`;
const decisionSteps: Record<string, string[]> = {
  pending: ["approved", "rejected"],
  approved: ["revoked"],
  rejected: ["approved"],
  revoked: ["approved"],
};

async function decide(
  client: pg.PoolClient,
  admin: string,
  input: z.infer<typeof decisionInput>,
) {
  const { requestId, status, note, idempotencyKey } = input;
  const {
    rows: [replay],
  } = await client.query<{
    id: string;
    request_id: string;
    next_status: string;
    note: string;
  }>(
    `SELECT id,request_id,next_status,note FROM app.member_access_audits
     WHERE tenant_id=$1 AND actor_member_id=$2 AND idempotency_key=$3`,
    [communityId, admin, idempotencyKey],
  );
  if (
    replay &&
    (replay.request_id !== requestId ||
      replay.next_status !== status ||
      replay.note !== note)
  )
    denied(409);
  const {
    rows: [current],
  } = await client.query<{ status: string }>(
    `SELECT ${requestFields} FROM app.member_access_requests WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
    [communityId, requestId],
  );
  if (!current) denied(404);
  if (replay) return { request: current, auditId: replay.id, reused: true };
  if (
    current.status !== status &&
    !decisionSteps[current.status]?.includes(status)
  )
    denied(409);
  const {
    rows: [request],
  } = await client.query(
    `UPDATE app.member_access_requests SET status=$3,
       category=CASE WHEN $3='approved' THEN 'founder_in_residence' ELSE category END,
       reviewed_at=now(),reviewed_by=$4,review_note=$5,updated_at=now()
     WHERE tenant_id=$1 AND id=$2 RETURNING ${requestFields}`,
    [communityId, requestId, status, admin, note],
  );
  await client.query("SELECT app.sync_member_platform_approval($1,$2)", [
    communityId,
    requestId,
  ]);
  const auditId = randomUUID();
  await client.query(
    `INSERT INTO app.member_access_audits(id,tenant_id,request_id,actor_member_id,
      previous_status,next_status,note,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      auditId,
      communityId,
      requestId,
      admin,
      current.status,
      status,
      note,
      idempotencyKey,
    ],
  );
  return { request, auditId, reused: false };
}

type Invite = {
  id: string;
  email: string;
  roles: string[] | null;
  note: string;
};

async function inviteMember(
  client: pg.PoolClient,
  admin: string,
  input: z.infer<typeof inviteInput>,
) {
  const { email, note, idempotencyKey } = input;
  const roles = [...new Set(input.roles)].sort();
  const {
    rows: [replay],
  } = await client.query<Invite>(
    `SELECT ${inviteFields} FROM app.member_invites WHERE tenant_id=$1 AND invited_by=$2 AND idempotency_key=$3`,
    [communityId, admin, idempotencyKey],
  );
  if (replay) {
    if (
      replay.email.toLowerCase() !== email ||
      JSON.stringify(replay.roles) !== JSON.stringify(roles) ||
      replay.note !== note
    )
      denied(409);
    return { invite: replay, reused: true };
  }
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('platform-email:' || $1 || ':' || $2,0))",
    [communityId, email],
  );
  await client.query(
    `UPDATE app.member_invites SET status='revoked',updated_at=now()
     WHERE tenant_id=$1 AND lower(email)=$2 AND status='active'`,
    [communityId, email],
  );
  const {
    rows: [invite],
  } = await client.query(
    `INSERT INTO app.member_invites(id,tenant_id,email,roles,status,invited_by,invite_note,idempotency_key)
     VALUES($1,$2,$3,$4,'active',$5,$6,$7) RETURNING ${inviteFields}`,
    [randomUUID(), communityId, email, roles, admin, note, idempotencyKey],
  );
  return { invite, reused: false };
}

const detailChanges = {
  balance: { column: "token_balance_units", table: "member_balance_audits" },
  memberSince: { column: "member_since", table: "member_since_audits" },
} as const;

async function changeDetail(
  client: pg.PoolClient,
  admin: string,
  kind: keyof typeof detailChanges,
  input: z.infer<typeof balanceInput> | z.infer<typeof memberSinceInput>,
) {
  const { memberId, reason, idempotencyKey } = input;
  const value =
    "memberSince" in input ? input.memberSince : input.tokenBalanceUnits;
  const { column, table } = detailChanges[kind];
  const {
    rows: [replay],
  } = await client.query<{
    id: string;
    member_id: string;
    value: string;
    reason: string;
  }>(
    `SELECT id,member_id,next_${column}::text AS value,reason FROM app.${table}
     WHERE tenant_id=$1 AND actor_member_id=$2 AND idempotency_key=$3`,
    [communityId, admin, idempotencyKey],
  );
  if (replay) {
    if (
      replay.member_id !== memberId ||
      replay.value !== value ||
      replay.reason !== reason
    )
      denied(409);
    return { auditId: replay.id, memberId, value, reused: true };
  }
  await client.query(
    `INSERT INTO app.member_platform_details(tenant_id,member_id)
     SELECT tenant_id,id FROM app.members WHERE tenant_id=$1 AND id=$2
     ON CONFLICT DO NOTHING`,
    [communityId, memberId],
  );
  const {
    rows: [current],
  } = await client.query<{ value: string | null }>(
    `SELECT ${column}::text AS value FROM app.member_platform_details WHERE tenant_id=$1 AND member_id=$2 FOR UPDATE`,
    [communityId, memberId],
  );
  if (!current) denied(404);
  await client.query(
    `UPDATE app.member_platform_details SET ${column}=$3 WHERE tenant_id=$1 AND member_id=$2`,
    [communityId, memberId, value],
  );
  const auditId = randomUUID();
  await client.query(
    `INSERT INTO app.${table}(id,tenant_id,member_id,actor_member_id,previous_${column},next_${column},reason,idempotency_key)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      auditId,
      communityId,
      memberId,
      admin,
      current.value,
      value,
      reason,
      idempotencyKey,
    ],
  );
  return { auditId, memberId, value, reused: false };
}

export function registerMemberPlatformAdmin(
  app: FastifyInstance,
  context: PlatformContext,
) {
  const adminContext = <T>(
    req: FastifyRequest,
    run: (client: pg.PoolClient, admin: string) => Promise<T>,
    write = false,
  ) =>
    context(req, async (client) => {
      const access = await platformAccess(client);
      if (access?.role !== "admin") denied(403);
      if (write)
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('platform-admin:' || $1,0))",
          [access.memberId],
        );
      return run(client, access.memberId);
    });

  app.get("/members/admin/access", (req) =>
    adminContext(req, async (client) => {
      const { limit, offset } = page.parse(req.query);
      const { rows: requests } = await client.query(
        `SELECT ${requestFields},
        (SELECT token_balance_units::text FROM app.member_platform_details d
           WHERE (d.tenant_id,d.member_id)=(r.tenant_id,r.member_id)) AS "tokenBalanceUnits",
        (SELECT member_since::text FROM app.member_platform_details d
           WHERE (d.tenant_id,d.member_id)=(r.tenant_id,r.member_id)) AS "memberSince"
       FROM app.member_access_requests r WHERE tenant_id=$1
       ORDER BY updated_at DESC,id DESC LIMIT $2 OFFSET $3`,
        [communityId, limit, offset],
      );
      return { requests };
    }),
  );
  app.get("/members/admin/invites", (req) =>
    adminContext(req, async (client) => {
      const { limit, offset } = page.parse(req.query);
      const { rows: invites } = await client.query(
        `SELECT ${inviteFields} FROM app.member_invites WHERE tenant_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3`,
        [communityId, limit, offset],
      );
      return { invites };
    }),
  );
  app.post("/members/admin/invites", (req) =>
    adminContext(
      req,
      (client, admin) =>
        inviteMember(client, admin, inviteInput.parse(req.body)),
      true,
    ),
  );
  app.post("/members/admin/decision", (req) =>
    adminContext(
      req,
      (client, admin) => decide(client, admin, decisionInput.parse(req.body)),
      true,
    ),
  );
  app.get("/members/admin/audit", (req) =>
    adminContext(req, async (client) => {
      const { requestId } = z
        .object({ requestId: uuid })
        .strict()
        .parse(req.query);
      const { rows: audit } = await client.query(
        `SELECT id,actor_member_id AS "actorMemberId",previous_status AS "previousStatus",
        next_status AS "nextStatus",note,created_at AS "createdAt"
       FROM app.member_access_audits WHERE tenant_id=$1 AND request_id=$2 ORDER BY created_at DESC,id DESC`,
        [communityId, requestId],
      );
      return { audit };
    }),
  );
  app.post("/members/admin/balance", (req) =>
    adminContext(
      req,
      (client, admin) =>
        changeDetail(client, admin, "balance", balanceInput.parse(req.body)),
      true,
    ),
  );
  app.post("/members/admin/member-since", (req) =>
    adminContext(
      req,
      (client, admin) =>
        changeDetail(
          client,
          admin,
          "memberSince",
          memberSinceInput.parse(req.body),
        ),
      true,
    ),
  );

  app.get("/members/admin/applications", (req) =>
    adminContext(req, async (client) => {
      const { limit, offset } = page.parse(req.query);
      const { rows: applications } = await client.query(
        `SELECT * FROM app.member_applications WHERE tenant_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3`,
        [communityId, limit, offset],
      );
      return { applications };
    }),
  );
  app.post("/members/admin/application-note", (req) =>
    adminContext(req, async (client, admin) => {
      const { applicationId, note } = z
        .object({ applicationId: uuid, note: z.string().trim().max(2000) })
        .strict()
        .parse(req.body);
      const {
        rows: [application],
      } = await client.query(
        `UPDATE app.member_applications SET internal_note=nullif($3,''),internal_note_updated_at=now(),internal_note_updated_by=$4
       WHERE tenant_id=$1 AND id=$2 RETURNING *`,
        [communityId, applicationId, note, admin],
      );
      if (!application) denied(404);
      return { application };
    }),
  );
  app.get("/members/admin/metrics", (req) =>
    adminContext(req, async (client) => {
      const { rows: metrics } = await client.query(
        `WITH civil AS (
         SELECT (now() AT TIME ZONE 'America/Sao_Paulo')::date AS today
       ), dates AS (
         SELECT 'applications' AS metric,(created_at AT TIME ZONE 'America/Sao_Paulo')::date AS day
           FROM app.member_applications WHERE tenant_id=$1
         UNION ALL
         SELECT 'members',coalesce(d.member_since,(m.created_at AT TIME ZONE 'America/Sao_Paulo')::date)
           FROM app.member_access_requests r JOIN app.members m ON (m.tenant_id,m.id)=(r.tenant_id,r.member_id)
           LEFT JOIN app.member_platform_details d ON (d.tenant_id,d.member_id)=(m.tenant_id,m.id)
           WHERE r.tenant_id=$1 AND r.status='approved' AND r.category='founder_in_residence'
         UNION ALL
         SELECT 'bounties',(created_at AT TIME ZONE 'America/Sao_Paulo')::date
           FROM app.member_bounties WHERE tenant_id=$1
       )
       SELECT metric, count(*) FILTER (WHERE day BETWEEN date_trunc('month',today)::date AND today)::int AS month,
           count(*) FILTER (WHERE day BETWEEN date_trunc('year',today)::date AND today)::int AS year
         FROM dates CROSS JOIN civil GROUP BY metric`,
        [communityId],
      );
      const month = { applications: 0, members: 0, bounties: 0 };
      const year = { ...month };
      for (const row of metrics ?? []) {
        const metric = row.metric as keyof typeof month;
        month[metric] = row.month;
        year[metric] = row.year;
      }
      return { asOf: Date.now(), month, year };
    }),
  );
  app.post("/members/admin/calendar", (req) =>
    adminContext(req, async (client) => {
      const { title, start, end, venue, url } = calendarInput.parse(req.body);
      const id = randomUUID();
      await client.query(
        `INSERT INTO app.member_calendar(id,tenant_id,title,starts_at,ends_at,venue,url)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [id, communityId, title, new Date(start), new Date(end), venue, url],
      );
      return { id };
    }),
  );
  app.get("/members/admin/bounties", (req) =>
    adminContext(req, async (client) => {
      const { limit, offset } = page.parse(req.query);
      const { rows: bounties } = await client.query(
        `SELECT ${bountyFields} FROM app.member_bounties WHERE tenant_id=$1 AND deleted_at IS NULL
       ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3`,
        [communityId, limit, offset],
      );
      return { bounties };
    }),
  );
  app.post("/members/admin/bounties", (req) =>
    adminContext(req, async (client) => {
      const { key, version, title, description, audience, status, actionUrl } =
        bountySave.parse(req.body);
      const {
        rows: [bounty],
      } = await client.query(
        `WITH updated AS (
         UPDATE app.member_bounties SET title=$4,description=$5,audience=$6,status=$7,action_url=$8,version=version+1
         WHERE tenant_id=$1 AND key=$2 AND version=$3 AND deleted_at IS NULL RETURNING ${bountyFields}
       ), inserted AS (
         INSERT INTO app.member_bounties(id,tenant_id,key,title,description,audience,status,action_url,version)
         SELECT $9,$1,$2,$4,$5,$6,$7,$8,1 WHERE $3=0 AND NOT EXISTS (SELECT FROM updated)
         ON CONFLICT (tenant_id,key) DO NOTHING RETURNING ${bountyFields}
       )
       SELECT * FROM updated UNION ALL SELECT * FROM inserted`,
        [
          communityId,
          key,
          version,
          title,
          description,
          audience,
          status,
          actionUrl,
          randomUUID(),
        ],
      );
      if (!bounty) denied(409);
      return { bounty };
    }),
  );
  app.delete("/members/admin/bounties", (req) =>
    adminContext(req, async (client) => {
      const { key, version } = bountyDelete.parse(req.body);
      const {
        rows: [existing],
      } = await client.query<{ version: number; deleted_at: Date | null }>(
        "SELECT version,deleted_at FROM app.member_bounties WHERE tenant_id=$1 AND key=$2 FOR UPDATE",
        [communityId, key],
      );
      if (!existing) denied(404);
      if (!existing.deleted_at) {
        if (existing.version !== version) denied(409);
        await client.query(
          "UPDATE app.member_bounties SET status='draft',deleted_at=now(),version=version+1 WHERE tenant_id=$1 AND key=$2",
          [communityId, key],
        );
      }
      return { deleted: true };
    }),
  );
}
