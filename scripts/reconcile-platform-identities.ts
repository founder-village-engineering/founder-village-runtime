import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { pool, secret } from "../packages/database/index.ts";
import {
  convexIdentitySnapshot,
  IdentityReconciliationError,
  keycloakIdentitySnapshot,
  reconcilePlatformIdentities,
} from "./identity/platform-links.ts";

async function outsideCheckout(path: string) {
  const result = spawnSync(
    "git",
    ["-C", await realpath(dirname(path)), "rev-parse", "--git-dir"],
    { stdio: "ignore" },
  );
  if (result.error || result.status !== 128)
    throw new IdentityReconciliationError(
      "Keep snapshots and reports outside any Git checkout.",
    );
}

async function readSnapshot(path: string): Promise<unknown> {
  await outsideCheckout(path);
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0
    )
      throw new IdentityReconciliationError(
        "Snapshots must be owner-only regular files.",
      );
    return JSON.parse(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
}

async function main() {
  const [mode, tenant, convexPath, keycloakPath, reportPath, ...extra] =
    process.argv.slice(2);
  const tenantId = z.uuid().safeParse(tenant);
  if (
    (mode !== "plan" && mode !== "apply") ||
    !tenantId.success ||
    !convexPath ||
    !keycloakPath ||
    !reportPath ||
    extra.length
  )
    throw new IdentityReconciliationError(
      "Usage: node --import tsx scripts/reconcile-platform-identities.ts plan|apply TENANT_UUID CONVEX_JSON KEYCLOAK_JSON NEW_REPORT_JSON",
    );
  const [rawConvex, rawKeycloak] = await Promise.all([
    readSnapshot(convexPath),
    readSnapshot(keycloakPath),
  ]);
  const source = convexIdentitySnapshot.safeParse(rawConvex);
  const realm = keycloakIdentitySnapshot.safeParse(rawKeycloak);
  if (!source.success || !realm.success)
    throw new IdentityReconciliationError(
      "One or more snapshots have invalid identity fields.",
    );

  await outsideCheckout(reportPath);
  const issuer = secret("OIDC_ISSUER");
  const db = pool("MIGRATION_FOUNDER_VILLAGE_APP_DATABASE_URL");
  try {
    const reportFile = await open(reportPath, "wx", 0o600);
    try {
      const report = await reconcilePlatformIdentities(
        db,
        mode,
        tenantId.data,
        source.data,
        realm.data,
        issuer,
      );
      try {
        await reportFile.writeFile(JSON.stringify(report, null, 2) + "\n");
      } catch {
        throw new IdentityReconciliationError(
          "Reconciliation finished but the report could not be written. Run plan again with a new report path.",
        );
      }
      console.log(JSON.stringify({ mode, totals: report.totals }));
    } finally {
      await reportFile.close();
    }
  } finally {
    await db.end();
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof IdentityReconciliationError
      ? error.message
      : "Identity reconciliation failed. Check input files, report path, connection and migration state.",
  );
  process.exitCode = 1;
});
