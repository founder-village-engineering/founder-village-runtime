import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  acquireWorkstationLock,
  BootstrapError,
  digest,
  exists,
  privateDirectory,
  privateText,
  publish,
  run,
  stage,
  workstationDirectory,
} from "../production/workstation.ts";
import { identityHost, identitySsh } from "./ssh.ts";
import { enrollIdentityHost } from "./host-enroll.ts";
import { identityImages } from "./host-images.ts";
import { prepareHandoffImage } from "./handoff-image.ts";
import { backupIdentity } from "./host-backup.ts";
import { buildLoginTheme } from "./host-theme.ts";
import { verifyOperator } from "./operator.ts";
import { hashFile } from "../local-release.ts";
import { realm } from "./realm.ts";
import { identityOrigin } from "./public-request.ts";
import { walletCredentials } from "./wallet-credentials.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
type Host = Awaited<ReturnType<typeof identityHost>>;
async function engine(host: Host) {
  let ready = false;
  try {
    await identitySsh(
      host,
      "sudo -n docker info >/dev/null && sudo -n docker compose version >/dev/null && command -v age >/dev/null",
    );
    ready = true;
  } catch {}
  if (ready) return;
  const install = await readFile(
    join(root, "infra/templates/install-docker.sh"),
    "utf8",
  );
  await identitySsh(
    host,
    "sudo -n bash -s",
    "set -euo pipefail\nexport DEBIAN_FRONTEND=noninteractive\napt-get update -qq\napt-get install -y --no-install-recommends ca-certificates curl gnupg age\n" +
      install +
      "\nsystemctl enable --now docker",
    1200000,
  );
}
async function apply(dir: string, home: string, host: Host) {
  await stage("Identity host ownership attestation failed.", () =>
    enrollIdentityHost(root, home, host),
  );
  await stage("Container engine installation or verification failed.", () =>
    engine(host),
  );
  const previousOrigin = await identitySsh(
    host,
    "sudo -n bash -s",
    [
      "set -euo pipefail",
      "if ! test -d /opt/fv-identity; then exit 0; fi",
      "cd /opt/fv-identity",
      'docker compose config --format json | python3 -I -c \'import json,sys; print(json.load(sys.stdin)["services"]["keycloak"]["environment"]["KC_HOSTNAME"])\'',
    ].join("\n"),
  );
  if (previousOrigin && previousOrigin !== identityOrigin) {
    if (previousOrigin !== "https://id.foundervillage.org")
      throw new BootstrapError(
        "The installed issuer differs from the expected migration source.",
      );
    const empty = await identitySsh(
      host,
      "sudo -n bash -s",
      [
        "set -euo pipefail",
        "cd /opt/fv-identity",
        "docker compose exec -T postgres psql -XAtq -v ON_ERROR_STOP=1 -U keycloak -d keycloak <<'SQL'",
        "SELECT count(*) = 1 AND NOT EXISTS (SELECT 1 FROM user_entity u JOIN realm r ON u.realm_id = r.id WHERE r.name = 'founder-village') FROM realm WHERE name = 'founder-village';",
        "SQL",
      ].join("\n"),
    );
    if (empty !== "t")
      throw new BootstrapError(
        "The issuer change requires account and passkey migration for the existing realm.",
      );
    await stage(
      "Pre-migration identity backup or isolated restore failed.",
      () => backupIdentity(dir, home, host, false),
    );
    console.log(
      "Verified the empty Founder realm and restored its pre-migration identity backup.",
    );
  }
  const images = await stage(
    "Signed offline identity image preparation or loading failed.",
    () => identityImages(root, home, host),
  );
  const keyFile = join(dir, "operator.json");
  if (!(await exists(keyFile)))
    await publish(
      keyFile,
      JSON.stringify({
        adminUsername: "fv-bootstrap",
        adminPassword: randomBytes(36).toString("hex"),
        dbPassword: randomBytes(36).toString("hex"),
      }) + "\n",
    );
  const hex = z.string().regex(/^[0-9a-f]{72}$/);
  const secret = z
    .object({
      adminUsername: z.literal("fv-bootstrap"),
      adminPassword: hex,
      dbPassword: hex,
    })
    .parse(JSON.parse(await privateText(keyFile)));
  const wallet = await walletCredentials(home, true);
  const inputs: Record<string, string> = {
    "handoff.Caddyfile": await readFile(
      join(root, "infra/keycloak/handoff.Caddyfile"),
      "utf8",
    ),
    "compose.yml": await readFile(
      join(root, "infra/keycloak/compose.yml"),
      "utf8",
    ),
    "fv-identity.service": await readFile(
      join(root, "infra/keycloak/fv-identity.service"),
      "utf8",
    ),
    "realm.json": JSON.stringify(realm) + "\n",
    ".env":
      "IDENTITY_KEYCLOAK_IMAGE=" +
      images.kc +
      "\nIDENTITY_POSTGRES_IMAGE=" +
      images.pg +
      "\nIDENTITY_WALLET_IMAGE=" +
      images.wallet +
      "\nIDENTITY_ORIGIN=" +
      identityOrigin +
      "\n",
    "postgres.env":
      "POSTGRES_USER=keycloak\nPOSTGRES_DB=keycloak\nPOSTGRES_PASSWORD=" +
      secret.dbPassword +
      "\n",
    "keycloak.env":
      "KC_DB_PASSWORD=" +
      secret.dbPassword +
      "\nKC_BOOTSTRAP_ADMIN_USERNAME=" +
      secret.adminUsername +
      "\nKC_BOOTSTRAP_ADMIN_PASSWORD=" +
      secret.adminPassword +
      "\n",
    "wallet.env":
      [
        "FV_WALLET_CLIENT_SECRET=" + wallet.clientSecret,
        "FV_WALLET_COOKIE_KEY=" + wallet.cookieKey,
        "FV_WALLET_SIGNING_JWK=" + JSON.stringify(wallet.signingKey),
      ].join("\n") + "\n",
  };
  const tmp = await mkdtemp(join(dir, ".install-"));
  const stageDir = await identitySsh(
    host,
    "sudo -n mktemp -d /opt/.fv-id-config.XXXXXXXX",
  );
  if (!/^\/opt\/\.fv-id-config\.[a-zA-Z0-9]{8}$/.test(stageDir))
    throw new Error("Invalid staging path");
  try {
    const handoff = await stage(
      "Preparing the pinned sign-in handoff image failed.",
      () => prepareHandoffImage(root, tmp, host),
    );
    const themeDir = join(tmp, "theme");
    const theme = await buildLoginTheme(root, themeDir);
    const archive = join(tmp, "theme.tar");
    await run("tar", ["-cf", archive, "-C", themeDir, "--", ...theme.paths], {
      COPYFILE_DISABLE: "1",
    });
    inputs["theme.sha256"] = theme.manifest;
    inputs[".env"] += "IDENTITY_THEME_VERSION=" + theme.version + "\n";
    inputs[".env"] += "IDENTITY_HANDOFF_IMAGE=" + handoff.tag + "\n";
    inputs[".env"] +=
      "IDENTITY_HANDOFF_CONFIG=" + digest(inputs["handoff.Caddyfile"]!) + "\n";
    const sums =
      Object.entries(inputs)
        .map(([name, value]) => digest(value) + "  " + name)
        .concat((await hashFile(archive)) + "  theme.tar")
        .concat(
          handoff.archive
            ? [(await hashFile(handoff.archive)) + "  handoff-image.tar"]
            : [],
        )
        .join("\n") + "\n";
    await publish(join(tmp, "identity.sha256"), sums);
    await run("ssh-keygen", [
      "-Y",
      "sign",
      "-f",
      join(home, "identity/release"),
      "-n",
      "fv-release-v3",
      join(tmp, "identity.sha256"),
    ]);
    await Promise.all(
      Object.entries({
        ...inputs,
        "identity.sha256": sums,
        "identity.sha256.sig": await readFile(
          join(tmp, "identity.sha256.sig"),
          "utf8",
        ),
      }).map(([name, value]) =>
        identitySsh(
          host,
          "sudo -n tee " + stageDir + "/" + name + " >/dev/null",
          value,
        ),
      ),
    );
    await identitySsh(
      host,
      "sudo -n tee " + stageDir + "/theme.tar >/dev/null",
      createReadStream(archive),
    );
    if (handoff.archive)
      await identitySsh(
        host,
        "sudo -n tee " + stageDir + "/handoff-image.tar >/dev/null",
        createReadStream(handoff.archive),
        900_000,
      );
    const install = [
      "set -euo pipefail",
      "umask 077",
      "cd " + stageDir,
      "ssh-keygen -Y verify -f /etc/fv/release.allowed_signers -I founder-village-release -n fv-release-v3 -s identity.sha256.sig <identity.sha256 >/dev/null",
      "sha256sum --check --status identity.sha256",
      "root=/opt/fv-identity",
      'test ! -L "$root"',
      "test ! -L /opt/.fv-identity.install.lock",
      "exec 9>/opt/.fv-identity.install.lock",
      "flock -x 9",
      'if test -d "$root"; then test "$(cat "$root/owner")" = ' +
        host.project +
        '; test "$(stat -c %u:%a "$root")" = 0:700; else',
      "  test ! -e /etc/systemd/system/fv-identity.service",
      '  test -z "$(docker ps -aq --filter label=com.docker.compose.project=fv-identity)"',
      '  test -z "$(docker volume ls -q --filter name=^fv-identity_)"',
      '  test -z "$(docker network ls -q --filter name=^fv-identity_)"',
      '  for port in 18080 18081 18082 19000; do test -z "$(ss -ltnH sport = :$port)"; done',
      '  install -d -m 0700 "$root"; echo ' +
        host.project +
        ' > "$root/owner"; fi',
      'for secret in postgres.env keycloak.env wallet.env; do if test -e "$root/$secret"; then cmp -s "$secret" "$root/$secret"; fi; done',
      'if test -z "$(docker ps -q --filter label=com.docker.compose.project=fv-identity --filter label=com.docker.compose.service=handoff)"; then test -z "$(ss -ltnH sport = :18081)"; fi',
      'if test -z "$(docker ps -q --filter label=com.docker.compose.project=fv-identity --filter label=com.docker.compose.service=wallet)"; then test -z "$(ss -ltnH sport = :18082)"; fi',
      handoff.install,
      "mkdir theme; tar --extract --file theme.tar --directory theme --no-same-owner --no-same-permissions",
      "(cd theme && sha256sum --check --status ../theme.sha256)",
      "chmod -R u=rwX,go=rX theme",
      'test ! -L "$root/themes"; install -d -m 0700 "$root/themes"',
      'release="$root/themes/' + theme.version + '"',
      'test ! -L "$release"; if test -d "$release"; then diff -qr theme "$release" >/dev/null; else mv -T theme "$release"; fi',
      'for name in .env postgres.env keycloak.env wallet.env compose.yml realm.json handoff.Caddyfile; do install -m 0600 "$name" "$root/$name.next"; case "$name" in realm.json|handoff.Caddyfile) chmod 0644 "$root/$name.next";; esac; mv -Tf "$root/$name.next" "$root/$name"; done',
      "install -m 0644 fv-identity.service /etc/systemd/system/fv-identity.service",
      'systemctl daemon-reload; systemctl enable --now fv-identity.service; cd "$root"; docker compose up --detach --no-build --pull never >/dev/null',
      "curl --retry 60 --retry-all-errors --retry-delay 2 --max-time 5 -fsS -o /dev/null http://127.0.0.1:19000/health/ready",
      `test "$(curl -fsS -o /dev/null -w '%{http_code} %{redirect_url}' http://127.0.0.1:18081/)" = "302 https://foundervillage.org/auth/sign-in"`,
      `curl -fsS http://127.0.0.1:18080/realms/${realm.realm}/.well-known/openid-configuration | python3 -I -c 'import json,sys; assert json.load(sys.stdin)["issuer"] == "${identityOrigin}/realms/${realm.realm}"'`,
      `curl --retry 15 --retry-all-errors --retry-delay 1 --max-time 5 -fsS http://127.0.0.1:18082/wallet/.well-known/openid-configuration | python3 -I -c 'import json,sys; assert json.load(sys.stdin)["issuer"] == "${identityOrigin}/wallet"'`,
    ].join("\n");
    await stage(
      "Identity service installation or private readiness failed.",
      () => identitySsh(host, "sudo -n bash -s", install),
    );
    await stage(
      "Private realm theme or member registration configuration failed.",
      () => verifyOperator(home, host, true),
    );
    await publish(
      join(dir, "database-image.json"),
      JSON.stringify({
        image: images.ids.postgres,
        tag: images.pg,
        architecture: host.architecture,
      }) + "\n",
      true,
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
    await identitySsh(host, "sudo -n rm -rf -- " + stageDir);
  }
}
async function main() {
  const [action, ...rest] = process.argv.slice(2);
  if (
    !action ||
    rest.length ||
    !["apply", "backup", "restore-check"].includes(action)
  )
    throw new BootstrapError(
      "Use identity/host.ts apply, backup or restore-check.",
    );
  process.umask(0o077);
  const home = await workstationDirectory(root),
    dir = join(home, "keycloak");
  await privateDirectory(dir);
  const lock = await acquireWorkstationLock(
    join(dir, "host.lock"),
    "Another identity host operation holds the workstation lock.",
  );
  try {
    const host = await identityHost(root, home);
    if (action === "apply") {
      await apply(dir, home, host);
      console.log(
        "Verified Keycloak loopback discovery, readiness and offline images.",
      );
    }
    await stage(
      "Identity database encrypted backup or isolated restore verification failed.",
      () => backupIdentity(dir, home, host, action === "restore-check"),
    );
    console.log(
      "Verified encrypted identity backup and isolated PostgreSQL restore.",
    );
    if (action === "apply") {
      await run(
        process.execPath,
        [
          "--import",
          "tsx",
          join(root, "scripts/workstation-backup-install.ts"),
          "--identity",
        ],
        {
          FV_PRODUCTION_HOME: home,
          FV_BACKUP_AGE_IDENTITY_FILE: process.env.FV_BACKUP_AGE_IDENTITY_FILE,
          CREDENTIALS_DIRECTORY: process.env.CREDENTIALS_DIRECTORY,
        },
      );
      console.log("Verified hourly identity backup LaunchAgent.");
    }
  } finally {
    lock.close();
  }
}
main().catch((error) => {
  console.error(
    error instanceof BootstrapError
      ? error.message
      : "Identity host operation failed a protected enrollment or custody check.",
  );
  process.exitCode = 1;
});
