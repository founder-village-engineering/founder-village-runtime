import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { communityId } from "../packages/frontend-contracts/founder-village-app/members.ts";
import { runFaceClock } from "../services/workers/presence-clock.ts";
import {
  runLumaGrant,
  runLumaRevoke,
} from "../services/workers/presence-luma.ts";
import {
  latestNightlyDue,
  runPresenceNightly,
} from "../services/workers/presence-maintenance.ts";
import { runReminders } from "../services/workers/presence-reminders.ts";

export async function exercisePresenceWorker(
  worker: pg.Pool,
  migration: pg.Pool,
) {
  const other = randomUUID(),
    expired = randomUUID(),
    valid = randomUUID(),
    tomorrow = randomUUID(),
    hidden = randomUUID();
  const clock = randomUUID();
  const cutoff = latestNightlyDue(new Date());
  const commitTime = new Date(cutoff.getTime() + 300_000);
  const renewedCutoff = new Date(cutoff.getTime() + 86_400_000);
  const addedTenant = await migration.query(
    `INSERT INTO app.tenants(id,name) VALUES($1,'Presence workers'),($2,'Other Presence') ON CONFLICT DO NOTHING RETURNING id`,
    [communityId, other],
  );
  const oldFetch = globalThis.fetch;
  const sent: string[] = [];
  let faceRequests = 0,
    grantRequests = 0,
    revokeRequests = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "public-api.luma.com") {
      if (url.pathname.endsWith("/list")) {
        const email = url.searchParams.get("query");
        return Response.json({
          entries:
            email === "expired@example.test"
              ? [{ email, membership: { status: "approved" } }]
              : [],
        });
      }
      if (url.pathname.endsWith("/add")) {
        grantRequests++;
        assert.deepEqual(JSON.parse(String(init?.body)), {
          email: "valid@example.test",
          membership_tier_id: "fixture-tier",
          skip_payment: true,
        });
        return Response.json({
          status: "approved",
          membership_id: "fixture-member",
        });
      }
      assert.match(url.pathname, /\/update-status$/);
      revokeRequests++;
      return Response.json({});
    }
    if (url.hostname === "api.resend.com") {
      const headers = new Headers(init?.headers);
      sent.push(headers.get("idempotency-key") ?? "");
      return Response.json({});
    }
    assert.equal(url.hostname, "hub.founderhaus.club");
    faceRequests++;
    assert.deepEqual(JSON.parse(String(init?.body)), {
      slug: "fixture-banco",
      date: "2030-07-11",
      at: "10:25",
      action: "in",
    });
    return new Response(null, { status: 409 });
  };
  try {
    await migration.query(
      `INSERT INTO app.presence_people
         (id,tenant_id,name,kind,active,email,facial_id,admission_status,
          payment_eligible,tier,onboarding_step,membership_ends_at)
       VALUES ($1,$5,'Expired','member',true,'expired@example.test','4','access_active',true,'nomadic','done',$7::timestamptz-interval '1 day'),
              ($2,$5,'Valid','member',true,'valid@example.test',NULL,'access_active',true,'nomadic','done',now()+interval '5 days'),
              ($3,$5,'Tomorrow','member',true,'tomorrow@example.test',NULL,'access_active',true,'nomadic','done',now()+interval '12 hours'),
              ($4,$6,'Hidden','member',true,'other@example.test','4','access_active',true,'nomadic','done',$7::timestamptz-interval '1 day')`,
      [expired, valid, tomorrow, hidden, communityId, other, cutoff],
    );
    await migration.query(
      `INSERT INTO app.presence_events(id,tenant_id,person_id,seq,area,type,at)
       SELECT gen_random_uuid(),$1,$2,max_seq+idx,'front-door',event_type,$3::timestamptz-idx*interval '1 hour'
       FROM (SELECT coalesce(max(seq),0) AS max_seq FROM app.presence_events WHERE tenant_id=$1) head
       CROSS JOIN (VALUES (1,'denied'),(2,'in')) AS fixtures(idx,event_type)`,
      [communityId, expired, cutoff],
    );
    await migration.query(
      `INSERT INTO app.presence_luma_grants(id,tenant_id,person_id,tier,status,attempts,updated_at)
       VALUES (gen_random_uuid(),$1,$2,'nomadic','pending',0,now()),
              (gen_random_uuid(),$3,$4,'nomadic','pending',0,now())`,
      [communityId, valid, other, hidden],
    );
    await migration.query(
      `INSERT INTO app.presence_face_clock_ins
        (id,tenant_id,event_uid,facial_id,slug,sp_day,clock_hhmm,status,attempts,created_at,updated_at)
       VALUES ($1,$2,$1::uuid::text,'4','fixture-banco','2030-07-11','10:25','pending',0,now(),now())`,
      [clock, communityId],
    );
    const run = () => runPresenceNightly(worker, commitTime);
    assert.deepEqual((await Promise.all([run(), run()])).sort(), [false, true]);
    assert.equal(
      (
        await migration.query(
          "SELECT count(*)::int AS count FROM app.presence_events WHERE person_id=$1 AND type='out' AND source='auto' AND at=$2",
          [expired, cutoff],
        )
      ).rows[0]?.count,
      1,
    );
    assert.deepEqual(
      (
        await migration.query(
          "SELECT active,admission_status FROM app.presence_people WHERE id=$1",
          [expired],
        )
      ).rows,
      [{ active: false, admission_status: "access_expired" }],
    );
    assert.deepEqual(
      (
        await migration.query(
          "SELECT change,status,facial_id FROM app.presence_door_access_jobs WHERE person_id=$1",
          [expired],
        )
      ).rows,
      [{ change: "removed", status: "pending", facial_id: "4" }],
    );
    assert.equal(
      (
        await migration.query(
          "SELECT active FROM app.presence_people WHERE id=$1",
          [hidden],
        )
      ).rows[0]?.active,
      true,
    );
    assert.equal(
      (
        await worker.query("SELECT id FROM app.presence_people WHERE id=$1", [
          hidden,
        ])
      ).rowCount,
      0,
    );
    assert.equal(
      (
        await worker.query(
          "UPDATE app.presence_people SET active=false WHERE id=$1",
          [hidden],
        )
      ).rowCount,
      0,
    );
    const grant = () =>
      runLumaGrant(worker, "fixture", { nomadic: "fixture-tier" });
    await migration.query(
      `INSERT INTO app.presence_luma_revokes(id,tenant_id,person_id,status,attempts,updated_at,next_attempt_at)
       VALUES (gen_random_uuid(),$1,$2,'pending',1,now(),now()+interval '2 minutes')`,
      [communityId, valid],
    );
    assert.equal(await grant(), false);
    await migration.query(
      "UPDATE app.presence_luma_revokes SET next_attempt_at=NULL WHERE tenant_id=$1 AND person_id=$2",
      [communityId, valid],
    );
    assert.equal(await grant(), true);
    assert.equal(
      await runLumaGrant(worker, "fixture", { nomadic: "fixture-tier" }),
      false,
    );
    assert.equal(grantRequests, 1);
    assert.equal(await runLumaRevoke(worker, "fixture"), true);
    assert.equal(await runLumaRevoke(worker, "fixture"), false);
    assert.equal(revokeRequests, 1);
    assert.equal(await runFaceClock(worker, "fixture"), true);
    assert.equal(await runFaceClock(worker, "fixture"), false);
    assert.equal(faceRequests, 1);
    assert.equal(
      (
        await migration.query(
          "SELECT status FROM app.presence_face_clock_ins WHERE id=$1",
          [clock],
        )
      ).rows[0]?.status,
      "duplicate",
    );
    const reminders = (kind: "d7" | "d1") =>
      runReminders(worker, "fixture", "from@example.test", kind);
    assert.deepEqual(
      (await Promise.all([reminders("d7"), reminders("d7")])).sort(),
      [0, 1],
    );
    assert.equal(await reminders("d1"), 1);
    assert.equal(await reminders("d1"), 0);
    assert.equal(new Set(sent).size, 2);
    assert(sent.every((key) => key.startsWith("presence-reminder/")));
    await migration.query(
      `UPDATE app.presence_people SET admission_status='access_active',active=true,membership_ends_at=$2 WHERE id=$1`,
      [expired, renewedCutoff],
    );
    await migration.query(
      "UPDATE app.presence_people SET membership_ends_at=NULL WHERE id=$1",
      [tomorrow],
    );
    await migration.query(
      `INSERT INTO app.presence_door_access_jobs(id,tenant_id,person_id,change,status,facial_id,updated_at)
       VALUES (gen_random_uuid(),$1,$2,'restored','pending','4',$3)`,
      [communityId, expired, renewedCutoff],
    );
    assert.equal(await runPresenceNightly(worker, renewedCutoff), true);
    assert.deepEqual(
      (
        await migration.query(
          "SELECT change,facial_id FROM app.presence_door_access_jobs WHERE tenant_id=$1 AND person_id=$2 AND status='pending'",
          [communityId, expired],
        )
      ).rows,
      [{ change: "removed", facial_id: "4" }],
    );
    assert.equal(await runLumaRevoke(worker, "fixture"), true);
    assert.equal(await runLumaRevoke(worker, "fixture"), false);
    assert.equal(revokeRequests, 2);
  } finally {
    globalThis.fetch = oldFetch;
    await migration.query(
      "DELETE FROM app.presence_face_clock_ins WHERE id=$1",
      [clock],
    );
    for (const relation of [
      "presence_events",
      "presence_door_access_jobs",
      "presence_luma_grants",
      "presence_luma_revokes",
      "presence_membership_reminders",
      "presence_admission_exceptions",
    ])
      await migration.query(
        `DELETE FROM app.${relation} WHERE person_id=ANY($1::uuid[])`,
        [[expired, valid, tomorrow, hidden]],
      );
    await migration.query(
      "DELETE FROM app.presence_admission_audits WHERE person_ref=ANY($1::text[])",
      [[expired, valid]],
    );
    await migration.query(
      "DELETE FROM app.presence_people WHERE id=ANY($1::uuid[])",
      [[expired, valid, tomorrow, hidden]],
    );
    await migration.query(
      "DELETE FROM app.presence_maintenance_runs WHERE tenant_id=$1 AND due_at=ANY($2::timestamptz[])",
      [communityId, [cutoff, renewedCutoff]],
    );
    await migration.query("DELETE FROM app.tenants WHERE id=ANY($1::uuid[])", [
      addedTenant.rows.map((r) => r.id),
    ]);
  }
}
