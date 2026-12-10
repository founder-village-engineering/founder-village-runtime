import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { transaction } from "../packages/database/index.ts";
import { migrate } from "../packages/database/migrate.ts";

const adminReadable = [
  "presence_people",
  "presence_person_emails",
  "presence_person_facial_ids",
  "presence_events",
  "presence_registered_guests",
  "presence_haus_access_events",
  "presence_door_sync_exceptions",
  "presence_door_access_jobs",
];
const migratorOnly = [
  "presence_door_sync_nonces",
  "presence_door_sync_receipts",
];
const presenceTables = [...adminReadable, ...migratorOnly];

export async function exercisePresenceSchema(api: pg.Pool, migration: pg.Pool) {
  const history = () =>
    migration.query(
      "SELECT name, checksum, applied_at FROM public.fv_migrations ORDER BY name",
    );
  await migrate(migration, "app", "founder-village-app");
  const original = await history();
  assert(
    original.rows.some(
      (row) =>
        row.name === "founder-village-app/008_presence_people_events.sql",
    ),
  );
  await migrate(migration, "app", "founder-village-app");
  assert.deepEqual((await history()).rows, original.rows);

  const { rows: policies } = await migration.query(
    `SELECT relname, relrowsecurity, relforcerowsecurity
     FROM pg_class WHERE relnamespace = 'app'::regnamespace AND relname = ANY($1::text[])`,
    [presenceTables],
  );
  assert.equal(policies.length, presenceTables.length);
  assert(
    policies.every((row) => row.relrowsecurity && row.relforcerowsecurity),
  );
  const { rows: privileges } = await migration.query(
    `SELECT role, relation, has_table_privilege(role, 'app.' || relation, 'SELECT') AS reads,
            has_table_privilege(role, 'app.' || relation, 'INSERT, UPDATE, DELETE, TRUNCATE') AS writes
       FROM unnest($1::text[]) AS role CROSS JOIN unnest($2::text[]) AS relation`,
    [
      ["api", "worker", "hasura", "monitor", "migrator"].map(
        (role) => "fv_founder_village_app_" + role,
      ),
      presenceTables,
    ],
  );
  for (const { role, relation, reads, writes } of privileges) {
    assert.equal(
      reads,
      role.endsWith("_migrator") ||
        (role.endsWith("_api") && adminReadable.includes(relation)),
      `${role}: ${relation}`,
    );
    assert.equal(writes, role.endsWith("_migrator"), `${role}: ${relation}`);
  }

  const [
    tenantId,
    otherTenant,
    administrator,
    member,
    company,
    memberPerson,
    guestPerson,
    otherPerson,
    entry,
  ] = Array.from({ length: 9 }, () => randomUUID()) as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const adminActor = "presence-admin-" + administrator;
  const memberActor = "presence-member-" + member;
  const asActor = <T>(
    actor: string,
    tenant: string,
    fn: (c: pg.PoolClient) => Promise<T>,
  ) =>
    transaction(api, async (c) => {
      await c.query(
        "SELECT set_config('fv.actor',$1,true), set_config('fv.tenant',$2,true)",
        [actor, tenant],
      );
      return fn(c);
    });
  await transaction(migration, async (c) => {
    await c.query(
      "INSERT INTO app.tenants(id,name) VALUES ($1,'R-03 fixture'),($2,'R-03 other fixture')",
      [tenantId, otherTenant],
    );
    await c.query(
      "INSERT INTO app.memberships(tenant_id,actor) VALUES ($1,$3),($1,$4),($2,$3)",
      [tenantId, otherTenant, adminActor, memberActor],
    );
    await c.query(
      `INSERT INTO app.members(id,tenant_id,actor,full_name,email) VALUES
        ($1,$3,$4,'Administrator','presence-admin@example.test'),
        ($2,$3,$5,'Member','presence-member@example.test')`,
      [administrator, member, tenantId, adminActor, memberActor],
    );
    await c.query(
      `INSERT INTO app.companies(id,tenant_id,founder_id,name,slug)
       VALUES ($1,$2,$3,'Founder Village','founder-village')`,
      [company, tenantId, administrator],
    );
    await c.query(
      `INSERT INTO app.company_memberships(id,tenant_id,company_id,member_id,role,status)
       VALUES (gen_random_uuid(),$1,$2,$3,'owner','active')`,
      [tenantId, company, administrator],
    );
    await c.query(
      `INSERT INTO app.presence_people(id,tenant_id,member_id,source_uuid,name,kind,active,
          admission_status,tier,membership_source,door_revision) VALUES
        ($1,$4,$5,'presence-member','Member','member',true,'access_active','residence','stripe',2),
        ($2,$4,NULL,'presence-guest','Guest','guest',true,NULL,NULL,NULL,0),
        ($3,$6,NULL,'presence-member','Other tenant','member',true,NULL,NULL,NULL,0)`,
      [memberPerson, guestPerson, otherPerson, tenantId, member, otherTenant],
    );
    await c.query(
      `INSERT INTO app.presence_person_emails(id,tenant_id,person_id,email,source) VALUES
        (gen_random_uuid(),$1,$2,'shared@example.test','migration'),
        (gen_random_uuid(),$1,$3,'shared@example.test','checkin')`,
      [tenantId, memberPerson, guestPerson],
    );
    await c.query(
      `INSERT INTO app.presence_person_facial_ids(id,tenant_id,person_id,facial_id)
       VALUES (gen_random_uuid(),$1,$2,'door-1')`,
      [tenantId, memberPerson],
    );
    await c.query(
      `INSERT INTO app.presence_events(id,tenant_id,source_event_id,seq,person_id,area,type,at,reason,host_person_id)
       VALUES ($1,$2,'1',1,$3,'front-door','in','2026-12-10T12:00:00Z','member_guest',$4)`,
      [entry, tenantId, guestPerson, memberPerson],
    );
    await c.query(
      `INSERT INTO app.presence_registered_guests(id,tenant_id,source_uuid,person_id,first_name,last_name,email,reason)
       VALUES (gen_random_uuid(),$1,'guest-1',$2,'Guest','Fixture','guest@example.test','member_guest')`,
      [tenantId, guestPerson],
    );
    await c.query(
      `INSERT INTO app.presence_haus_access_events(id,tenant_id,event_uid,occurred_at,source,decision,door_opened,
          person_type,person_ref,person_name,credential,action,request_id,test,person_id,presence_event_id,skip_reason,raw)
       VALUES
        (gen_random_uuid(),$1,'evt-1','2026-12-10T12:00:00Z','idface','granted',true,'guest','presence-guest',
         'Guest','face','entry','req-1',false,$2,$3,NULL,'{}'),
        (gen_random_uuid(),$1,'evt-2','2026-12-10T12:00:01Z','idface','granted',true,'guest','presence-guest',
         'Guest','face','entry','req-1',false,$2,NULL,'request_id','{}')`,
      [tenantId, guestPerson, entry],
    );
    await c.query(
      `INSERT INTO app.presence_door_sync_nonces(id,tenant_id,nonce,seen_at)
       VALUES (gen_random_uuid(),$1,'nonce-1',now())`,
      [tenantId],
    );
    await c.query(
      `INSERT INTO app.presence_door_sync_receipts(id,tenant_id,sync_id,body_sha256,response,received_at)
       VALUES (gen_random_uuid(),$1,'sync-1',repeat('a',64),'{}',now())`,
      [tenantId],
    );
    await c.query(
      `INSERT INTO app.presence_door_access_jobs(id,tenant_id,person_id,change,status,facial_id)
       VALUES (gen_random_uuid(),$1,$2,'removed','pending','door-1')`,
      [tenantId, memberPerson],
    );
  });

  try {
    await asActor(memberActor, tenantId, async (c) => {
      assert.deepEqual(
        (await c.query("SELECT id FROM app.presence_people")).rows,
        [{ id: memberPerson }],
      );
      for (const relation of adminReadable.slice(1))
        assert.equal(
          (await c.query(`SELECT * FROM app.${relation}`)).rowCount,
          0,
          relation,
        );
    });
    await asActor(adminActor, tenantId, async (c) => {
      assert.deepEqual(
        (
          await c.query(
            "SELECT source_uuid FROM app.presence_people ORDER BY source_uuid",
          )
        ).rows,
        [{ source_uuid: "presence-guest" }, { source_uuid: "presence-member" }],
      );
      assert.equal(
        (await c.query("SELECT * FROM app.presence_person_emails")).rowCount,
        2,
      );
      assert.equal(
        (await c.query("SELECT * FROM app.presence_haus_access_events"))
          .rowCount,
        2,
      );
      await assert.rejects(
        c.query("SELECT * FROM app.presence_door_sync_nonces"),
        { code: "42501" },
      );
    });
    await asActor(adminActor, otherTenant, async (c) => {
      for (const relation of adminReadable)
        assert.equal(
          (await c.query(`SELECT * FROM app.${relation}`)).rowCount,
          0,
          relation,
        );
    });
    assert.equal(
      (await api.query("SELECT * FROM app.presence_people")).rowCount,
      0,
    );
    await assert.rejects(
      asActor(adminActor, tenantId, (c) =>
        c.query("DELETE FROM app.presence_events"),
      ),
      { code: "42501" },
    );
    await assert.rejects(
      migration.query(
        `INSERT INTO app.presence_events(id,tenant_id,seq,person_id,area,type,at)
         VALUES (gen_random_uuid(),$1,2,$2,'front-door','in',now())`,
        [tenantId, otherPerson],
      ),
      { code: "23503" },
    );
    await assert.rejects(
      migration.query(
        `INSERT INTO app.presence_events(id,tenant_id,seq,person_id,area,type,at)
         VALUES (gen_random_uuid(),$1,1,$2,'front-door','out',now())`,
        [tenantId, guestPerson],
      ),
      { code: "23505" },
    );
    await assert.rejects(
      migration.query(
        `INSERT INTO app.presence_haus_access_events(id,tenant_id,event_uid,occurred_at,source,decision,door_opened,
            person_type,person_ref,person_name,credential,action,test,raw)
         VALUES (gen_random_uuid(),$1,'evt-1',now(),'idface','granted',true,'guest','x','x','face','entry',false,'{}')`,
        [tenantId],
      ),
      { code: "23505" },
    );
    await assert.rejects(
      migration.query(
        `INSERT INTO app.presence_door_sync_receipts(id,tenant_id,sync_id,body_sha256,response,received_at)
         VALUES (gen_random_uuid(),$1,'sync-2','not-a-digest','{}',now())`,
        [tenantId],
      ),
      { code: "23514" },
    );
  } finally {
    await transaction(migration, async (c) => {
      for (const relation of [
        "presence_door_access_jobs",
        "presence_door_sync_receipts",
        "presence_door_sync_nonces",
        "presence_haus_access_events",
        "presence_registered_guests",
        "presence_events",
        "presence_person_facial_ids",
        "presence_person_emails",
        "presence_people",
        "company_memberships",
        "companies",
        "members",
        "memberships",
      ]) {
        await c.query(
          `DELETE FROM app.${relation} WHERE tenant_id IN ($1,$2)`,
          [tenantId, otherTenant],
        );
      }
      await c.query("DELETE FROM app.tenants WHERE id IN ($1,$2)", [
        tenantId,
        otherTenant,
      ]);
    });
  }
}
