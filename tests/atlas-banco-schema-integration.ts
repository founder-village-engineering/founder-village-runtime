import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { transaction } from "../packages/database/index.ts";
import { migrate } from "../packages/database/migrate.ts";

const tables = [
  "presence_atlas_relationships",
  "presence_atlas_intros",
  "presence_atlas_imports",
  "presence_atlas_import_rows",
  "presence_atlas_import_intros",
  "presence_atlas_audits",
  "banco_people",
  "banco_entries",
  "banco_audits",
  "banco_auth_attempts",
];

export async function exerciseAtlasBancoSchema(
  api: pg.Pool,
  migration: pg.Pool,
) {
  const history = () =>
    migration.query(
      "SELECT name, checksum, applied_at FROM public.fv_migrations ORDER BY name",
    );
  await migrate(migration, "app", "founder-village-app");
  const original = (await history()).rows;
  assert(
    original.some(
      (row) => row.name === "founder-village-app/011_atlas_banco.sql",
    ),
  );
  await migrate(migration, "app", "founder-village-app");
  assert.deepEqual((await history()).rows, original);

  const { rows: policies } = await migration.query(
    `SELECT relname, relrowsecurity, relforcerowsecurity
       FROM pg_class
      WHERE relnamespace = 'app'::regnamespace AND relname = ANY($1::text[])`,
    [tables],
  );
  assert.equal(policies.length, tables.length);
  assert(
    policies.every((row) => row.relrowsecurity && row.relforcerowsecurity),
  );

  const { rows: privileges } = await migration.query(
    `SELECT role, relation, privilege,
            has_table_privilege('fv_founder_village_app_' || role, 'app.' || relation, privilege) AS granted
       FROM unnest($1::text[]) AS role
      CROSS JOIN unnest($2::text[]) AS relation
      CROSS JOIN unnest($3::text[]) AS privilege`,
    [
      ["api", "worker", "hasura", "monitor", "migrator"],
      tables,
      [
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
        "TRUNCATE",
        "REFERENCES",
        "TRIGGER",
      ],
    ],
  );
  for (const { role, relation, privilege, granted } of privileges) {
    assert.equal(
      granted,
      role === "migrator" ||
        (role === "api" &&
          (privilege === "SELECT" ||
            privilege === "INSERT" ||
            (privilege === "UPDATE" &&
              ![
                "presence_atlas_audits",
                "banco_audits",
                "banco_auth_attempts",
              ].includes(relation)) ||
            (privilege === "DELETE" &&
              ["presence_atlas_intros", "banco_entries"].includes(relation)))),
      `${role}: ${relation} ${privilege}`,
    );
  }

  const tenantId = randomUUID();
  const otherTenant = randomUUID();
  const admin = randomUUID();
  const member = randomUUID();
  const company = randomUUID();
  const person = randomUUID();
  const adminActor = "https://issuer.example.test|" + admin;
  const memberActor = "https://issuer.example.test|" + member;
  try {
    await transaction(migration, async (c) => {
      await c.query(
        "INSERT INTO app.tenants(id,name) VALUES ($1,'R-05 fixture'),($2,'R-05 other fixture')",
        [tenantId, otherTenant],
      );
      await c.query(
        "INSERT INTO app.memberships(tenant_id,actor) VALUES ($1,$3),($1,$4),($2,$3)",
        [tenantId, otherTenant, adminActor, memberActor],
      );
      await c.query(
        `INSERT INTO app.members(id,tenant_id,actor,full_name,email) VALUES
          ($1,$3,$4,'Administrator','atlas-banco-admin@example.test'),
          ($2,$3,$5,'Member','atlas-banco-member@example.test')`,
        [admin, member, tenantId, adminActor, memberActor],
      );
      await c.query(
        `INSERT INTO app.companies(id,tenant_id,founder_id,name,slug)
          VALUES ($1,$2,$3,'Founder Village','founder-village')`,
        [company, tenantId, admin],
      );
      await c.query(
        `INSERT INTO app.company_memberships(id,tenant_id,company_id,member_id,role,status)
          VALUES (gen_random_uuid(),$1,$2,$3,'admin','active')`,
        [tenantId, company, admin],
      );
      await c.query(
        `INSERT INTO app.presence_people(id,tenant_id,member_id,name,kind,active)
          VALUES ($1,$2,$3,'Member','member',true)`,
        [person, tenantId, member],
      );
      await c.query(
        `INSERT INTO app.presence_atlas_relationships
          (id,tenant_id,person_id,status,notes,discovery,answers,next_steps,created_at,updated_at,updated_by)
          VALUES (gen_random_uuid(),$1,$2,'met','Private notes','',ARRAY[]::text[],'',now(),now(),$3)`,
        [tenantId, person, admin],
      );
      await c.query(
        `INSERT INTO app.banco_people(id,tenant_id,slug,name,daily_target_minutes,start_date,created_at,updated_at)
          VALUES (gen_random_uuid(),$1,'staff','Staff',480,CURRENT_DATE,now(),now()),
                 (gen_random_uuid(),$2,'staff','Other staff',480,CURRENT_DATE,now(),now())`,
        [tenantId, otherTenant],
      );
      await c.query(
        `INSERT INTO app.banco_entries(id,tenant_id,person_slug,entry_date,entrada1,obs,pay_minutes,created_at,updated_at)
          VALUES (gen_random_uuid(),$1,'staff',CURRENT_DATE,'09:00','',0,now(),now())`,
        [tenantId],
      );
      await c.query(
        `INSERT INTO app.banco_auth_attempts(id,tenant_id,scope,key,success,at)
          VALUES (gen_random_uuid(),$1,'bot-auth','local-fixture',false,now())`,
        [tenantId],
      );
    });

    const readAs = (actor: string, tenant: string) =>
      transaction(api, async (c) => {
        await c.query(
          "SELECT set_config('fv.actor',$1,true), set_config('fv.tenant',$2,true)",
          [actor, tenant],
        );
        return {
          atlas: (
            await c.query("SELECT notes FROM app.presence_atlas_relationships")
          ).rows,
          banco: (await c.query("SELECT tenant_id FROM app.banco_people")).rows,
        };
      });
    assert.deepEqual(await readAs(adminActor, tenantId), {
      atlas: [{ notes: "Private notes" }],
      banco: [{ tenant_id: tenantId }],
    });
    for (const [actor, tenant] of [
      [memberActor, tenantId],
      [adminActor, otherTenant],
      [adminActor, ""],
    ] as const) {
      assert.deepEqual(await readAs(actor, tenant), { atlas: [], banco: [] });
    }
    assert.equal(
      (await api.query("SELECT * FROM app.banco_auth_attempts")).rowCount,
      0,
    );
    await assert.rejects(
      migration.query(
        `INSERT INTO app.presence_atlas_relationships
          (id,tenant_id,person_id,status,notes,discovery,answers,next_steps,created_at,updated_at,updated_by)
          VALUES (gen_random_uuid(),$1,$2,'met','','',ARRAY[]::text[],'',now(),now(),$3)`,
        [otherTenant, person, admin],
      ),
      { code: "23503" },
    );
  } finally {
    await transaction(migration, async (c) => {
      for (const table of [
        "banco_auth_attempts",
        "banco_entries",
        "banco_people",
        "presence_atlas_relationships",
        "presence_people",
        "company_memberships",
        "companies",
        "members",
        "memberships",
      ]) {
        await c.query(`DELETE FROM app.${table} WHERE tenant_id IN ($1,$2)`, [
          tenantId,
          otherTenant,
        ]);
      }
      await c.query("DELETE FROM app.tenants WHERE id IN ($1,$2)", [
        tenantId,
        otherTenant,
      ]);
    });
  }
}
