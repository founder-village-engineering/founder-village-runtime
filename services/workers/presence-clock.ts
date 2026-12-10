import type pg from "pg";
import { communityId } from "../../packages/frontend-contracts/founder-village-app/members.ts";
import { postFaceClock } from "./presence-integrations.ts";

export function clockResult(
  httpStatus?: number,
): [status: string, error: string | null] {
  if (httpStatus === 200 || httpStatus === 201) return ["ok", null];
  if (httpStatus === 409) return ["duplicate", null];
  if (httpStatus === 401 || httpStatus === 403)
    return ["failed_auth", `hub_${httpStatus}`];
  if (httpStatus === 422) return ["failed_request", "hub_422"];
  if (httpStatus === 429) return ["pending", "hub_429"];
  if (httpStatus && httpStatus >= 500) return ["pending", "hub_5xx"];
  return ["pending", "network"];
}

export async function runFaceClock(db: pg.Pool, key: string) {
  const {
    rows: [claim],
  } = await db.query<{
    id: string;
    attempts: number;
    lease: string;
    slug: string;
    sp_day: string;
    clock_hhmm: string;
  }>(
    `WITH candidate AS (
       SELECT id FROM app.presence_face_clock_ins
       WHERE tenant_id=$1 AND status='pending' AND attempts<5
         AND (attempts=0 OR updated_at<=now()-interval '2 minutes')
         AND (last_error IS NULL OR last_error IN ('unconfigured','hub_429','hub_5xx','network'))
       ORDER BY updated_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE app.presence_face_clock_ins f SET attempts=f.attempts+1,updated_at=now(),last_error='network',hub_status=NULL
     FROM candidate WHERE f.id=candidate.id AND f.tenant_id=$1
     RETURNING f.id,f.attempts,f.updated_at::text AS lease,f.slug,to_char(f.sp_day,'YYYY-MM-DD') AS sp_day,f.clock_hhmm`,
    [communityId],
  );
  if (!claim) return false;
  const httpStatus = await postFaceClock(key, claim);
  const [status, error] = clockResult(httpStatus);
  await db.query(
    `UPDATE app.presence_face_clock_ins SET status=$5,last_error=$6,hub_status=$7,updated_at=now()
     WHERE tenant_id=$1 AND id=$2 AND attempts=$3 AND updated_at=$4 AND status='pending'`,
    [
      communityId,
      claim.id,
      claim.attempts,
      claim.lease,
      status,
      error,
      httpStatus,
    ],
  );
  return true;
}
