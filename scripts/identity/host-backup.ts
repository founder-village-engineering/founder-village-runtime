import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { hashFile } from "../local-release.ts";
import {
  privateDirectory,
  privateText,
  publish,
  run,
  baseEnv,
} from "../production/workstation.ts";
import { identitySsh, type identityHost } from "./ssh.ts";

type Host = Awaited<ReturnType<typeof identityHost>>;
const pgImage = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const backupId = z.string().regex(/^[0-9]{13}-[0-9a-f-]{36}\.age$/);
const realmSql = `SELECT count(*)=2 FROM client c JOIN realm r ON r.id=c.realm_id WHERE r.name='founder-village' AND c.client_id IN ('fv-admin','fv-member') AND c.enabled;
SELECT EXISTS (SELECT 1 FROM component c JOIN realm r ON r.id=c.realm_id JOIN component_config s ON s.component_id=c.id WHERE r.name='founder-village' AND c.provider_type='org.keycloak.keys.KeyProvider' AND s.name='privateKey' AND length(s.value)>32);`;

async function restoreCheck(
  file: string,
  image: string,
  tag: string,
  arch: string,
  identity: string,
) {
  const name = "fv-identity-restore-" + randomUUID();
  const docker = (args: string[], input?: string) =>
    run("docker", args, {}, input, 900000);
  const actual = await docker([
    "image",
    "inspect",
    "--platform",
    "linux/" + arch,
    "--format",
    "{{.Id}}",
    tag,
  ]);
  if (actual !== image)
    throw new Error(
      "Local restore image differs from signed deployment image.",
    );
  await docker([
    "run",
    "--pull",
    "never",
    "--platform",
    "linux/" + arch,
    "--rm",
    "--detach",
    "--network",
    "none",
    "--name",
    name,
    "--tmpfs",
    "/var/lib/postgresql/data:rw,size=512m",
    "-e",
    "POSTGRES_HOST_AUTH_METHOD=trust",
    tag,
  ]);
  try {
    let ready = false;
    for (let i = 0; i < 90; i++) {
      try {
        await docker([
          "exec",
          name,
          "pg_isready",
          "-h",
          "127.0.0.1",
          "-U",
          "postgres",
        ]);
        ready = true;
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    if (!ready) throw new Error("Isolated restore database was not ready.");
    const decrypt = spawn("age", ["-d", "-i", identity, file], {
      env: baseEnv(),
      stdio: ["ignore", "pipe", "ignore"],
    });
    const restore = spawn(
      "docker",
      [
        "exec",
        "-i",
        name,
        "pg_restore",
        "-U",
        "postgres",
        "-d",
        "postgres",
        "--exit-on-error",
        "--no-owner",
        "--no-acl",
      ],
      { env: baseEnv(), stdio: ["pipe", "ignore", "ignore"] },
    );
    const ended = (p: typeof decrypt | typeof restore) =>
      new Promise<void>((resolve, reject) => {
        p.once("error", reject);
        p.once("close", (code) =>
          code === 0
            ? resolve()
            : reject(new Error("Encrypted database restore failed.")),
        );
      });
    try {
      await Promise.all([
        ended(decrypt),
        ended(restore),
        pipeline(decrypt.stdout, restore.stdin),
      ]);
    } finally {
      decrypt.kill();
      restore.kill();
    }
    const checks = await docker(
      [
        "exec",
        "-i",
        name,
        "psql",
        "-X",
        "-qAt",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "postgres",
        "-d",
        "postgres",
      ],
      realmSql,
    );
    if (checks !== "t\nt")
      throw new Error(
        "Restored realm, clients or signing keys failed verification.",
      );
  } finally {
    await docker(["rm", "--force", name]);
  }
}
export async function backupIdentity(
  dir: string,
  home: string,
  host: Host,
  verifyOnly = false,
) {
  const backups = join(dir, "backups");
  await privateDirectory(backups);
  const active = z
    .object({
      image: pgImage,
      tag: z.string().regex(/^fv-identity-postgres:[0-9a-f]{24}$/),
      architecture: z.literal(host.architecture),
    })
    .parse(JSON.parse(await privateText(join(dir, "database-image.json"))));
  const identity =
    process.env.FV_BACKUP_AGE_IDENTITY_FILE ??
    join(home, "identity/recovery.agekey");
  const receipt = join(dir, "verified-backup.json");
  if (verifyOnly) {
    const saved = z
      .object({ id: backupId, sha256: z.string().regex(/^[0-9a-f]{64}$/) })
      .parse(JSON.parse(await privateText(receipt)));
    const file = join(backups, saved.id);
    if ((await hashFile(file)) !== saved.sha256)
      throw new Error("Stored encrypted backup checksum changed.");
    await restoreCheck(
      file,
      active.image,
      active.tag,
      host.architecture,
      identity,
    );
    return;
  }
  const recipient = z
    .string()
    .regex(/^age1[0-9a-z]{58}$/)
    .parse((await privateText(join(home, "identity/recipient"))).trim());
  if ((await run("age-keygen", ["-y", identity])) !== recipient)
    throw new Error("Backup identity differs from enrolled recipient.");
  const id = Date.now() + "-" + randomUUID() + ".age",
    temp = join(backups, "." + id + ".part"),
    file = join(backups, id);
  try {
    const capture =
      "set -euo pipefail\ncd /opt/fv-identity\ndocker compose exec -T postgres pg_dump --no-password -U keycloak -d keycloak --format=custom | age -r " +
      recipient;
    await identitySsh(
      host,
      "sudo -n bash -s",
      capture,
      900000,
      createWriteStream(temp, { flags: "wx", mode: 0o600 }),
    );
    await restoreCheck(
      temp,
      active.image,
      active.tag,
      host.architecture,
      identity,
    );
    await rename(temp, file);
    await publish(
      receipt,
      JSON.stringify({
        id,
        sha256: await hashFile(file),
        verifiedAt: new Date().toISOString(),
      }) + "\n",
      true,
    );
    const cutoff = Date.now() - 30 * 86400000;
    for (const prior of await readdir(backups)) {
      if (
        backupId.safeParse(prior).success &&
        Number(prior.slice(0, 13)) < cutoff
      )
        await rm(join(backups, prior));
    }
  } finally {
    await rm(temp, { force: true });
  }
}
