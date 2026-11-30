import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { keycloakBindings } from "../../packages/keycloak/realm.ts";
import { identityOrigin } from "../identity/public-request.ts";
import { identityHost, identitySsh } from "../identity/ssh.ts";
import { installedRuntimeCli } from "./ssh.ts";
import { BootstrapError, digest, json, publish, run } from "./workstation.ts";

export const previousIdentityOrigin = "https://id.foundervillage.org";
const previous = keycloakBindings(previousIdentityOrigin);
const current = keycloakBindings(identityOrigin);
const endpoints = (values: typeof current) => ({
  issuer: values.OIDC_ISSUER,
  jwks_url: values.OIDC_JWKS_URL,
  authorization_endpoint: values.OIDC_AUTHORIZATION_ENDPOINT,
  token_endpoint: values.OIDC_TOKEN_ENDPOINT,
});
const root = "/opt/founder-village";
const activeConfig = ".state/private-config/production.private.json";
const ownership = (project: string) =>
  `test "$(cat /etc/fv-runtime-owner)" = ${project}; cd ${root}`;
const configSchema = z
  .object({
    environment: z.literal("production"),
    project: z.string(),
    auth: z
      .object({ issuer: z.string(), root_actors: z.array(z.string()) })
      .passthrough(),
  })
  .passthrough();
type Host = Awaited<ReturnType<typeof identityHost>>;

// Look for old issuer-qualified principals in every application and control table.
// Report only whether any exist. Values stay inside the database.
export async function auditRuntimeActors(checkout: string, home: string) {
  const host = await identityHost(checkout, home);
  const state = await identitySsh(
    host,
    "sudo -n bash -s",
    [
      "set -eu",
      `if test ! -e ${root}; then echo fresh; exit; fi`,
      ownership(host.project),
      "if test ! -f .state/production/current-release; then echo fresh; exit; fi",
      `./.fv-current/node -e 'const auth=JSON.parse(require("node:fs").readFileSync("${activeConfig}")).auth; console.log(auth.issuer === "${previous.OIDC_ISSUER}" && auth.root_actors?.length ? "prior-grants" : auth.issuer)'`,
    ].join("\n"),
  );
  if (state === "fresh" || state === current.OIDC_ISSUER) return;
  if (state === "prior-grants")
    throw new BootstrapError(
      "The active runtime contains administrator grants that require a verified issuer migration.",
    );
  if (state !== previous.OIDC_ISSUER)
    throw new BootstrapError("The serving runtime uses an unexpected issuer.");
  const apps = z
    .array(z.object({ database: z.string().regex(/^[a-z][a-z0-9-]+$/) }))
    .parse(
      JSON.parse(
        await readFile(join(checkout, "config/applications.json"), "utf8"),
      ),
    );
  const sql = `BEGIN READ ONLY;
SET LOCAL statement_timeout='30s';
DO $audit$
DECLARE tbl RECORD; found boolean;
BEGIN
FOR tbl IN SELECT schemaname,tablename FROM pg_catalog.pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema') AND schemaname NOT LIKE 'pg_toast%' LOOP
EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I r WHERE strpos(to_jsonb(r)::text, %L) > 0)', tbl.schemaname,tbl.tablename,'${previous.OIDC_ISSUER}|') INTO found;
IF found THEN RAISE EXCEPTION 'Existing issuer actor mapping required'; END IF;
END LOOP;
END $audit$;
ROLLBACK;`;
  await identitySsh(
    host,
    "sudo -n bash -s",
    [
      "set -euo pipefail",
      ownership(host.project),
      `container=$(docker ps -q --filter label=com.docker.compose.project=${host.project} --filter label=com.docker.compose.service=postgres); test -n "$container"`,
      "for db in fv_control " + apps.map((a) => a.database).join(" ") + "; do",
      ' docker exec -i "$container" psql -Xq -v ON_ERROR_STOP=1 -U postgres -d "$db" >/dev/null <<\'SQL\'',
      sql,
      "SQL",
      "done",
    ].join("\n"),
  ).catch(() => {
    throw new BootstrapError(
      "The runtime could not verify that every application and control database is free of previous-issuer actor references. Review mappings before cutover.",
    );
  });
}

export async function promoteRuntimeIssuer(
  host: Host,
  revision: string,
  home: string,
  targetAuth: Record<string, unknown>,
) {
  const cli = installedRuntimeCli(revision);
  const prefix = [
    "set -euo pipefail",
    "umask 077",
    ownership(host.project),
    `test "$(readlink .fv-current)" = .fv-releases/${revision}`,
  ].join("\n");
  const remote = (script: string, timeout?: number) =>
    identitySsh(host, "sudo -n bash -s", prefix + "\n" + script, timeout);
  const bytes = Buffer.from(
    await remote("base64 -w0 " + activeConfig),
    "base64",
  );
  const live = configSchema.parse(JSON.parse(bytes.toString("utf8")));
  if (
    live.project !== host.project ||
    !isDeepStrictEqual({ ...targetAuth, ...endpoints(current) }, targetAuth)
  )
    throw new BootstrapError(
      "The candidate is outside the bound runtime or Keycloak issuer.",
    );
  const changed = !isDeepStrictEqual(live.auth, targetAuth);
  if (changed) {
    if (
      !isDeepStrictEqual(live.auth, {
        ...targetAuth,
        ...endpoints(previous),
      }) ||
      live.auth.root_actors.length
    )
      throw new BootstrapError(
        "The runtime identity change requires an explicit account or policy migration.",
      );
  }
  const local = await mkdtemp(join(home, ".issuer-"));
  try {
    const candidate = changed
      ? json({ ...live, auth: targetAuth })
      : bytes.toString("utf8");
    const manifest = json({
      kind: "fv-runtime-issuer-v1",
      project: host.project,
      revision,
      previousConfigSha256: digest(bytes),
      candidateConfigSha256: digest(candidate),
    });
    await publish(join(local, "issuer-manifest.json"), manifest);
    await run("ssh-keygen", [
      "-Y",
      "sign",
      "-f",
      join(home, "identity/release"),
      "-n",
      "fv-release-v3",
      join(local, "issuer-manifest.json"),
    ]);
    await run(
      "ssh-keygen",
      [
        "-Y",
        "verify",
        "-f",
        join(home, "identity/allowed_signers"),
        "-I",
        "founder-village-release",
        "-n",
        "fv-release-v3",
        "-s",
        join(local, "issuer-manifest.json.sig"),
      ],
      {},
      manifest,
    );
    const stage = await remote("mktemp -d /opt/.fv-issuer.XXXXXXXX");
    if (!/^\/opt\/\.fv-issuer\.[a-zA-Z0-9]{8}$/.test(stage))
      throw new Error("Invalid issuer staging path");
    try {
      await Promise.all(
        [
          ["runtime.json", candidate],
          ["issuer-manifest.json", manifest],
          [
            "issuer-manifest.json.sig",
            await readFile(join(local, "issuer-manifest.json.sig"), "utf8"),
          ],
        ].map(([name, content]) =>
          identitySsh(
            host,
            "sudo -n tee " + stage + "/" + name + " >/dev/null",
            content,
          ),
        ),
      );
      const result = await remote(
        [
          "phase=lock; trap 'echo FV_ISSUER_FAILURE_$phase; exit 0' ERR",
          "exec 8>/opt/.fv-release.install.lock; flock -x 8",
          "exec 9>.state/production.lock; flock -x 9",
          `test "$(readlink .fv-current)" = .fv-releases/${revision}`,
          "echo '" +
            digest(bytes) +
            "  " +
            activeConfig +
            "' | sha256sum -c --status",
          "phase=signature",
          "ssh-keygen -Y verify -f /etc/fv/release.allowed_signers -I founder-village-release -n fv-release-v3 -s " +
            stage +
            "/issuer-manifest.json.sig <" +
            stage +
            "/issuer-manifest.json >/dev/null",
          `echo '${digest(manifest)}  ${stage}/issuer-manifest.json' | sha256sum -c --status`,
          `echo '${digest(candidate)}  ${stage}/runtime.json' | sha256sum -c --status`,
          "phase=config",
          ".fv-current/target/release/fv --root . --config " +
            stage +
            "/runtime.json validate >/dev/null",
          "phase=staging",
          "install -d -m 0700 .state/production/pending-config",
          "pending=.state/production/pending-config/" + revision + ".json",
          'if test -e "$pending"; then cmp -s "$pending" ' +
            stage +
            "/runtime.json; else install -m 0600 " +
            stage +
            '/runtime.json "$pending.next"; mv -T "$pending.next" "$pending"; fi',
          "flock -u 9",
          "phase=promotion",
          cli + " release promote --revision " + revision + " >/dev/null",
        ].join("\n"),
        3600000,
      );
      const failure =
        /^FV_ISSUER_FAILURE_(lock|signature|config|staging|promotion)$/.exec(
          result,
        );
      if (failure || result)
        throw new BootstrapError(
          "Signed runtime issuer update failed during " +
            (failure?.[1] ?? "host verification") +
            ".",
        );
      console.log("The signed runtime accepted the issuer configuration.");
    } finally {
      await remote("rm -rf -- " + stage);
    }
  } finally {
    await rm(local, { recursive: true, force: true });
  }
  // Materialize the domain worker's scoped environment after promotion. Reconcile
  // it on retries as well, including an interruption between promotion and restart.
  const result = await remote(
    [
      "phase=service-environment; trap 'echo FV_ISSUER_FAILURE_$phase; exit 0' ERR",
      './.fv-current/node "$(realpath dist/scripts/materialize-service-env.js)" production >/dev/null',
      "phase=worker",
      `worker_ready() { local pid; pid=$(systemctl show --property MainPID --value fv-domain-worker.service) && test "$pid" -gt 1 && systemctl is-active --quiet fv-domain-worker.service && grep -Fzxq 'OIDC_ISSUER=${current.OIDC_ISSUER}' "/proc/$pid/environ" 2>/dev/null; }`,
      "if ! worker_ready; then systemctl restart fv-domain-worker.service; fi",
      // A simple systemd service is active before its new node process finishes exec.
      "for attempt in $(seq 1 30); do if worker_ready; then break; fi; sleep 1; done",
      "worker_ready",
      "phase=containers",
      'color=$(cat .state/production/active-color); case "$color" in blue|green) ;; *) exit 1;; esac',
      'for service in "api-$color" admin; do',
      ` container=$(docker ps -q --filter label=com.docker.compose.project=${host.project} --filter "label=com.docker.compose.service=$service"); test -n "$container"`,
      ` docker exec "$container" node -e 'process.exit(process.env.OIDC_ISSUER === "${current.OIDC_ISSUER}" && process.env.OIDC_JWKS_URL === "${current.OIDC_JWKS_URL}" ? 0 : 1)'`,
      "done",
      "phase=release",
      cli + " release verify >/dev/null",
      "phase=doctor",
      cli + " doctor >/dev/null",
    ].join("\n"),
  );
  if (result) {
    const failure =
      /^FV_ISSUER_FAILURE_(service-environment|worker|containers|release|doctor)$/.exec(
        result,
      );
    throw new BootstrapError(
      "The promoted issuer failed its " +
        (failure?.[1] ?? "runtime") +
        " verification.",
    );
  }
}
