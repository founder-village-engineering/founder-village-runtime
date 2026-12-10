import type pg from "pg";
import { transaction } from "../../packages/database/index.ts";
import { communityId } from "../../packages/frontend-contracts/founder-village-app/members.ts";

const day = 86_400_000;

export function latestNightlyDue(now: Date) {
  const due = new Date(now);
  due.setUTCHours(1, 0, 0, 0);
  return due > now ? new Date(due.getTime() - day) : due;
}

async function checkout(c: pg.PoolClient, due: Date) {
  await c.query(
    `WITH inside AS (
       SELECT p.id
       FROM app.presence_people p
       CROSS JOIN LATERAL (
         SELECT type, at FROM app.presence_events e
         WHERE e.tenant_id=p.tenant_id AND e.person_id=p.id
           AND e.area='front-door' AND e.type IN ('in','out')
         ORDER BY e.at DESC,e.seq DESC LIMIT 1
       ) latest
       WHERE p.tenant_id=$1 AND p.active AND latest.type='in' AND latest.at<=$2
     ), last_seq AS (
       SELECT coalesce(max(seq),0) AS seq FROM app.presence_events WHERE tenant_id=$1
     )
     INSERT INTO app.presence_events(id,tenant_id,person_id,seq,area,type,at,source,device)
     SELECT gen_random_uuid(),$1,inside.id,last_seq.seq+row_number() OVER (ORDER BY inside.id),
       'front-door','out',$2,'auto','cron' FROM inside CROSS JOIN last_seq`,
    [communityId, due],
  );
}

async function expire(c: pg.PoolClient, now: Date) {
  await c.query(
    `WITH terms AS MATERIALIZED (
       SELECT id,coalesce(source_uuid,id::text) AS person_ref,admission_status,facial_id
       FROM app.presence_people
       WHERE tenant_id=$1 AND kind='member' AND membership_ends_at<=$2
         AND admission_status<>'access_expired'
       FOR UPDATE
     ), expired AS (
       UPDATE app.presence_people p SET admission_status='access_expired',active=false,updated_at=$2
       FROM terms WHERE p.tenant_id=$1 AND p.id=terms.id
       RETURNING p.id,terms.person_ref,terms.admission_status,terms.facial_id
     ), audited AS (
       INSERT INTO app.presence_admission_audits(id,tenant_id,at,actor,action,person_ref,from_status,to_status)
       SELECT gen_random_uuid(),$1,$2,'cron','access_revoked',person_ref,admission_status,'access_expired'
       FROM expired
     ), reset_revokes AS (
       UPDATE app.presence_luma_revokes r SET status='pending',attempts=0,updated_at=$2,
         http_status=NULL,next_attempt_at=NULL,last_error=NULL
       FROM expired e WHERE r.tenant_id=$1 AND r.person_id=e.id AND r.status<>'declined'
     ), new_revokes AS (
       INSERT INTO app.presence_luma_revokes(id,tenant_id,person_id,status,attempts,updated_at)
       SELECT gen_random_uuid(),$1,e.id,'pending',0,$2 FROM expired e
       WHERE NOT EXISTS (
         SELECT 1 FROM app.presence_luma_revokes r WHERE r.tenant_id=$1 AND r.person_id=e.id
       )
     ), removals AS (
       SELECT id,facial_id FROM expired WHERE length(facial_id) BETWEEN 1 AND 60
         AND facial_id !~ '^[[:space:]]|[[:space:]]$'
     ), reset_door AS (
       UPDATE app.presence_door_access_jobs d SET change='removed',status='pending',facial_id=r.facial_id,updated_at=$2
       FROM removals r WHERE d.tenant_id=$1 AND d.person_id=r.id
     )
     INSERT INTO app.presence_door_access_jobs(id,tenant_id,person_id,change,status,facial_id,updated_at)
     SELECT gen_random_uuid(),$1,r.id,'removed','pending',r.facial_id,$2 FROM removals r
     WHERE NOT EXISTS (
       SELECT 1 FROM app.presence_door_access_jobs d WHERE d.tenant_id=$1 AND d.person_id=r.id
     )`,
    [communityId, now],
  );
}

export async function runPresenceNightly(db: pg.Pool, now = new Date()) {
  const due = latestNightlyDue(now);
  return transaction(db, async (c) => {
    const run = await c.query(
      `INSERT INTO app.presence_maintenance_runs(tenant_id,due_at)
       SELECT id,$2 FROM app.tenants WHERE id=$1 ON CONFLICT DO NOTHING`,
      [communityId, due],
    );
    if (!run.rowCount) return false;
    await checkout(c, due);
    await expire(c, due);
    return true;
  });
}
