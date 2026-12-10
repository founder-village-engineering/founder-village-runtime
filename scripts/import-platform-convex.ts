import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type pg from "pg";
import { pool, secret, transaction } from "../packages/database/index.ts";
import { communityId } from "../packages/frontend-contracts/founder-village-app/members.ts";
import { type File, readConvexArchive } from "./convex-import-archive.ts";
import {
  type Doc,
  type Ref,
  type Row,
  excluded,
  ImportError,
  mappings,
  ms,
  project,
} from "./convex-import-mapping.ts";

const tenant = communityId;
type Mode = "dry-run" | "apply" | "reconcile";
type Snapshot = Parameters<Parameters<typeof readConvexArchive>[1]>[0];
export type ObjectStore = {
  put: (key: string, file: File, body: Buffer) => Promise<void>;
  exists: (key: string, file: File) => Promise<boolean>;
};
type Projection = {
  source: string;
  table: string;
  rows: Row[];
  key: string;
};

const docKey = (table: string, id: string) => `${table}/${id}`;
function stableId(key: string) {
  const hash = createHash("sha256")
    .update(`fv/convex-import/${tenant}/${key}`)
    .digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function idValue(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value))
    throw new ImportError("Invalid document reference.");
  return value;
}

function prepare(snapshot: Snapshot, ledger: Map<string, string>) {
  const { docs, files } = snapshot;
  const ids = new Map<string, string>();
  const sourceMembersByUser = new Map<string, Doc>();
  const imported = [...docs].filter(([table]) => !excluded.includes(table));
  for (const [table, documents] of imported) {
    if (table === "founderVillageMembers") continue;
    for (const doc of documents) {
      const key = docKey(table, doc._id);
      ids.set(key, ledger.get(key) ?? stableId(key));
    }
  }
  const ref: Ref = (table, value) => {
    if (value == null) return null;
    const id = ids.get(docKey(table, idValue(value)));
    if (!id) throw new ImportError(`Unresolved reference to ${table}.`);
    return id;
  };
  for (const member of docs.get("founderVillageMembers")!) {
    const sourceUser = idValue(member.klausUserId);
    if (sourceMembersByUser.has(sourceUser))
      throw new ImportError(
        "Multiple Platform member documents reference the same user.",
      );
    sourceMembersByUser.set(sourceUser, member);
    const key = docKey("founderVillageMembers", member._id);
    const id = ref("users", sourceUser)!;
    if (ledger.has(key) && ledger.get(key) !== id)
      throw new ImportError(
        "A Platform member and user cannot be remapped to a new member ID.",
      );
    ids.set(key, id);
  }
  const objects = new Map(
    files.map((file) => [
      file._id,
      `${tenant}/convex-import/${ref("_storage", file._id)}/${Buffer.from(file.sha256, "base64").toString("hex")}`,
    ]),
  );
  const objectKey = (value: unknown) => {
    if (value == null) return null;
    const key = objects.get(idValue(value));
    if (!key)
      throw new ImportError(
        "Unresolved _storage reference. Export with --include-file-storage.",
      );
    return key;
  };
  const users = docs.get("users")!;
  const knownPlatformMembers = new Set(
    [...ledger]
      .filter(([key]) => key.startsWith("founderVillageMembers/"))
      .map(([, id]) => id),
  );
  const targets: Projection[] = [];
  const add = (source: string, table: string, rows: Row[], key = "id") => {
    targets.push({
      source,
      table,
      rows: rows.map((row) => ({ tenant_id: tenant, ...row })),
      key,
    });
  };
  const userMember = (user: Doc) => {
    const member = sourceMembersByUser.get(user._id);
    const name =
      member?.displayName ?? user.name ?? user.email ?? "Convex member";
    if (typeof name !== "string") throw new ImportError("Invalid member name.");
    return {
      member,
      name: name.trim() || "Convex member",
      id: ref("users", user._id)!,
    };
  };
  add(
    "users",
    "members",
    users.map((user) => {
      const { member, name, id } = userMember(user);
      return {
        id,
        full_name: Array.from(name).slice(0, 160).join(""),
        email: member?.email || user.email || null,
        phone: user.phone ?? null,
        status:
          user.status === "disabled" || user.deletedAt != null
            ? "inactive"
            : "active",
        created_at: ms(
          member?.createdAt ?? user.createdAt ?? user._creationTime,
        ),
        updated_at: ms(
          member?.updatedAt ?? user.updatedAt ?? user._creationTime,
        ),
      };
    }),
  );
  add(
    "users",
    "member_profiles",
    users.map((user) => {
      const { id, name } = userMember(user);
      const displayName = Array.from(name).slice(0, 60).join("").trimEnd();
      return {
        id,
        display_name:
          Array.from(displayName).length < 2 ? "Convex member" : displayName,
        listed: false,
      };
    }),
  );
  add(
    "users",
    "member_platform_details",
    users.map((user) => {
      const { member, id } = userMember(user);
      const retained = !member && knownPlatformMembers.has(id);
      const memberDetails = retained
        ? {}
        : {
            privy_wallet_address: member?.privyWalletAddress ?? null,
            member_since: member?.memberSince ?? null,
            kyc_status: member?.kycStatus ?? null,
            token_balance_units: member?.tokenBalanceUnits ?? "0",
          };
      return {
        member_id: id,
        profile_image_object_key: objectKey(user.profileImageStorageId),
        profile_image_url: member?.profileImageUrl ?? user.image ?? null,
        stripe_customer_id: user.stripeCustomerId ?? null,
        ...memberDetails,
      };
    }),
    "member_id",
  );
  add(
    "users",
    "platform_import_identities",
    users.map((user) => ({
      source_user_id: user._id,
    })),
    "source_user_id",
  );
  // Historical introduction audits can refer to a deleted introduction.
  const auditRef: Ref = (table, value) =>
    table === "presenceAtlasIntros" && value != null
      ? (ids.get(docKey(table, idValue(value))) ??
        ledger.get(docKey(table, idValue(value))) ??
        stableId(docKey(table, idValue(value))))
      : ref(table, value);
  for (const [source, table, fields] of mappings) {
    const documents = docs.get(source)!;
    add(
      source,
      table,
      documents.map((doc) => {
        try {
          const row = project(fields, doc, auditRef, objectKey);
          if (source === "companies") row.active = doc.status === "active";
          if (source === "presencePeople") {
            row.selfie_object_key ??= doc.selfieKey ?? null;
            row.door_revision ??= 0;
          }
          return { id: ref(source, doc._id), ...row };
        } catch (error) {
          if (error instanceof ImportError)
            throw new ImportError(`${source}: ${error.message}`);
          throw error;
        }
      }),
    );
    if (source === "companies")
      add(
        source,
        "company_platform_details",
        documents.map((doc) => ({
          company_id: ref(source, doc._id),
          stripe_customer_id: doc.stripeCustomerId ?? null,
        })),
        "company_id",
      );
  }
  // This projection is an alias of the user member, not a second insert.
  add(
    "founderVillageMembers",
    "members",
    docs.get("founderVillageMembers")!.map((doc) => ({
      id: ref("founderVillageMembers", doc._id),
    })),
  );
  return { ids, objects, targets };
}

async function upsert(
  client: pg.PoolClient,
  table: string,
  row: Row,
  key: string,
) {
  const columns = Object.keys(row);
  const conflict = key === "id" ? key : `tenant_id, ${key}`;
  const assignments = columns.filter(
    (col) => col !== key && col !== "tenant_id",
  );
  const update = assignments.length
    ? `UPDATE SET ${assignments.map((col) => `${col} = EXCLUDED.${col}`).join(", ")}
       WHERE target.tenant_id = EXCLUDED.tenant_id`
    : "NOTHING";
  const result = await client.query(
    `INSERT INTO app.${table} AS target (${columns.join(", ")})
     VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})
     ON CONFLICT (${conflict}) DO ${update}`,
    Object.values(row),
  );
  if (assignments.length && result.rowCount !== 1)
    throw new ImportError("Import would overwrite a row from another tenant.");
}

type Count = {
  source: number;
  mapped: number;
  retained: number;
  excluded: number;
  targets: Record<string, { expected: number; found: number }>;
};
type Report = {
  mode: Mode;
  exportDigest: string;
  batchFound: boolean;
  matches: boolean;
  tables: Record<string, Count>;
};

class DryRun extends Error {
  constructor(readonly report: Report) {
    super();
  }
}

export async function importConvex(
  db: pg.Pool,
  mode: Mode,
  deployment: string,
  path: string,
  getStore: () => ObjectStore,
): Promise<Report> {
  if (!/^[a-z0-9-]{1,64}$/.test(deployment))
    throw new ImportError("Invalid source deployment slug.");
  return readConvexArchive(path, async (snapshot) => {
    const write = mode !== "reconcile";
    try {
      return await transaction(db, async (client) => {
        await client.query(
          write
            ? "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE"
            : "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
        );
        if (write) await client.query("SELECT pg_advisory_xact_lock(51827006)");
        const connection = await client.query<{ allowed: boolean }>(
          `SELECT current_user = 'fv_founder_village_app_migrator'
             AND current_database() = 'founder-village-app' AS allowed`,
        );
        if (!connection.rows[0]?.allowed)
          throw new ImportError(
            "Use the dedicated founder-village-app migrator connection.",
          );
        const batches = await client.query<{
          id: string;
          source_deployment: string;
          export_digest: string;
        }>(
          "SELECT id, source_deployment, export_digest FROM app.platform_import_batches WHERE tenant_id = $1",
          [tenant],
        );
        if (batches.rows.some((row) => row.source_deployment !== deployment))
          throw new ImportError(
            "This tenant already has an import from a different Convex deployment.",
          );
        const existing = batches.rows.find(
          (row) => row.export_digest === snapshot.digest,
        );
        const batchId = existing?.id ?? randomUUID();
        const oldMaps = await client.query<{
          source_table: string;
          source_id: string;
          target_id: string;
          batch_id: string;
        }>(
          "SELECT source_table, source_id, target_id, batch_id FROM app.platform_import_ids WHERE tenant_id = $1",
          [tenant],
        );
        const old = new Map(
          oldMaps.rows.map((row) => [
            docKey(row.source_table, row.source_id),
            row,
          ]),
        );
        const { ids, objects, targets } = prepare(
          snapshot,
          new Map([...old].map(([key, row]) => [key, row.target_id])),
        );
        const tableCounts = Object.fromEntries(
          [...snapshot.docs].map(([table, docs]) => [table, docs.length]),
        );
        if (write) {
          if (!existing)
            await client.query(
              `INSERT INTO app.platform_import_batches (id, tenant_id, source_deployment, export_digest, table_counts)
             VALUES ($1, $2, $3, $4, $5)`,
              [batchId, tenant, deployment, snapshot.digest, tableCounts],
            );
          for (const [sourceKey, id] of ids) {
            const [table, sourceId] = sourceKey.split("/");
            await client.query(
              `INSERT INTO app.platform_import_ids (tenant_id, source_table, source_id, target_id, batch_id)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (tenant_id, source_table, source_id) DO UPDATE SET batch_id = EXCLUDED.batch_id`,
              [tenant, table, sourceId, id, batchId],
            );
          }
          for (const target of targets) {
            if (target.source === "founderVillageMembers") continue;
            for (const row of target.rows) {
              try {
                if (target.table === "platform_import_identities") {
                  await client.query(
                    `INSERT INTO app.platform_import_identities (tenant_id, source_user_id, state, batch_id)
                     VALUES ($1, $2, 'pending', $3)
                     ON CONFLICT (tenant_id, source_user_id) DO UPDATE SET batch_id = EXCLUDED.batch_id`,
                    [tenant, row.source_user_id, batchId],
                  );
                } else {
                  await upsert(client, target.table, row, target.key);
                }
              } catch (error) {
                const code = (error as { code?: string }).code;
                throw new ImportError(
                  `${target.source} → ${target.table}: write rejected${code && /^[A-Z0-9]{5}$/.test(code) ? ` (SQLSTATE ${code})` : ""}.`,
                );
              }
            }
          }
        }
        const tables: Record<string, Count> = Object.fromEntries(
          [...snapshot.docs].map(([table, docs]) => [
            table,
            {
              source: docs.length,
              mapped: 0,
              retained: 0,
              excluded: excluded.includes(table) ? docs.length : 0,
              targets: {},
            },
          ]),
        );
        for (const [key, row] of old) {
          const count = tables[row.source_table];
          if (count && !ids.has(key)) count.retained++;
          if (!write && count && ids.has(key) && row.batch_id === batchId)
            count.mapped++;
        }
        if (write)
          for (const key of ids.keys()) tables[key.split("/")[0]!]!.mapped++;
        for (const { source, table, rows, key } of targets) {
          const found = rows.length
            ? (
                await client.query<{ n: number }>(
                  `SELECT count(*)::int AS n FROM app.${table} WHERE tenant_id = $1 AND ${key} = ANY($2)`,
                  [tenant, rows.map((row) => row[key])],
                )
              ).rows[0]!.n
            : 0;
          tables[source]!.targets[table] = { expected: rows.length, found };
        }
        const store =
          snapshot.files.length && mode !== "dry-run" ? getStore() : undefined;
        let found = 0;
        for (const file of snapshot.files) {
          const body = await snapshot.readObject(file);
          const key = objects.get(file._id)!;
          if (mode === "dry-run") found++;
          else if (await store!.exists(key, file)) found++;
          else if (mode === "apply") {
            await store!.put(key, file, body);
            if (!(await store!.exists(key, file)))
              throw new ImportError("Uploaded object verification failed.");
            found++;
          }
        }
        tables._storage!.targets.OBJECT_BUCKET = {
          expected: snapshot.files.length,
          found,
        };
        await snapshot.verifyUnchanged();
        const batchFound = write || !!existing;
        const report = {
          mode,
          exportDigest: snapshot.digest,
          batchFound,
          tables,
          matches:
            batchFound &&
            Object.values(tables).every(
              (row) =>
                row.source === row.mapped + row.excluded &&
                row.retained === 0 &&
                Object.values(row.targets).every(
                  (target) => target.expected === target.found,
                ),
            ),
        };
        if (mode === "dry-run") throw new DryRun(report);
        return report;
      });
    } catch (error) {
      if (error instanceof DryRun) return error.report;
      throw error;
    }
  });
}

function s3(): ObjectStore {
  const bucket = secret("OBJECT_BUCKET");
  const client = new S3Client({
    region: secret("OBJECT_REGION"),
    endpoint: secret("OBJECT_ENDPOINT"),
    forcePathStyle: true,
    credentials: {
      accessKeyId: secret("OBJECT_ACCESS_KEY"),
      secretAccessKey: secret("OBJECT_SECRET_KEY"),
    },
  });
  return {
    async exists(key, file) {
      try {
        const head = await client.send(
          new HeadObjectCommand({ Bucket: bucket, Key: key }),
        );
        return (
          head.ContentLength === file.size &&
          head.Metadata?.sha256 ===
            Buffer.from(file.sha256, "base64").toString("hex")
        );
      } catch (error) {
        if (
          (error as { $metadata?: { httpStatusCode?: number } }).$metadata
            ?.httpStatusCode === 404
        )
          return false;
        throw new ImportError(
          "The object store refused a verification request.",
        );
      }
    },
    async put(key, file, body) {
      try {
        await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: body,
            ContentType: file.contentType ?? "application/octet-stream",
            ContentLength: file.size,
            Metadata: {
              sha256: Buffer.from(file.sha256, "base64").toString("hex"),
            },
          }),
        );
      } catch {
        throw new ImportError("The object store refused an upload.");
      }
    },
  };
}

async function main() {
  const [mode, deployment, path, ...extra] = process.argv.slice(2);
  if (
    (mode !== "dry-run" && mode !== "apply" && mode !== "reconcile") ||
    !deployment ||
    !path ||
    extra.length
  )
    throw new ImportError(
      "Usage: node --import tsx scripts/import-platform-convex.ts dry-run|apply|reconcile SOURCE_DEPLOYMENT /private/export.zip",
    );
  const db = pool("MIGRATION_FOUNDER_VILLAGE_APP_DATABASE_URL");
  try {
    const result = await importConvex(db, mode, deployment, path, s3);
    console.log(JSON.stringify(result, null, 2));
    if (!result.matches) process.exitCode = 1;
  } finally {
    await db.end();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(
      error instanceof ImportError
        ? error.message
        : "Convex import failed. Reconcile the snapshot before retrying.",
    );
    process.exitCode = 1;
  });
}
