import { randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import { denied } from "../../../packages/auth/index.ts";
import { applicationId } from "../../../packages/frontend-contracts/founder-village-app/index.ts";
import { communityId } from "../../../packages/frontend-contracts/founder-village-app/members.ts";
import { frontends } from "../../../packages/frontends/index.ts";
import { platformAccess } from "./platform-store.ts";
import { memberContext } from "./store.ts";

const sessionPayload = z.object({
  session_id: z.string().min(1).max(200),
  url: z.url().refine((value) => {
    const url = new URL(value);
    return (
      url.origin === "https://verify.didit.me" && !url.username && !url.password
    );
  }),
  status: z.string().optional(),
});

const decisionPayload = z.object({ status: z.string() });

async function didit<T>(
  path: string,
  schema: z.ZodType<T>,
  body?: object,
): Promise<T> {
  const key = process.env.MEMBERS_DIDIT_API_KEY?.trim();
  if (!key) denied(503);
  try {
    const response = await fetch(`https://verification.didit.me/v3${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        "x-api-key": key,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) denied(502);
    return schema.parse(await response.json());
  } catch {
    denied(502);
  }
}

function kycStatus(value: string) {
  switch (value.trim().toLowerCase()) {
    case "approved":
      return "verified";
    case "declined":
      return "declined";
    case "in review":
      return "in_review";
    case "expired":
    case "kyc expired":
    case "abandoned":
      return "expired";
    case "not started":
      return "not_started";
    case "in progress":
    case "resubmitted":
    case "awaiting user":
      return "in_progress";
    default:
      return "error";
  }
}

type Check = {
  id: string;
  revision: string;
  status: string;
  provider_session_id: string | null;
  provider_session_url: string | null;
  verified_at: Date | null;
  last_checked_at: Date | null;
};

function publicCheck(check?: Check) {
  return {
    required: true,
    status: check?.status ?? "required",
    verifiedAt: check?.verified_at?.getTime() ?? null,
    lastCheckedAt: check?.last_checked_at?.getTime() ?? null,
  };
}

function resumeCheck(check?: Check) {
  if (
    !check?.provider_session_id ||
    ["declined", "expired"].includes(check.status)
  )
    return;
  return {
    ...publicCheck(check),
    ...(check.provider_session_url && check.status !== "verified"
      ? { url: check.provider_session_url }
      : {}),
  };
}

async function loadCheck(client: pg.PoolClient) {
  const access = await platformAccess(client);
  if (!access?.allowed) denied(403);
  const { memberId } = access;
  const {
    rows: [check],
  } = await client.query<Check>(
    `SELECT id,xmin::text AS revision,status,provider_session_id,provider_session_url,verified_at,last_checked_at
     FROM app.member_kyc_checks
     WHERE tenant_id=$1 AND member_id=$2 ORDER BY required_at DESC,id DESC LIMIT 1`,
    [communityId, memberId],
  );
  return { memberId, check };
}

export async function memberKyc(
  db: pg.Pool,
  actor: string,
  operation: "start" | "status" | "read",
) {
  const { memberId, check } = await memberContext(db, actor, loadCheck);
  if (operation === "read" || check?.status === "verified")
    return publicCheck(check);
  if (operation === "start") {
    const resumable = resumeCheck(check);
    if (resumable) return resumable;
  }

  const persist = (
    run: (client: pg.PoolClient) => Promise<ReturnType<typeof publicCheck>>,
  ) =>
    memberContext(db, actor, async (client) => {
      const { rows } = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('platform-kyc:' || $1,0)) AS locked",
        [memberId],
      );
      if (!rows[0]?.locked) denied(409);
      const latest = await loadCheck(client);
      if (latest.memberId !== memberId) denied(409);
      if (
        latest.check?.id !== check?.id ||
        latest.check?.revision !== check?.revision
      ) {
        if (operation === "start" && latest.check?.status !== "verified") {
          const resumable = resumeCheck(latest.check);
          if (!resumable) denied(409);
          return resumable;
        }
        return publicCheck(latest.check);
      }
      return run(client);
    });

  if (operation === "status") {
    if (!check?.provider_session_id) return publicCheck(check);
    const { status } = await didit(
      `/session/${encodeURIComponent(check.provider_session_id)}/decision/`,
      decisionPayload,
    );
    return persist(async (client) => {
      const { rows } = await client.query<Check>(
        `UPDATE app.member_kyc_checks SET status=$3, last_checked_at=now(), updated_at=now(),
          verified_at=CASE WHEN $3='verified' THEN coalesce(verified_at,now()) ELSE verified_at END
       WHERE tenant_id=$1 AND id=$2 RETURNING status,verified_at,last_checked_at`,
        [communityId, check.id, kycStatus(status)],
      );
      await client.query("SELECT app.sync_member_platform_kyc($1)", [
        communityId,
      ]);
      return publicCheck(rows[0]);
    });
  }

  const workflowId = process.env.MEMBERS_DIDIT_WORKFLOW_ID?.trim();
  if (!workflowId) denied(503);
  const frontend = frontends.find((entry) => entry.id === applicationId);
  if (!frontend) denied(503);
  const session = await didit("/session/", sessionPayload, {
    workflow_id: workflowId,
    vendor_data: `founder-village:${memberId}`,
    callback: new URL("/kyc?returned=1", frontend.productionOrigin).href,
    callback_method: "both",
    language: "en",
  });
  const status =
    kycStatus(session.status ?? "Not Started") === "in_progress"
      ? "in_progress"
      : "not_started";
  return persist(async (client) => {
    await client.query(
      `INSERT INTO app.member_kyc_checks(id,tenant_id,member_id,provider,status,provider_session_id,
        provider_workflow_id,provider_session_url,required_at,started_at,last_checked_at)
     VALUES($1,$2,$3,'didit',$4,$5,$6,$7,now(),now(),now())
     ON CONFLICT(id) DO UPDATE SET status=excluded.status,provider_session_id=excluded.provider_session_id,
        provider_session_url=excluded.provider_session_url,
        provider_workflow_id=excluded.provider_workflow_id,started_at=coalesce(app.member_kyc_checks.started_at,now()),
        last_checked_at=now(),updated_at=now()`,
      [
        check?.id ?? randomUUID(),
        communityId,
        memberId,
        status,
        session.session_id,
        workflowId,
        session.url,
      ],
    );
    await client.query("SELECT app.sync_member_platform_kyc($1)", [
      communityId,
    ]);
    return { ...publicCheck(), status, url: session.url };
  });
}
