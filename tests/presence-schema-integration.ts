import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { transaction } from "../packages/database/index.ts";
import { migrate } from "../packages/database/migrate.ts";
import { exercisePresenceRoutes } from "./presence-routes-integration.ts";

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
const admissionAdminReadable = [
  "presence_admin_audits",
  "presence_admission_audits",
  "presence_identity_conflicts",
  "presence_admission_exceptions",
  "presence_membership_reminders",
  "presence_luma_grants",
  "presence_luma_revokes",
  "presence_leads",
  "presence_face_clock_ins",
  "presence_person_photos",
];
const admissionMigratorOnly = [
  "presence_admission_stripe_events",
  "presence_onboarding_replacement_invites",
  "presence_onboarding_invites",
  "presence_member_credentials",
  "presence_rate_limits",
];
const presenceTables = [
  ...adminReadable,
  ...migratorOnly,
  ...admissionAdminReadable,
  ...admissionMigratorOnly,
];
const routeRead = [
  ...migratorOnly,
  ...admissionMigratorOnly.filter(
    (table) => table !== "presence_member_credentials",
  ),
];
const routeWrite = [
  ...routeRead,
  "presence_people",
  "presence_person_emails",
  "presence_person_facial_ids",
  "presence_events",
  "presence_registered_guests",
  "presence_haus_access_events",
  "presence_door_sync_exceptions",
  "presence_door_access_jobs",
  "presence_admission_audits",
  "presence_admission_exceptions",
  "presence_luma_grants",
  "presence_luma_revokes",
  "presence_face_clock_ins",
  "presence_person_photos",
];
const workerReadable = [
  "presence_people",
  "presence_events",
  "presence_door_access_jobs",
  "presence_admission_exceptions",
  "presence_membership_reminders",
  "presence_luma_grants",
  "presence_luma_revokes",
  "presence_face_clock_ins",
];
const workerInsertable = [
  "presence_events",
  "presence_door_access_jobs",
  "presence_admission_audits",
  "presence_admission_exceptions",
  "presence_membership_reminders",
  "presence_luma_revokes",
];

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
  assert(
    original.rows.some(
      (row) => row.name === "founder-village-app/009_presence_admission.sql",
    ),
  );
  assert(
    original.rows.some(
      (row) => row.name === "founder-village-app/012_presence_routes.sql",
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
            has_any_column_privilege(role, 'app.' || relation, 'SELECT') AS reads_columns,
            has_table_privilege(role, 'app.' || relation, 'INSERT, UPDATE, DELETE, TRUNCATE') AS writes
       FROM unnest($1::text[]) AS role CROSS JOIN unnest($2::text[]) AS relation`,
    [
      ["api", "worker", "hasura", "monitor", "migrator"].map(
        (role) => "fv_founder_village_app_" + role,
      ),
      presenceTables,
    ],
  );
  for (const { role, relation, reads, reads_columns, writes } of privileges) {
    const canRead =
      role.endsWith("_migrator") ||
      (role.endsWith("_api") &&
        [...adminReadable, ...admissionAdminReadable, ...routeRead].includes(
          relation,
        )) ||
      (role.endsWith("_worker") && workerReadable.includes(relation));
    assert.equal(reads, canRead, `${role}: ${relation}`);
    assert.equal(reads_columns, canRead, `${role}: ${relation}`);
    const apiWritable = [
      "presence_people",
      "presence_events",
      "presence_registered_guests",
      "presence_admin_audits",
      "presence_admission_audits",
      "presence_onboarding_invites",
      "presence_door_access_jobs",
      "presence_face_clock_ins",
      "presence_person_photos",
    ];
    assert.equal(
      writes,
      role.endsWith("_migrator") ||
        (role.endsWith("_api") &&
          (routeWrite.includes(relation) || apiWritable.includes(relation))) ||
        (role.endsWith("_worker") && workerInsertable.includes(relation)),
      `${role}: ${relation}`,
    );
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
  const invite = randomUUID();
  const photoKey = `${tenantId}/presence/${memberPerson}/fixture.webp`;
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
    await c.query(
      `INSERT INTO app.presence_admission_exceptions(id,tenant_id,person_id,reason,opened_at)
       VALUES (gen_random_uuid(),$1,$2,'photo_rejected',now())`,
      [tenantId, memberPerson],
    );
    await c.query(
      `INSERT INTO app.presence_leads(id,tenant_id,person_id,email,tags,event_approved_count,
          event_checked_in_count,source,created_at,updated_at)
       VALUES (gen_random_uuid(),$1,$2,'lead@example.test',ARRAY['fixture'],1,0,'luma_import',now(),now()),
              (gen_random_uuid(),$3,$4,'lead@example.test',ARRAY['other'],1,0,'luma_import',now(),now())`,
      [tenantId, memberPerson, otherTenant, otherPerson],
    );
    await c.query(
      `INSERT INTO app.presence_person_photos(id,tenant_id,person_id,object_key,mime,updated_at)
       VALUES (gen_random_uuid(),$1,$2,$3,'image/webp',now())`,
      [tenantId, memberPerson, photoKey],
    );
    await c.query(
      `INSERT INTO app.presence_admission_stripe_events(id,tenant_id,event_id,received_at)
       VALUES (gen_random_uuid(),$1,'fixture-stripe-event',now()),
              (gen_random_uuid(),$2,'fixture-stripe-event',now())`,
      [tenantId, otherTenant],
    );
    await c.query(
      `INSERT INTO app.presence_onboarding_invites(id,tenant_id,person_id,created_at,token_hash,email_due)
       VALUES ($1,$2,$3,now(),repeat('a',64),true)`,
      [invite, tenantId, memberPerson],
    );
    await c.query(
      `INSERT INTO app.presence_onboarding_replacement_invites(id,tenant_id,source_invite_id,
          source_token_hash,token_hash,expires_at)
       VALUES (gen_random_uuid(),$1,$2,repeat('a',64),repeat('b',64),now()+interval '1 day')`,
      [tenantId, invite],
    );
    await c.query(
      `INSERT INTO app.presence_member_credentials(id,tenant_id,person_id,login_email,password_hash,created_at,updated_at)
       VALUES (gen_random_uuid(),$1,$2,'archive@example.test','synthetic-hash',now(),now())`,
      [tenantId, memberPerson],
    );
  });

  try {
    await asActor(memberActor, tenantId, async (c) => {
      assert.deepEqual(
        (await c.query("SELECT id FROM app.presence_people")).rows,
        [{ id: memberPerson }],
      );
      for (const relation of [
        ...adminReadable.slice(1),
        ...admissionAdminReadable,
      ])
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
      assert.deepEqual(
        (await c.query("SELECT tags FROM app.presence_leads")).rows,
        [{ tags: ["fixture"] }],
      );
      assert.deepEqual(
        (await c.query("SELECT object_key FROM app.presence_person_photos"))
          .rows,
        [{ object_key: photoKey }],
      );
      assert.equal(
        (await c.query("SELECT id FROM app.presence_admission_exceptions"))
          .rowCount,
        1,
      );
      assert.equal(
        (await c.query("SELECT * FROM app.presence_door_sync_nonces")).rowCount,
        0,
      );
      assert.equal(
        (await c.query("SELECT * FROM app.presence_door_sync_receipts"))
          .rowCount,
        0,
      );
    });
    await asActor(adminActor, otherTenant, async (c) => {
      for (const relation of [...adminReadable, ...admissionAdminReadable])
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
    assert.equal(
      (
        await asActor(memberActor, tenantId, (c) =>
          c.query("DELETE FROM app.presence_events"),
        )
      ).rowCount,
      0,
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
    for (const relation of admissionMigratorOnly) {
      if (routeRead.includes(relation)) {
        assert.equal(
          (
            await asActor(adminActor, tenantId, (c) =>
              c.query(`SELECT * FROM app.${relation}`),
            )
          ).rowCount,
          0,
          relation,
        );
      } else {
        await assert.rejects(
          asActor(adminActor, tenantId, (c) =>
            c.query(`SELECT * FROM app.${relation}`),
          ),
          { code: "42501" },
        );
      }
    }
    await assert.rejects(
      asActor(adminActor, tenantId, (c) =>
        c.query("DELETE FROM app.presence_leads"),
      ),
      { code: "42501" },
    );
    await assert.rejects(
      migration.query(
        `INSERT INTO app.presence_person_photos(id,tenant_id,person_id,object_key,mime,updated_at)
         VALUES (gen_random_uuid(),$1,$2,$3,'image/webp',now())`,
        [tenantId, otherPerson, photoKey],
      ),
      { code: "23503" },
    );
    await assert.rejects(
      migration.query(
        `INSERT INTO app.presence_onboarding_replacement_invites(id,tenant_id,source_invite_id,
            source_token_hash,token_hash,expires_at)
         VALUES (gen_random_uuid(),$1,$2,repeat('a',64),repeat('b',64),now())`,
        [otherTenant, invite],
      ),
      { code: "23503" },
    );
    await assert.rejects(
      migration.query(
        `INSERT INTO app.presence_admission_stripe_events(id,tenant_id,event_id,received_at)
         VALUES (gen_random_uuid(),$1,'fixture-stripe-event',now())`,
        [tenantId],
      ),
      { code: "23505" },
    );
  } finally {
    await transaction(migration, async (c) => {
      for (const relation of [
        ...admissionMigratorOnly,
        ...admissionAdminReadable,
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
  await exercisePresenceRoutes(api, migration);
}
