import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { transaction } from "../packages/database/index.ts";
import {
  convexIdentitySnapshot,
  keycloakIdentitySnapshot,
  reconcilePlatformIdentities,
} from "../scripts/identity/platform-links.ts";

export async function exercisePlatformIdentities(api: pg.Pool, db: pg.Pool) {
  const tenant = randomUUID();
  const anotherTenant = randomUUID();
  const batch = randomUUID();
  const otherBatch = randomUUID();
  const member = randomUUID();
  const issuer = "https://identity.example.test/realms/founder-village";
  const subject = randomUUID();
  const actor = `${issuer}|${subject}`;
  const occupied = randomUUID();
  const formerlyConflicted = randomUUID();
  const withoutMembership = randomUUID();
  const users = [
    { _id: "matched", email: " Match@Example.test ", emailVerificationTime: 1 },
    {
      _id: "duplicate-a",
      email: "shared@example.test",
      emailVerificationTime: 1,
    },
    { _id: "duplicate-b", email: "SHARED@example.test" },
    {
      _id: "ambiguous",
      email: "ambiguous@example.test",
      emailVerificationTime: 1,
    },
    { _id: "unverified-source", email: "private@example.test" },
    {
      _id: "unverified-keycloak",
      email: "pending@example.test",
      emailVerificationTime: 1,
    },
    {
      _id: "disabled-keycloak",
      email: "disabled@example.test",
      emailVerificationTime: 1,
    },
    {
      _id: "no-membership",
      email: "no-access@example.test",
      emailVerificationTime: 1,
    },
    {
      _id: "occupied",
      email: "occupied@example.test",
      emailVerificationTime: 1,
    },
    {
      _id: "old-conflict",
      email: "conflict@example.test",
      emailVerificationTime: 1,
    },
    { _id: "skipped", email: "skipped@example.test", emailVerificationTime: 1 },
    { _id: "no-email", name: "Match" },
  ];
  const source = convexIdentitySnapshot.parse({
    exportDigest: "a".repeat(64),
    users,
    members: [{ _id: "legacy-member", klausUserId: "matched" }],
  });
  const realm = keycloakIdentitySnapshot.parse({
    realm: "founder-village",
    users: [
      {
        id: subject,
        email: "match@example.test",
        emailVerified: true,
        enabled: true,
      },
      {
        id: randomUUID(),
        email: "shared@example.test",
        emailVerified: true,
        enabled: true,
      },
      {
        id: randomUUID(),
        email: "ambiguous@example.test",
        emailVerified: true,
        enabled: true,
      },
      {
        id: randomUUID(),
        email: "AMBIGUOUS@example.test",
        emailVerified: false,
        enabled: false,
      },
      {
        id: randomUUID(),
        email: "private@example.test",
        emailVerified: true,
        enabled: true,
      },
      {
        id: randomUUID(),
        email: "pending@example.test",
        emailVerified: false,
        enabled: true,
      },
      {
        id: randomUUID(),
        email: "disabled@example.test",
        emailVerified: true,
        enabled: false,
      },
      {
        id: withoutMembership,
        email: "no-access@example.test",
        emailVerified: true,
        enabled: true,
      },
      {
        id: occupied,
        email: "occupied@example.test",
        emailVerified: true,
        enabled: true,
      },
      {
        id: formerlyConflicted,
        email: "conflict@example.test",
        emailVerified: true,
        enabled: true,
      },
    ],
  });
  await transaction(db, async (c) => {
    await c.query(
      "INSERT INTO app.tenants(id,name) VALUES ($1,'R-07 fixture'),($2,'R-07 other tenant')",
      [tenant, anotherTenant],
    );
    await c.query(
      `INSERT INTO app.memberships(tenant_id,actor) VALUES ($1,$3),($1,$4),($1,$5),($2,$6),($1,$7)`,
      [
        tenant,
        anotherTenant,
        actor,
        `${issuer}|${occupied}`,
        `${issuer}|${formerlyConflicted}`,
        `${issuer}|${withoutMembership}`,
        withoutMembership,
      ],
    );
    await c.query(
      `INSERT INTO app.members(id,tenant_id,actor,full_name,email) VALUES
       ($1,$2,NULL,'Match','match@example.test'),
       (gen_random_uuid(),$2,$3,'Already allocated','occupied@example.test')`,
      [member, tenant, `${issuer}|${occupied}`],
    );
    await c.query(
      `INSERT INTO app.platform_import_batches(id,tenant_id,source_deployment,export_digest,table_counts)
       VALUES ($1,$3,'fixture',$5,'{}'),($2,$4,'fixture',$5,'{}')`,
      [batch, otherBatch, tenant, anotherTenant, source.exportDigest],
    );
    await c.query(
      `INSERT INTO app.platform_import_ids(tenant_id,source_table,source_id,target_id,batch_id)
       VALUES ($1,'founderVillageMembers','legacy-member',$2,$3)`,
      [tenant, member, batch],
    );
    await c.query(
      `INSERT INTO app.platform_import_identities(tenant_id,source_user_id,state,batch_id)
       SELECT $1, id, CASE id WHEN 'old-conflict' THEN 'conflict'
                              WHEN 'skipped' THEN 'skipped' ELSE 'pending' END, $2
       FROM unnest($3::text[]) AS id`,
      [tenant, batch, users.map((user) => user._id)],
    );
    await c.query(
      `INSERT INTO app.platform_import_identities(tenant_id,source_user_id,state,batch_id)
       VALUES ($1,'matched','pending',$2)`,
      [anotherTenant, otherBatch],
    );
  });

  const ledger = () =>
    db.query(
      `SELECT tenant_id, source_user_id, state, actor, linked_at
       FROM app.platform_import_identities WHERE tenant_id IN ($1,$2)
       ORDER BY tenant_id,source_user_id`,
      [tenant, anotherTenant],
    );
  const memberActor = async () =>
    (await db.query("SELECT actor FROM app.members WHERE id = $1", [member]))
      .rows[0]?.actor;

  try {
    const before = (await ledger()).rows;
    await assert.rejects(
      reconcilePlatformIdentities(
        db,
        "apply",
        tenant,
        {
          ...source,
          users: source.users.filter((user) => user._id !== "no-email"),
        },
        realm,
        issuer,
      ),
      /do not cover the tenant ledger/,
    );
    await assert.rejects(
      reconcilePlatformIdentities(
        db,
        "apply",
        tenant,
        source,
        {
          ...realm,
          users: [...realm.users, realm.users[0]!],
        },
        issuer,
      ),
      /duplicate IDs/,
    );
    const plan = await reconcilePlatformIdentities(
      db,
      "plan",
      tenant,
      source,
      realm,
      issuer,
    );
    assert.deepEqual(plan.totals, {
      pending: 5,
      conflict: 5,
      linked: 1,
      skipped: 1,
      newlyLinked: 1,
    });
    assert.deepEqual(
      Object.fromEntries(
        plan.unresolved.map((row) => [row.sourceUserId, row.reason]),
      ),
      {
        ambiguous: "duplicate_email",
        "disabled-keycloak": "no_enabled_verified_keycloak_match",
        "duplicate-a": "duplicate_email",
        "duplicate-b": "duplicate_email",
        "no-email": "missing_or_invalid_email",
        "no-membership": "missing_enabled_membership",
        occupied: "actor_already_assigned",
        "old-conflict": "manual_review_required",
        "unverified-keycloak": "no_enabled_verified_keycloak_match",
        "unverified-source": "source_not_verified_or_inactive",
      },
    );
    assert.doesNotMatch(JSON.stringify(plan), /@|example\.test/);
    assert(!JSON.stringify(plan).includes(actor));
    assert(!JSON.stringify(plan).includes(subject));
    assert.deepEqual((await ledger()).rows, before);
    assert.equal(await memberActor(), null);

    assert.deepEqual(
      await reconcilePlatformIdentities(
        db,
        "apply",
        tenant,
        source,
        realm,
        issuer,
      ),
      { ...plan, mode: "apply" },
    );
    assert.equal(await memberActor(), actor);
    const applied = (await ledger()).rows;
    const linked = applied.find(
      (row) => row.tenant_id === tenant && row.source_user_id === "matched",
    );
    assert.equal(linked?.actor, actor);
    assert.equal(linked?.state, "linked");
    assert(linked?.linked_at instanceof Date);
    for (const { sourceUserId, state } of plan.unresolved)
      assert.equal(
        applied.find(
          (row) =>
            row.tenant_id === tenant && row.source_user_id === sourceUserId,
        )?.state,
        state,
      );
    assert.deepEqual(
      applied.filter((row) => row.tenant_id === anotherTenant),
      before.filter((row) => row.tenant_id === anotherTenant),
    );
    assert.equal(
      (
        await reconcilePlatformIdentities(
          db,
          "apply",
          tenant,
          source,
          realm,
          issuer,
        )
      ).totals.newlyLinked,
      0,
    );
    assert.deepEqual((await ledger()).rows, applied);
    await assert.rejects(
      api.query("SELECT * FROM app.platform_import_identities"),
      { code: "42501" },
    );
  } finally {
    await transaction(db, async (c) => {
      for (const table of [
        "platform_import_identities",
        "platform_import_ids",
        "platform_import_batches",
        "members",
        "memberships",
      ])
        await c.query(`DELETE FROM app.${table} WHERE tenant_id IN ($1,$2)`, [
          tenant,
          anotherTenant,
        ]);
      await c.query("DELETE FROM app.tenants WHERE id IN ($1,$2)", [
        tenant,
        anotherTenant,
      ]);
    });
  }
}
