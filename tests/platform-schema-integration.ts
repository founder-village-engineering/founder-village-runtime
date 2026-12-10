import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { transaction } from "../packages/database/index.ts";
import { migrate } from "../packages/database/migrate.ts";

const platformTables = [
  "member_platform_details",
  "company_platform_details",
  "company_memberships",
  "member_access",
  "member_access_requests",
  "member_invites",
  "member_admin_grants",
  "member_applications",
  "member_contact_messages",
  "member_kyc_checks",
  "member_audit_events",
  "member_access_audits",
  "member_balance_audits",
  "member_since_audits",
  "member_calendar",
  "member_announcements",
  "member_bounties",
  "entrance_tablets",
  "kiosk_settings",
  "kiosk_sessions",
  "member_check_ins",
];

const apiWriteTables = new Set([
  "member_access_requests",
  "member_invites",
  "member_access_audits",
  "member_balance_audits",
  "member_since_audits",
  "member_platform_details",
  "member_applications",
  "member_calendar",
  "member_bounties",
  "member_kyc_checks",
]);

export async function exercisePlatformSchema(api: pg.Pool, migration: pg.Pool) {
  const history = () =>
    migration.query(
      "SELECT name, checksum, applied_at FROM public.fv_migrations ORDER BY name",
    );
  await migrate(migration, "app", "founder-village-app");
  const original = await history();
  assert(
    original.rows.some(
      (row) =>
        row.name === "founder-village-app/007_platform_members_access.sql",
    ),
  );
  await migrate(migration, "app", "founder-village-app");
  assert.deepEqual((await history()).rows, original.rows);

  const { rows: policies } = await migration.query(
    `SELECT relname, relrowsecurity, relforcerowsecurity
     FROM pg_class WHERE relnamespace = 'app'::regnamespace AND relname = ANY($1::text[])`,
    [platformTables],
  );
  assert.equal(policies.length, platformTables.length);
  assert(
    policies.every((row) => row.relrowsecurity && row.relforcerowsecurity),
  );
  const { rows: privileges } = await migration.query(
    `SELECT role, relation, has_table_privilege(role, 'app.' || relation, 'SELECT') AS reads,
            has_table_privilege(role, 'app.' || relation, 'INSERT, UPDATE, DELETE, TRUNCATE') AS writes,
            has_database_privilege(role, current_database(), 'CONNECT') AS connects
       FROM unnest($1::text[]) AS role CROSS JOIN unnest($2::text[]) AS relation`,
    [
      ["api", "worker", "hasura", "monitor", "migrator"].map(
        (role) => "fv_founder_village_app_" + role,
      ),
      platformTables,
    ],
  );
  for (const { role, relation, reads, writes, connects } of privileges) {
    assert(connects, role);
    assert.equal(
      reads,
      role.endsWith("_migrator") || role.endsWith("_api"),
      `${role}: ${relation}`,
    );
    assert.equal(
      writes,
      role.endsWith("_migrator") ||
        (role.endsWith("_api") && apiWriteTables.has(relation)),
      `${role}: ${relation}`,
    );
  }

  const [
    tenantId,
    otherTenant,
    administrator,
    member,
    pending,
    company,
    otherCompany,
    ordinaryCompany,
  ] = Array.from({ length: 8 }, () => randomUUID()) as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const adminActor = "schema-admin-" + administrator;
  const memberActor = "schema-member-" + member;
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
      "INSERT INTO app.tenants(id,name) VALUES ($1,'R-02 fixture'),($2,'R-02 other fixture')",
      [tenantId, otherTenant],
    );
    await c.query(
      "INSERT INTO app.memberships(tenant_id,actor) VALUES ($1,$3),($1,$4),($2,$3)",
      [tenantId, otherTenant, adminActor, memberActor],
    );
    await c.query(
      `INSERT INTO app.members(id,tenant_id,actor,full_name,email) VALUES
        ($1,$4,$6,'Administrator','schema-admin@example.test'),
        ($2,$4,$7,'Member','schema-member@example.test'),
        ($3,$5,NULL,'Pending','schema-pending@example.test')`,
      [
        administrator,
        member,
        pending,
        tenantId,
        otherTenant,
        adminActor,
        memberActor,
      ],
    );
    await c.query(
      `INSERT INTO app.companies(id,tenant_id,founder_id,name,slug) VALUES
        ($1,$4,$6,'Founder Village','founder-village'),($2,$5,$7,'Other','founder-village'),
        ($3,$4,$8,'Ordinary company','ordinary-company')`,
      [
        company,
        otherCompany,
        ordinaryCompany,
        tenantId,
        otherTenant,
        administrator,
        pending,
        member,
      ],
    );
    await c.query(
      `INSERT INTO app.company_memberships(id,tenant_id,company_id,member_id,role,status) VALUES
        (gen_random_uuid(),$1,$2,$4,'owner','active'),(gen_random_uuid(),$1,$3,$5,'admin','active')`,
      [tenantId, company, ordinaryCompany, administrator, member],
    );
    await c.query(
      `INSERT INTO app.member_access(id,tenant_id,member_id,email,role,status)
       VALUES (gen_random_uuid(),$1,$2,'schema-member@example.test','admin','approved')`,
      [tenantId, member],
    );
    await c.query(
      `INSERT INTO app.member_platform_details(tenant_id,member_id,token_balance_units)
       VALUES ($1,$2,18446744073709551616),($1,$3,0),($4,$5,0)`,
      [tenantId, member, administrator, otherTenant, pending],
    );
    await c.query(
      `INSERT INTO app.member_announcements(id,tenant_id,title,body,week) VALUES
        (gen_random_uuid(),$1,'visible','fixture','2026-W01'),
        (gen_random_uuid(),$2,'other tenant','fixture','2026-W01')`,
      [tenantId, otherTenant],
    );
    await c.query(
      `INSERT INTO app.member_bounties(id,tenant_id,key,title,description,audience,status,action_url,deleted_at,version) VALUES
        (gen_random_uuid(),$1,'published','Published','fixture','member','published','',NULL,1),
        (gen_random_uuid(),$1,'draft','Draft','fixture','member','draft','',NULL,1),
        (gen_random_uuid(),$1,'deleted','Deleted','fixture','member','published','',now(),1)`,
      [tenantId],
    );
    await c.query(
      `INSERT INTO app.kiosk_settings(id,tenant_id,asset,whatsapp_url,google_review_url,luma_url,wifi_ssid,wifi_password)
       VALUES (gen_random_uuid(),$1,'founder-haus','','','','fixture','fixture-only'),
              (gen_random_uuid(),$2,'founder-haus','','','','fixture','fixture-only')`,
      [tenantId, otherTenant],
    );
  });

  try {
    await asActor(memberActor, tenantId, async (c) => {
      assert.equal(
        (
          await c.query("SELECT app.is_member_platform_admin($1) AS admin", [
            tenantId,
          ])
        ).rows[0]?.admin,
        false,
      );
      assert.deepEqual(
        (
          await c.query(
            "SELECT member_id, token_balance_units FROM app.member_platform_details",
          )
        ).rows,
        [{ member_id: member, token_balance_units: "18446744073709551616" }],
      );
      assert.equal(
        (await c.query("SELECT * FROM app.kiosk_settings")).rowCount,
        0,
      );
      assert.deepEqual(
        (await c.query("SELECT title FROM app.member_announcements")).rows,
        [{ title: "visible" }],
      );
      assert.deepEqual(
        (await c.query("SELECT key FROM app.member_bounties")).rows,
        [{ key: "published" }],
      );
    });
    await asActor(adminActor, tenantId, async (c) => {
      assert.equal(
        (
          await c.query("SELECT app.is_member_platform_admin($1) AS admin", [
            tenantId,
          ])
        ).rows[0]?.admin,
        true,
      );
      assert.deepEqual(
        (await c.query("SELECT tenant_id FROM app.kiosk_settings")).rows,
        [{ tenant_id: tenantId }],
      );
    });
    await asActor(adminActor, otherTenant, async (c) => {
      assert.equal(
        (await c.query("SELECT * FROM app.kiosk_settings")).rowCount,
        0,
      );
      assert.equal(
        (await c.query("SELECT * FROM app.member_platform_details")).rowCount,
        0,
      );
    });
    await asActor("schema-unregistered", tenantId, async (c) => {
      assert.equal(
        (await c.query("SELECT * FROM app.member_announcements")).rowCount,
        0,
      );
    });
    assert.equal(
      (await api.query("SELECT * FROM app.kiosk_settings")).rowCount,
      0,
    );
    await assert.rejects(
      asActor(adminActor, tenantId, (c) =>
        c.query("DELETE FROM app.kiosk_settings"),
      ),
      { code: "42501" },
    );
    await assert.rejects(
      migration.query(
        `INSERT INTO app.company_memberships(id,tenant_id,company_id,member_id,role,status)
       VALUES (gen_random_uuid(),$1,$2,$3,'admin','active')`,
        [tenantId, otherCompany, member],
      ),
      { code: "23503" },
    );
  } finally {
    await transaction(migration, async (c) => {
      for (const relation of [
        "kiosk_settings",
        "member_bounties",
        "member_announcements",
        "member_platform_details",
        "member_access",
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
