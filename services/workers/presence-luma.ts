import type pg from "pg";
import { transaction } from "../../packages/database/index.ts";
import { communityId } from "../../packages/frontend-contracts/founder-village-app/members.ts";
import {
  grantLuma,
  normalizeEmail,
  revokeLuma,
  type LumaTier,
} from "./presence-integrations.ts";

type Claim = {
  id: string;
  person_id: string;
  email: string | null;
  attempts: number;
  lease: string;
};

async function audit(c: pg.PoolClient, personId: string, success: boolean) {
  if (success) {
    await c.query(
      `UPDATE app.presence_admission_exceptions SET resolved_at=now()
       WHERE tenant_id=$1 AND person_id=$2 AND reason='luma_sync_failed' AND resolved_at IS NULL`,
      [communityId, personId],
    );
  } else {
    const opened = await c.query(
      `INSERT INTO app.presence_admission_exceptions(id,tenant_id,person_id,reason,opened_at)
       SELECT gen_random_uuid(),$1,$2,'luma_sync_failed',now()
       WHERE NOT EXISTS (
         SELECT 1 FROM app.presence_admission_exceptions WHERE tenant_id=$1 AND person_id=$2
           AND reason='luma_sync_failed' AND resolved_at IS NULL
       )`,
      [communityId, personId],
    );
    if (!opened.rowCount) return;
  }
  await c.query(
    `INSERT INTO app.presence_admission_audits(id,tenant_id,at,actor,action,person_ref)
     SELECT gen_random_uuid(),$1,now(),'luma',$3,coalesce(source_uuid,id::text)
     FROM app.presence_people WHERE tenant_id=$1 AND id=$2`,
    [communityId, personId, success ? "luma_synced" : "luma_sync_failed"],
  );
}

export async function runLumaGrant(
  db: pg.Pool,
  key: string,
  tiers: Partial<Record<LumaTier, string>>,
) {
  const {
    rows: [claim],
  } = await db.query<Claim & { tier: LumaTier }>(
    `WITH candidate AS (
       SELECT g.id,p.email FROM app.presence_luma_grants g
       JOIN app.presence_people p ON p.tenant_id=g.tenant_id AND p.id=g.person_id
       WHERE g.tenant_id=$1 AND g.status='pending' AND g.tier=ANY($2::text[])
         AND (g.attempts=0 OR g.updated_at<=now()-interval '2 minutes')
         AND p.kind='member' AND p.payment_eligible AND p.onboarding_step='done'
         AND p.tier=g.tier AND p.admission_status IS DISTINCT FROM 'access_expired'
         AND (p.membership_ends_at IS NULL OR p.membership_ends_at>now())
         AND NOT EXISTS (
           SELECT 1 FROM app.presence_luma_revokes r
           WHERE (r.tenant_id,r.person_id)=(g.tenant_id,g.person_id) AND r.status='pending'
             AND r.attempts>0 AND r.next_attempt_at>now() AND r.updated_at>now()-interval '2 minutes'
         )
       ORDER BY g.updated_at,g.id LIMIT 1 FOR UPDATE OF g,p SKIP LOCKED
     )
     UPDATE app.presence_luma_grants g SET attempts=g.attempts+1,updated_at=now()
     FROM candidate WHERE g.tenant_id=$1 AND g.id=candidate.id
     RETURNING g.id,g.person_id,g.tier,g.attempts,g.updated_at::text AS lease,candidate.email`,
    [communityId, Object.keys(tiers)],
  );
  if (!claim) return false;
  const result = await grantLuma(
    key,
    tiers[claim.tier]!,
    claim.tier,
    normalizeEmail(claim.email),
  );
  await transaction(db, async (c) => {
    const settled = await c.query(
      `UPDATE app.presence_luma_grants SET status=$5,http_status=$6,updated_at=now(),
         luma_membership_id=CASE WHEN $5='granted' THEN $7 ELSE luma_membership_id END
       WHERE tenant_id=$1 AND id=$2 AND attempts=$3 AND updated_at=$4 AND status='pending'`,
      [
        communityId,
        claim.id,
        claim.attempts,
        claim.lease,
        result.status,
        result.httpStatus,
        result.lumaMembershipId,
      ],
    );
    if (settled.rowCount)
      await audit(c, claim.person_id, result.status === "granted");
  });
  return true;
}

export async function runLumaRevoke(db: pg.Pool, key: string) {
  const {
    rows: [claim],
  } = await db.query<Claim & { exhausted: boolean }>(
    `WITH candidate AS (
       SELECT r.id,p.email,r.attempts>=5 AS exhausted FROM app.presence_luma_revokes r
       JOIN app.presence_people p ON p.tenant_id=r.tenant_id AND p.id=r.person_id
       WHERE r.tenant_id=$1 AND r.status='pending' AND (r.next_attempt_at IS NULL OR r.next_attempt_at<=now())
         AND p.admission_status='access_expired'
         AND NOT EXISTS (
           SELECT 1 FROM app.presence_luma_grants g
           WHERE g.tenant_id=r.tenant_id AND g.person_id=r.person_id AND g.status='pending'
             AND g.attempts>0 AND g.updated_at>now()-interval '2 minutes'
         )
       ORDER BY r.next_attempt_at NULLS FIRST,r.updated_at,r.id LIMIT 1 FOR UPDATE OF r,p SKIP LOCKED
     )
     UPDATE app.presence_luma_revokes r
     SET attempts=CASE WHEN r.attempts<5 THEN r.attempts+1 ELSE r.attempts END,
         updated_at=now(),next_attempt_at=now()+interval '2 minutes'
     FROM candidate WHERE r.tenant_id=$1 AND r.id=candidate.id
     RETURNING r.id,r.person_id,r.attempts,r.next_attempt_at::text AS lease,candidate.email,
       candidate.exhausted`,
    [communityId],
  );
  if (!claim) return false;
  const result = claim.exhausted
    ? { error: "timeout", httpStatus: undefined }
    : await revokeLuma(key, normalizeEmail(claim.email));
  await transaction(db, async (c) => {
    const { rowCount: expired } = await c.query(
      `SELECT id FROM app.presence_people
       WHERE tenant_id=$1 AND id=$2 AND admission_status='access_expired' FOR UPDATE`,
      [communityId, claim.person_id],
    );
    if (!expired) {
      await c.query(
        `UPDATE app.presence_luma_revokes SET next_attempt_at=NULL,updated_at=now()
         WHERE tenant_id=$1 AND id=$2 AND attempts=$3 AND next_attempt_at=$4 AND status='pending'`,
        [communityId, claim.id, claim.attempts, claim.lease],
      );
      return;
    }
    const failed =
      result.error && (claim.attempts >= 5 || result.error === "ambiguous");
    const status = failed ? "failed" : result.error ? "pending" : "declined";
    const delay = claim.attempts <= 1 ? 120 : claim.attempts === 2 ? 600 : 3600;
    const settled = await c.query(
      `UPDATE app.presence_luma_revokes
       SET status=$5,http_status=$6,last_error=$7,updated_at=now(),
           next_attempt_at=CASE WHEN $5='pending' THEN now()+$8*interval '1 second' END
       WHERE tenant_id=$1 AND id=$2 AND attempts=$3 AND next_attempt_at=$4 AND status='pending'`,
      [
        communityId,
        claim.id,
        claim.attempts,
        claim.lease,
        status,
        result.httpStatus,
        result.error,
        delay,
      ],
    );
    if (!settled.rowCount) return;
    if (status === "failed") await audit(c, claim.person_id, false);
    if (status === "declined")
      await c.query(
        "UPDATE app.presence_luma_grants SET status='revoked',updated_at=now() WHERE tenant_id=$1 AND person_id=$2",
        [communityId, claim.person_id],
      );
  });
  return true;
}
