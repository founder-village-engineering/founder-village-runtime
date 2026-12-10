import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { transaction } from "../packages/database/index.ts";
import { communityId } from "../packages/frontend-contracts/founder-village-app/members.ts";
import { mappings, project } from "../scripts/convex-import-mapping.ts";
import {
  importConvex,
  type ObjectStore,
} from "../scripts/import-platform-convex.ts";
import {
  convexIdentitySnapshot,
  keycloakIdentitySnapshot,
  reconcilePlatformIdentities,
} from "../scripts/identity/platform-links.ts";

export async function exercisePlatformConvexImport(api: pg.Pool, db: pg.Pool) {
  const tenant = communityId;
  const deployment = `fixture-${randomUUID()}`;
  const issuer = "https://identity.example.test/realms/founder-village";
  const subject = randomUUID();
  const actor = `${issuer}|${subject}`;
  const root = await mkdtemp(join(tmpdir(), "fv-convex-fixture-"));
  const id = (tag: string) => `${deployment}-${tag}`;
  const ts = 1_728_000_000_000;
  const doc = <T extends Record<string, unknown>>(tag: string, value: T) => ({
    _id: id(tag),
    _creationTime: ts,
    ...value,
  });
  const blob = Buffer.from("synthetic exported attachment");
  const users = [
    doc("user", {
      name: "Fixture User",
      email: "convex-fixture@example.test",
      emailVerificationTime: ts,
      image: "https://example.test/old.png",
      profileImageStorageId: id("blob"),
    }),
    doc("phone-only", { name: "Phone only" }),
  ] as const;
  const member = doc("member", {
    klausUserId: id("user"),
    email: "convex-fixture@example.test",
    privyWalletAddress: "fixture-wallet",
    memberSince: "2024-10-04",
    kycStatus: "verified",
    tokenBalanceUnits: "18446744073709551615",
  });
  const memory = new Map<string, Buffer>();
  let uploads = 0;
  const store: ObjectStore = {
    async exists(key) {
      return memory.has(key);
    },
    async put(key, _file, body) {
      uploads++;
      memory.set(key, body);
    },
  };
  const noObjectAccess = (): ObjectStore => {
    throw new Error("unexpected object store access");
  };
  const apply = (mode: "apply" | "reconcile", path: string) =>
    importConvex(db, mode, deployment, path, () => store);

  async function fixture(
    label: string,
    personName: string,
    seq = 500001,
    options: {
      omitMember?: boolean;
      omitSecondaryUser?: boolean;
      userImage?: string;
    } = {},
  ) {
    const content = join(root, label);
    await mkdir(content);
    const tables = {
      _tables: [{ name: "users", id: 10001 }],
      users: [
        { ...users[0], image: options.userImage ?? users[0].image },
        ...(options.omitSecondaryUser ? [] : [users[1]]),
      ],
      _storage: [
        doc("blob", {
          size: blob.length,
          sha256: createHash("sha256").update(blob).digest("base64"),
          contentType: null,
        }),
      ],
      authSessions: [doc("excluded", {})],
      founderVillageMembers: options.omitMember ? [] : [member],
      companies: [
        doc("company", {
          slug: deployment,
          name: "Fixture Company",
          ownerUserId: id("user"),
          status: "active",
          createdAt: ts,
          updatedAt: ts,
        }),
      ],
      memberships: [
        doc("membership", {
          companyId: id("company"),
          userId: id("user"),
          role: "owner",
          status: "active",
          createdAt: ts,
          updatedAt: ts,
        }),
      ],
      presencePeople: [
        doc("person", {
          name: personName,
          kind: "member",
          active: true,
          klausUserId: id("user"),
          selfieStorageId: id("blob"),
          createdAt: ts,
          updatedAt: ts,
        }),
      ],
      presenceEvents: [
        doc("event", {
          seq,
          personId: id("person"),
          area: "fixture",
          type: "entry",
          at: ts,
          createdAt: ts,
          meta: { value: 1 },
        }),
      ],
      presencePersonPhotos: [
        doc("photo", {
          personId: id("person"),
          storageId: id("blob"),
          mime: "image/png",
          updatedAt: ts,
        }),
      ],
      kioskSessions: [
        doc("session", {
          id: createHash("sha256").update(deployment).digest("base64url"),
          status: "expired",
          created_at: new Date(ts).toISOString(),
          expires_at: new Date(ts + 1).toISOString(),
          completed_at: null,
          platform_claim: null,
        }),
      ],
      presenceAtlasRelationships: [
        doc("atlas", {
          personId: id("person"),
          updatedBy: id("user"),
          status: "met",
          notes: "",
          discovery: "",
          answers: [],
          nextSteps: "",
          createdAt: ts,
          updatedAt: ts,
        }),
      ],
      bancoPeople: [
        doc("banco-person", {
          slug: deployment,
          name: "Fixture",
          dailyTargetMinutes: 480,
          startDate: "2024-10-04",
          createdAt: ts,
          updatedAt: ts,
        }),
      ],
      bancoEntries: [
        doc("banco-entry", {
          personSlug: deployment,
          entryDate: "2024-10-04",
          obs: "",
          payMinutes: 0,
          createdAt: ts,
          updatedAt: ts,
        }),
      ],
    };
    for (const [table, rows] of Object.entries(tables)) {
      await mkdir(join(content, table));
      await writeFile(
        join(content, table, "documents.jsonl"),
        rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
      );
    }
    await writeFile(join(content, "_storage", id("blob")), blob);
    const archive = join(root, `${label}.zip`);
    execFileSync("zip", ["-qr", archive, "."], { cwd: content });
    await chmod(archive, 0o600);
    return archive;
  }

  const importCount = async () =>
    (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM app.platform_import_batches WHERE tenant_id = $1 AND source_deployment = $2",
        [tenant, deployment],
      )
    ).rows[0]!.n;
  try {
    const cols = await db.query<{
      table_name: string;
      column_name: string;
      column_default: string | null;
      is_nullable: string;
    }>(
      "SELECT table_name, column_name, column_default, is_nullable FROM information_schema.columns WHERE table_schema = 'app'",
    );
    for (const [source, table, fields] of mappings) {
      const columns = cols.rows.filter((row) => row.table_name === table);
      const projected = Object.keys(
        project(
          fields,
          doc("shape", {}),
          () => null,
          () => null,
        ),
      );
      assert.ok(
        projected.every((key) =>
          columns.some((row) => row.column_name === key),
        ),
        source,
      );
      for (const field of columns.filter(
        (row) => row.is_nullable === "NO" && !row.column_default,
      ))
        assert.ok(
          ["tenant_id", "id", ...projected].includes(field.column_name),
          `${source}: ${field.column_name}`,
        );
    }
    const first = await fixture("first", "Fixture Person");
    await assert.rejects(
      () => importConvex(api, "dry-run", deployment, first, noObjectAccess),
      /dedicated founder-village-app migrator/,
    );
    const dry = await importConvex(
      db,
      "dry-run",
      deployment,
      first,
      noObjectAccess,
    );
    assert.equal(dry.matches, true);
    assert.equal(await importCount(), 0);
    assert.equal((await apply("reconcile", first)).matches, false);
    const initial = await apply("apply", first);
    assert.equal(initial.matches, true);
    assert.equal((await apply("apply", first)).matches, true);
    assert.equal(await importCount(), 1);
    assert.equal(uploads, 1);
    assert.deepEqual([...memory.values()], [blob]);
    assert.equal(initial.tables.authSessions!.excluded, 1);
    assert.deepEqual(initial.tables.users!.targets.platform_import_identities, {
      expected: 2,
      found: 2,
    });
    assert.deepEqual(initial.tables.presenceEvents!.targets.presence_events, {
      expected: 1,
      found: 1,
    });
    assert.deepEqual(initial.tables._storage!.targets.OBJECT_BUCKET, {
      expected: 1,
      found: 1,
    });

    const changed = await fixture("changed", "Updated Fixture Person");
    const report = await apply("apply", changed);
    assert.equal(report.matches, true);
    assert.equal(await importCount(), 2);
    assert.equal(uploads, 1);
    const { rows } = await db.query(
      `SELECT p.name, d.token_balance_units, p.selfie_object_key, d.profile_image_object_key, i.actor
       FROM app.presence_people p JOIN app.presence_events e
         ON (e.tenant_id, e.person_id) = (p.tenant_id, p.id)
       JOIN app.member_platform_details d ON (d.tenant_id, d.member_id) = (p.tenant_id, p.member_id)
       JOIN app.platform_import_ids m ON (m.tenant_id, m.target_id) = (d.tenant_id, d.member_id)
       JOIN app.platform_import_identities i ON (i.tenant_id, i.source_user_id) = (m.tenant_id, $3)
       WHERE m.source_table = 'founderVillageMembers' AND m.source_id = $2 AND m.tenant_id = $1`,
      [tenant, id("member"), id("user")],
    );
    assert.deepEqual(rows, [
      {
        name: "Updated Fixture Person",
        token_balance_units: member.tokenBalanceUnits,
        selfie_object_key: [...memory.keys()][0],
        profile_image_object_key: [...memory.keys()][0],
        actor: null,
      },
    ]);

    const invalid = await fixture("invalid", "Uncommitted name", 0);
    await assert.rejects(
      () => apply("apply", invalid),
      /presenceEvents.*23514/,
    );
    assert.equal(await importCount(), 2);
    await db.query(
      "INSERT INTO app.memberships (tenant_id, actor) VALUES ($1, $2)",
      [tenant, actor],
    );
    const links = await reconcilePlatformIdentities(
      db,
      "apply",
      tenant,
      convexIdentitySnapshot.parse({
        exportDigest: report.exportDigest,
        users,
        members: [member],
      }),
      keycloakIdentitySnapshot.parse({
        realm: "founder-village",
        users: [
          {
            id: subject,
            email: users[0]!.email,
            emailVerified: true,
            enabled: true,
          },
        ],
      }),
      issuer,
    );
    assert.equal(links.totals.newlyLinked, 1);
    assert.equal((await apply("apply", changed)).matches, true);
    assert.deepEqual(
      (
        await db.query(
          "SELECT actor, listed FROM app.member_profiles WHERE tenant_id = $1 AND actor = $2",
          [tenant, actor],
        )
      ).rows,
      [{ actor, listed: false }],
    );
    assert.equal((await apply("reconcile", changed)).matches, true);
    memory.clear();
    const missing = await apply("reconcile", changed);
    assert.equal(missing.matches, false);
    assert.deepEqual(missing.tables._storage!.targets.OBJECT_BUCKET, {
      expected: 1,
      found: 0,
    });

    const userImage = "https://example.test/new.png";
    const withoutMember = await fixture(
      "without-member",
      "Updated Fixture Person",
      undefined,
      { omitMember: true, userImage },
    );
    const retained = await apply("apply", withoutMember);
    assert.equal(retained.tables.founderVillageMembers!.retained, 1);
    assert.deepEqual(
      (
        await db.query(
          `SELECT d.profile_image_url, d.privy_wallet_address, d.member_since::text, d.kyc_status, d.token_balance_units
         FROM app.member_platform_details d JOIN app.platform_import_ids i
           ON (i.tenant_id, i.target_id) = (d.tenant_id, d.member_id)
         WHERE i.tenant_id = $1 AND i.source_table = 'founderVillageMembers' AND i.source_id = $2`,
          [tenant, id("member")],
        )
      ).rows,
      [
        {
          profile_image_url: userImage,
          privy_wallet_address: member.privyWalletAddress,
          member_since: member.memberSince,
          kyc_status: member.kycStatus,
          token_balance_units: member.tokenBalanceUnits,
        },
      ],
    );
    const withoutUser = await fixture(
      "without-user",
      "Updated Fixture Person",
      undefined,
      { omitMember: true, omitSecondaryUser: true },
    );
    const final = await apply("apply", withoutUser);
    assert.equal(final.tables.users!.retained, 1);
    const finalSource = convexIdentitySnapshot.parse({
      exportDigest: final.exportDigest,
      users: [users[0]],
      members: [],
    });
    const realm = keycloakIdentitySnapshot.parse({
      realm: "founder-village",
      users: [],
    });
    for (const mode of ["plan", "apply"] as const) {
      const links = await reconcilePlatformIdentities(
        db,
        mode,
        tenant,
        finalSource,
        realm,
        issuer,
      );
      assert.deepEqual(links.totals, {
        linked: 1,
        pending: 0,
        conflict: 0,
        skipped: 0,
        newlyLinked: 0,
      });
    }
    assert.deepEqual(
      (
        await db.query(
          "SELECT state FROM app.platform_import_identities WHERE tenant_id = $1 AND source_user_id = $2",
          [tenant, id("phone-only")],
        )
      ).rows,
      [{ state: "pending" }],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await transaction(db, async (client) => {
      const { rows } = await client.query<{
        source_table: string;
        target_id: string;
      }>(
        `SELECT i.source_table, i.target_id FROM app.platform_import_ids i
         JOIN app.platform_import_batches b ON i.batch_id = b.id
         WHERE i.tenant_id = $1 AND b.source_deployment = $2`,
        [tenant, deployment],
      );
      const ids = (table: string) =>
        rows
          .filter((row) => row.source_table === table)
          .map((row) => row.target_id);
      for (const [source, table] of [...mappings].reverse()) {
        if (source === "companies")
          await client.query(
            "DELETE FROM app.company_platform_details WHERE tenant_id = $1 AND company_id = ANY($2)",
            [tenant, ids(source)],
          );
        if (ids(source).length)
          await client.query(
            `DELETE FROM app.${table} WHERE tenant_id = $1 AND id = ANY($2)`,
            [tenant, ids(source)],
          );
      }
      const members = ids("users");
      await client.query(
        "DELETE FROM app.member_platform_details WHERE tenant_id = $1 AND member_id = ANY($2)",
        [tenant, members],
      );
      await client.query(
        "DELETE FROM app.member_profiles WHERE tenant_id = $1 AND id = ANY($2)",
        [tenant, members],
      );
      await client.query(
        "DELETE FROM app.members WHERE tenant_id = $1 AND id = ANY($2)",
        [tenant, members],
      );
      for (const table of ["platform_import_identities", "platform_import_ids"])
        await client.query(
          `DELETE FROM app.${table} WHERE tenant_id = $1 AND batch_id IN (SELECT id FROM app.platform_import_batches WHERE tenant_id = $1 AND source_deployment = $2)`,
          [tenant, deployment],
        );
      await client.query(
        "DELETE FROM app.platform_import_batches WHERE tenant_id = $1 AND source_deployment = $2",
        [tenant, deployment],
      );
      await client.query(
        "DELETE FROM app.memberships WHERE tenant_id = $1 AND actor = $2",
        [tenant, actor],
      );
    });
  }
}
