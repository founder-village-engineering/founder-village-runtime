import type pg from "pg";
import { transaction } from "../../packages/database/index.ts";
import { communityId } from "../../packages/frontend-contracts/founder-village-app/members.ts";
import { sendReminder } from "./presence-integrations.ts";

type Kind = "d7" | "d1";
type Person = { id: string; name: string; email: string; ends_at: string };
type Claim = { id: string; lease_until: string };

export async function runReminders(
  db: pg.Pool,
  key: string,
  from: string,
  kind: Kind,
) {
  const claims = await transaction(db, async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(51827011, $1)", [
      kind === "d1" ? 1 : 7,
    ]);
    const { rows } = await c.query<Person>(
      `SELECT p.id,p.name,e.email,p.membership_ends_at::text AS ends_at
       FROM app.presence_people p
       CROSS JOIN LATERAL (SELECT lower(regexp_replace(p.email,'^[[:space:]]+|[[:space:]]+$','','g')) AS email) e
       WHERE p.tenant_id=$1 AND p.kind='member' AND p.admission_status<>'access_expired'
         AND length(e.email) BETWEEN 3 AND 120 AND strpos(e.email,'@')>1
         AND p.membership_ends_at>now()+$3*interval '24 hours'
         AND p.membership_ends_at<=now()+$4*interval '24 hours'
         AND NOT EXISTS (
           SELECT 1 FROM app.presence_membership_reminders r
           WHERE r.tenant_id=$1 AND r.person_id=p.id AND r.kind=$2
             AND (r.sent_at IS NOT NULL OR r.lease_until>now())
             AND (
               r.term_ends_at=p.membership_ends_at OR (
                 r.term_ends_at IS NULL
                 AND coalesce(r.sent_at,r.lease_until-interval '2 minutes')>=p.membership_ends_at-$4*interval '24 hours'
                 AND coalesce(r.sent_at,r.lease_until-interval '2 minutes')<p.membership_ends_at-$3*interval '24 hours'
               )
             )
         )
       ORDER BY p.membership_ends_at,p.id LIMIT 10 FOR UPDATE OF p SKIP LOCKED`,
      [communityId, kind, kind === "d1" ? 0 : 1, kind === "d1" ? 1 : 7],
    );
    const claimed = [];
    for (const person of rows) {
      const {
        rows: [claim],
      } = await c.query<Claim>(
        `WITH existing AS (
           SELECT id FROM app.presence_membership_reminders
           WHERE tenant_id=$1 AND person_id=$2 AND kind=$3 ORDER BY id LIMIT 1
         ), renewed AS (
           UPDATE app.presence_membership_reminders
           SET term_ends_at=$4,sent_at=NULL,lease_until=now()+interval '2 minutes'
           WHERE tenant_id=$1 AND id=(SELECT id FROM existing) RETURNING id,lease_until::text
         ), inserted AS (
           INSERT INTO app.presence_membership_reminders(id,tenant_id,person_id,kind,term_ends_at,lease_until)
           SELECT gen_random_uuid(),$1,$2,$3,$4,now()+interval '2 minutes' WHERE NOT EXISTS (SELECT 1 FROM existing)
           RETURNING id,lease_until::text
         )
         SELECT * FROM renewed UNION ALL SELECT * FROM inserted`,
        [communityId, person.id, kind, person.ends_at],
      );
      if (claim)
        claimed.push({
          ...claim,
          email: person.email,
          name: person.name,
          endsAt: new Date(person.ends_at).getTime(),
        });
    }
    return claimed;
  });
  await Promise.all(
    claims.map(async (claim) => {
      if (await sendReminder(key, from, kind, claim))
        await db.query(
          `UPDATE app.presence_membership_reminders SET sent_at=now(),lease_until=NULL
         WHERE tenant_id=$1 AND id=$2 AND lease_until=$3 AND sent_at IS NULL`,
          [communityId, claim.id, claim.lease_until],
        );
    }),
  );
  return claims.length;
}
