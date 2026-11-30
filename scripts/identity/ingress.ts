import { resolve4 } from "node:dns/promises";
import { get } from "node:https";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import {
  Cloudflare,
  fingerprint,
  runCloudflareCli,
} from "../../packages/operations/cloudflare.ts";
import { KEYCLOAK_REALM } from "../../packages/keycloak/realm.ts";
import { accountPin, cloudApi, launcherHash } from "../production/discovery.ts";
import { openProductionVault } from "../production/vaultwarden.ts";
import {
  acquireWorkstationLock,
  BootstrapError,
  credential,
  exists,
  json,
  privateDirectory,
  privateText,
  publish,
  useVaultwardenBindings,
  workstationDirectory,
} from "../production/workstation.ts";
import { identityHost, identitySsh } from "./ssh.ts";
import { installIdentityConnector } from "./ingress-connector.ts";

const zoneName = "foundervillage.org";
const hostname = "id." + zoneName;
const tunnelName = "founder-village-identity-production";
const origin = "http://127.0.0.1:18080";
const issuerPath = "/realms/" + KEYCLOAK_REALM;
const discoveryPath = issuerPath + "/.well-known/openid-configuration";
// Dot segments cannot match any origin route. Only the specified realm and
// public login assets may reach Keycloak. The final route denies every host.
const segment = "[A-Za-z0-9_@~-]+([.][A-Za-z0-9_@~-]+)*";
export const identityPaths = [
  "^" + issuerPath + "/[.]well-known/openid-configuration$",
  "^" +
    issuerPath +
    "/protocol/openid-connect/(auth|token|certs|userinfo|logout|logout/logout-confirm|revoke|login-status-iframe[.]html(/init)?|3p-cookies/step[12][.]html)$",
  "^" + issuerPath + "/login-actions/[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$",
  "^/resources/[A-Za-z0-9_-]+/(login|common)/" +
    segment +
    "(/" +
    segment +
    ")*$",
];
const routes = [
  ...identityPaths.map((path) => ({ hostname, path, service: origin })),
  { service: "http_status:404" },
];
const id = z.string().regex(/^[0-9a-f]{32}$/);
const tunnelSchema = z.object({
  id: z.uuid(),
  name: z.literal(tunnelName),
  status: z.string().optional(),
});
const cfgSchema = z.object({
  config: z
    .object({
      ingress: z
        .array(
          z.object({
            hostname: z.string().optional(),
            path: z.string().optional(),
            service: z.string(),
            originRequest: z.record(z.string(), z.unknown()).optional(),
          }),
        )
        .default([]),
      "warp-routing": z.object({ enabled: z.boolean() }).optional(),
    })
    .nullish(),
});
const root = fileURLToPath(new URL("../../", import.meta.url));

async function checkPublic(verifyIssuer: boolean) {
  const base = "https://" + hostname;
  // A new record can reach DNS before a workstation's negative getaddrinfo
  // cache expires. Keep the hostname for both TLS verification and Host.
  const [address] = await resolve4(hostname);
  if (!address) throw new Error("Identity hostname is missing from DNS.");
  const probe = (path: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = get(
        base + path,
        {
          family: 4,
          lookup: (_host, _options, callback) => callback(null, address, 4),
          headers: { "cache-control": "no-cache" },
          signal: AbortSignal.timeout(15000),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (data: Buffer) => {
            size += data.length;
            if (size > 256 * 1024)
              res.destroy(new Error("Oversized identity response."));
            else chunks.push(data);
          });
          res.once("error", reject);
          res.once("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      request.once("error", reject);
    });
  await Promise.all(
    [
      "/admin/",
      "/realms/master/.well-known/openid-configuration",
      "/metrics",
    ].map(async (path) => {
      const res = await probe(path);
      if (res.status !== 404)
        throw new Error("Private identity path was not denied.");
    }),
  );
  if (!verifyIssuer) return;
  const discovery = await probe(discoveryPath);
  if (discovery.status !== 200) throw new Error("Discovery is unavailable.");
  const jwksPath = issuerPath + "/protocol/openid-connect/certs";
  z.object({
    issuer: z.literal(base + issuerPath),
    jwks_uri: z.literal(base + jwksPath),
  }).parse(JSON.parse(discovery.body));
  const certs = await probe(jwksPath);
  if (certs.status !== 200) throw new Error("Signing keys are unavailable.");
  z.object({
    keys: z.array(z.object({ kid: z.string().min(1) })).min(1),
  }).parse(JSON.parse(certs.body));
}

async function main() {
  const action = z.enum(["apply", "verify"]).parse(process.argv[2]);
  const verify = action === "verify";
  process.umask(0o077);
  const home = await workstationDirectory(root);
  const work = join(home, "identity-ingress");
  await privateDirectory(work);
  const lock = await acquireWorkstationLock(
    join(work, "release.lock"),
    "Another identity ingress operation is active.",
  );
  let stage = "load Founder credentials and account pin";
  try {
    const vault = await openProductionVault();
    if (vault) useVaultwardenBindings((await vault.read()).values);
    const account = id.parse(await accountPin(root));
    const read = z
      .string()
      .min(1)
      .parse(await credential("CF_READ_TOKEN"));
    const provision = z
      .string()
      .min(1)
      .parse(await credential("CLOUDFLARE_PROVISION_TOKEN"));
    const write = verify
      ? undefined
      : z
          .string()
          .min(1)
          .parse(await credential("CF_WRITE_TOKEN"));
    stage = "verify the bound runtime DNS zone";
    const [zone] = z
      .tuple([
        z.object({
          id,
          name: z.literal(zoneName),
          status: z.literal("active"),
          account: z.object({ id: z.literal(account) }),
        }),
      ])
      .parse(await cloudApi(read)("zones?status=active&name=" + zoneName));
    const bindings = {
      CF_WORK_DIR: work,
      CF_BINARY: join(root, "node_modules/cf/bin/cf"),
      CF_SHA256: await launcherHash(root),
      CF_ACCOUNT_ID: account,
      CF_ZONE_ID: zone.id,
      CF_ZONE_NAME: zoneName,
      CF_MANAGED_NAMES: hostname,
      CF_TUNNEL_NAMES: hostname,
      CF_READ_TOKEN: read,
      ...(write ? { CF_WRITE_TOKEN: write } : {}),
    };
    for (const key of Object.keys(bindings)) delete process.env[key + "_FILE"];
    Object.assign(process.env, bindings);
    const dns = new Cloudflare(!verify);
    await dns.verifyZoneOwnership();
    const accountCli = (args: string[]) =>
      runCloudflareCli(args, { token: provision });
    const update = async (args: string[], body: object) => {
      await dns.verifyZoneOwnership();
      const dir = await mkdtemp(join(work, "request-"));
      const file = join(dir, "request.json");
      try {
        await writeFile(file, JSON.stringify(body), { mode: 0o600 });
        return await accountCli([...args, "--body", "@" + file]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    };
    const inventory = () =>
      accountCli([
        "tunnels",
        "list",
        "--name",
        tunnelName,
        "--is-deleted=false",
        "--tun-types",
        "cfd_tunnel",
        "--per-page",
        "100",
        "--page",
        "1",
      ]).then((r) => z.array(tunnelSchema).max(1).parse(r)[0]);
    stage = "check dedicated Tunnel and DNS ownership";
    const before = await dns.inventory(hostname);
    let tunnel = await inventory();
    const pin = join(work, "tunnel.json"),
      intent = join(work, "creation.json");
    const owner = { account: account, zone: zone.id, name: tunnelName };
    const desiredOwner = json(owner);
    const pinned = await exists(pin);
    if (
      pinned &&
      (!tunnel ||
        (await privateText(pin)) !== json({ ...owner, id: tunnel.id }))
    )
      throw new Error("Tunnel identity changed.");
    if (
      before &&
      (before.type !== "CNAME" ||
        before.content !== tunnel?.id + ".cfargotunnel.com")
    )
      throw new Error("Hostname already claimed.");
    if (
      tunnel &&
      !pinned &&
      (!(await exists(intent)) || (await privateText(intent)) !== desiredOwner)
    )
      throw new Error("Tunnel ownership unknown.");
    if (!tunnel) {
      if (verify) throw new Error("Dedicated Tunnel unavailable.");
      stage = "create the dedicated identity Tunnel";
      await publish(intent, desiredOwner);
      tunnel = tunnelSchema.parse(
        await update(["tunnels", "create"], {
          name: tunnelName,
          config_src: "cloudflare",
        }),
      );
    }
    if (!verify) await publish(pin, json({ ...owner, id: tunnel.id }));
    const tid = tunnel.id;
    const getRoutes = async () => {
      const cfg = cfgSchema.parse(
        await accountCli(["tunnels", "config", "get", tid]),
      ).config;
      if (cfg?.["warp-routing"]?.enabled)
        throw new Error("Conflicting private routes.");
      return (cfg?.ingress ?? []).map((r) => {
        if (r.originRequest && Object.keys(r.originRequest).length)
          throw new Error("Conflicting origin configuration.");
        return {
          ...(r.hostname ? { hostname: r.hostname } : {}),
          ...(r.path ? { path: r.path } : {}),
          service: r.service,
        };
      });
    };
    stage = "apply and read back the identity hostname and path allowlist";
    let existing = await getRoutes();
    const same = () => fingerprint(existing) === fingerprint(routes);
    if (!same()) {
      if (
        verify ||
        existing.some(
          (r) =>
            !routes.some(
              (expected) => fingerprint(r) === fingerprint(expected),
            ),
        )
      )
        throw new Error("Existing rules require review.");
      await update(["tunnels", "config", "update", tid], {
        config: { ingress: routes },
      });
      existing = await getRoutes();
      if (!same()) throw new Error("Route read-back failed.");
    }
    stage = "establish pinned SSH to the identity host";
    const target = await identityHost(root, home);
    if (!verify) {
      stage = "install the protected connector on the pinned identity host";
      const token = z
        .string()
        .min(40)
        .max(8000)
        .regex(/^[A-Za-z0-9_+/=-]+$/)
        .parse(await accountCli(["tunnels", "token", "get", tid]));
      await installIdentityConnector(root, work, target, token);
    }
    stage = "verify the identity connector registration and local service";
    await identitySsh(
      target,
      "sudo -n systemctl is-active --quiet fv-identity-ingress.service",
    );
    for (let i = 0; ; i++) {
      const current = await inventory();
      if (current?.id === tid && current.status === "healthy") break;
      if (i >= 20) throw new Error("Identity connector is not healthy.");
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    stage = "publish and read back the scoped proxied identity CNAME";
    await dns.ensureTunnelRecord(hostname, tid, before, verify);
    console.log(
      "Verified the dedicated identity Tunnel, healthy connector, exact routes and proxied CNAME.",
    );
    stage = verify
      ? "verify public identity discovery, signing keys and restricted routes"
      : "verify public denial of the administrative and management paths";
    for (let i = 0; ; i++) {
      try {
        await checkPublic(verify);
        break;
      } catch {
        if (i >= 11) throw new Error("Public identity verification failed.");
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
    console.log(
      verify
        ? "Verified public Founder identity discovery, signing keys and blocked management paths."
        : "Verified public denial of private Keycloak endpoints.",
    );
  } catch (error) {
    throw error instanceof BootstrapError
      ? error
      : new BootstrapError("Could not " + stage + ".");
  } finally {
    lock.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error: unknown) => {
    console.error(
      error instanceof BootstrapError
        ? error.message
        : "Identity ingress requires apply or verify.",
    );
    process.exitCode = 1;
  });
