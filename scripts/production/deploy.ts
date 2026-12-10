import { mkdtemp, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { frontends } from "../../packages/frontends/index.ts";
import { boundedJson } from "../../packages/observability/http.ts";
import type { prepare } from "../production-bootstrap.ts";
import type { Architecture } from "../local-release.ts";
import { verifyCheckoutBundle } from "../verify-release-bundle.ts";
import { machineAccess } from "./access.ts";
import { cloudApi } from "./discovery.ts";
import { installedRuntimeCli, pinnedSshOptions } from "./ssh.ts";
import { identityHost } from "../identity/ssh.ts";
import { waitForBrowserDns } from "../identity/public-request.ts";
import { auditRuntimeActors, promoteRuntimeIssuer } from "./issuer.ts";
import {
  BootstrapError,
  digest,
  exists,
  json,
  privateDirectory,
  privateText,
  publish,
  run,
  runQuiet,
  stage,
} from "./workstation.ts";

type Production = Awaited<ReturnType<typeof prepare>>;
const node = (
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
  timeout?: number,
) =>
  run(
    process.execPath,
    ["--import", "tsx", "scripts/" + script + ".ts", ...args],
    env,
    undefined,
    timeout,
  );
export async function buildRuntimeBundle(p: {
  revision: string;
  architecture: Architecture;
  releaseDir: string;
  signer: string;
  signers: string;
}) {
  if (!(await exists(p.releaseDir))) {
    await runQuiet(
      process.execPath,
      [
        "scripts/local-release.ts",
        "--arch",
        p.architecture,
        "--expected-revision",
        p.revision,
        "--out",
        p.releaseDir,
        "--signing-key",
        p.signer,
        "--allowed-signers",
        p.signers,
      ],
      {},
      7200_000,
    );
  }
  return verifyCheckoutBundle(
    p.releaseDir,
    p.signers,
    p.architecture,
    process.cwd(),
    p.revision,
  );
}
async function frontendSource(home: string) {
  const sibling = resolve("../founder-village-frontends");
  const managed =
    !(await exists(sibling)) ||
    Boolean(
      await run("git", [
        "-C",
        sibling,
        "status",
        "--porcelain",
        "--untracked-files=normal",
      ]),
    );
  const repo = managed ? join(home, "frontends") : sibling;
  const origin =
    "https://github.com/founder-village-engineering/founder-village-frontends.git";
  if (managed && !(await exists(repo))) {
    const dest = await mkdtemp(join(home, ".checkout-"));
    try {
      await run("git", [
        "clone",
        "--quiet",
        "--branch",
        "main",
        "--single-branch",
        "--depth=1",
        origin,
        dest,
      ]);
      await rename(dest, repo);
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  }
  const git = (...args: string[]) => run("git", ["-C", repo, ...args]);
  const upstream = await git("remote", "get-url", "origin");
  if (
    ![
      origin,
      origin.replace(/\.git$/, ""),
      origin.replace("https://github.com/", "git@github.com:"),
    ].includes(upstream) ||
    (await git("status", "--porcelain", "--untracked-files=normal"))
  )
    throw new Error("Untrusted or dirty frontend checkout");
  if (managed) {
    await git("fetch", "--quiet", "--depth=1", "origin", "main");
    await git("checkout", "--quiet", "--detach", "FETCH_HEAD");
  }
  if (!(await exists(join(repo, "node_modules/.bin/wrangler"))))
    await runQuiet(
      "npm",
      ["--prefix", repo, "ci", "--no-audit", "--no-fund"],
      {},
      600_000,
    );
  return {
    repo,
    revision: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .parse(await git("rev-parse", "HEAD")),
  };
}

export async function verifySignInBrowser(home: string) {
  await waitForBrowserDns();
  const frontend = await frontendSource(home);
  const app = frontends.find((entry) => entry.id === "founder-village-app")!;
  const response = await fetch(app.productionOrigin + "/release.json", {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok)
    throw new BootstrapError(
      "The published frontend release receipt is unavailable.",
    );
  const { revision } = z
    .object({ revision: z.literal(frontend.revision), dirty: z.literal(false) })
    .parse(await boundedJson(response));
  await runQuiet(
    join(frontend.repo, "node_modules/.bin/playwright"),
    ["install", "chromium"],
    {},
    600_000,
  );
  await run(
    "npm",
    [
      "--prefix",
      frontend.repo,
      "run",
      "--silent",
      "pages:browser",
      "--",
      revision,
    ],
    {},
    undefined,
    180_000,
  );
  console.log(
    "Verified direct public sign-in, both app origins and browser S256 PKCE at frontend " +
      revision +
      ".",
  );
}

async function firstLogin(p: Production) {
  const addr = p.manifest.provider.existing_server.ipv4;
  const opts = await pinnedSshOptions(
    { host: addr, knownHosts: p.bootstrap.knownHosts },
    addr,
    p.manifest.cloudflare.ssh_domain,
  );
  const check = 'test "$(hostname -s)" = ' + p.manifest.project;
  try {
    await run("ssh", [
      ...opts,
      "-i",
      p.keys.operator,
      "-l",
      "fv",
      addr,
      check + " && sudo -n true",
    ]);
  } catch (error) {
    if (!p.bootstrap.initialRootIdentityFile) throw error;
    await run("ssh", [
      ...opts,
      "-i",
      p.bootstrap.initialRootIdentityFile,
      "-l",
      "root",
      addr,
      check,
    ]);
  }
}
async function retry<T>(operation: () => Promise<T>) {
  for (let i = 0; ; i++) {
    try {
      return await operation();
    } catch (error) {
      if (i === 9) throw error;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}
async function publicRuntime(p: Production) {
  await node("probe", [], {
    PUBLIC_API_URL: "https://" + p.manifest.api_domain,
    PUBLIC_API_REVISION: p.revision,
  });
  const res = await fetch("https://" + p.manifest.admin_domain + "/", {
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  await res.body?.cancel();
  const dest = new URL(res.headers.get("location") ?? "");
  if (
    res.status < 300 ||
    res.status >= 400 ||
    dest.origin !==
      "https://" +
        p.manifest.cloudflare.access_team +
        ".cloudflareaccess.com" ||
    !dest.pathname.startsWith("/cdn-cgi/access/login/")
  )
    throw new Error("Unexpected admin Access challenge");
  if (p.manifest.vaultwarden_domain) {
    const origin = "https://" + p.manifest.vaultwarden_domain;
    const results = await Promise.all(
      ["/alive", "/admin"].map(async (route) => {
        const response = await fetch(origin + route, {
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        });
        await response.body?.cancel();
        return {
          status: response.status,
          noStore: response.headers.get("cache-control")?.includes("no-store"),
        };
      }),
    );
    if (
      results[0]?.status !== 200 ||
      results[1]?.status !== 404 ||
      !results.every((response) => response.noStore)
    )
      throw new Error("Vaultwarden ingress or admin isolation check failed");
  }
}

export async function deploy(
  p: Production,
  runtimeOnly = false,
  issuerOnly = false,
) {
  const runtimeReceipt = join(p.home, "runtime-deployment.json");
  if (issuerOnly) {
    if (!p.sealed)
      throw new BootstrapError(
        "The active issuer update requires the enrolled production SSH route.",
      );
    const installed = z
      .object({ runtime: z.string().regex(/^[a-f0-9]{40}$/) })
      .parse(JSON.parse(await privateText(runtimeReceipt)));
    p = { ...p, revision: installed.runtime };
  }
  const frontend = runtimeOnly
    ? undefined
    : await stage(
        "The production frontend checkout or dependencies could not be verified.",
        () => frontendSource(p.home),
      );
  if (!issuerOnly)
    await stage(
      "Signed workstation release build or verification failed.",
      () =>
        buildRuntimeBundle({
          revision: p.revision,
          architecture: p.manifest.provider.architecture,
          releaseDir: p.releaseDir,
          signer: p.keys.signer,
          signers: p.keys.signers,
        }),
    );
  const machine = await stage(
    "Access deployment service credential could not be reconciled.",
    () =>
      machineAccess(
        p.home,
        p.manifest.cloudflare.account_id,
        p.manifest.provider.existing_server.id,
        p.keys.operatorPublic,
        cloudApi(p.values.CLOUDFLARE_PROVISION_TOKEN!),
      ),
  );
  const cfWork = join(p.home, "cloudflare");
  await privateDirectory(cfWork);
  const cf = {
    CF_READ_TOKEN: p.values.CF_READ_TOKEN,
    CF_WRITE_TOKEN: p.values.CF_WRITE_TOKEN,
    CLOUDFLARE_PROVISION_TOKEN: p.values.CLOUDFLARE_PROVISION_TOKEN,
    ACCESS_ADMIN_EMAILS: p.values.ACCESS_ADMIN_EMAILS,
    ACCESS_SSH_EMAILS: p.values.ACCESS_SSH_EMAILS,
    CF_WORK_DIR: cfWork,
    FV_CLOUDFLARE_WORKSTATION: "1",
    FV_SSH_ACCESS_TOKEN_ID: machine.id,
  };
  const hc = { FV_HCLOUD_TOKEN: p.values.FV_HCLOUD_TOKEN };
  const temp = await mkdtemp(join(p.home, ".apply-")),
    file = join(temp, "production.private.json");
  const cli = installedRuntimeCli(),
    candidate = installedRuntimeCli(p.revision);
  const ipv4 = p.manifest.provider.existing_server.ipv4,
    tunnel = p.manifest.cloudflare.ssh_domain;
  const ssh = async (
    host: string,
    command: string,
    input?: string,
    timeout = 3600_000,
  ) => {
    const options = await pinnedSshOptions(
      { host, knownHosts: p.bootstrap.knownHosts },
      ipv4,
      tunnel,
    );
    return run(
      "ssh",
      [...options, "-i", p.keys.operator, "-l", "fv", host, command],
      host === tunnel ? machine.env : {},
      input,
      timeout,
    );
  };
  const hostRun = (
    host: string,
    command: string,
    input?: string,
    timeout?: number,
  ) =>
    ssh(host, "cd /opt/founder-village && sudo -n " + command, input, timeout);
  const provision = (action: string, ...extra: string[]) =>
    run(
      "bin/fv",
      ["--config", file, "provision", action, ...extra],
      { ...hc, ...(extra.length ? machine.env : {}) },
      undefined,
      600_000,
    );
  const cfStep = (action: string) =>
    node("cloudflare-bootstrap", [file, action], cf, 600_000);
  const probeSsh = () => ssh(tunnel, "sudo -n true");
  const workstationBackup = p.manifest.backup.mode === "workstation";
  const restoreTimeout = p.manifest.backup.rto_seconds * 1000 + 600_000;
  const captureBackup = (host: string) =>
    hostRun(host, cli + " backup capture", undefined, 2 * 3600_000);
  const backupEnv = {
    FV_PRODUCTION_HOME: p.home,
    FV_BACKUP_AGE_IDENTITY_FILE: process.env.FV_BACKUP_AGE_IDENTITY_FILE,
    FV_VAULTWARDEN_BINDING_FILE: process.env.FV_VAULTWARDEN_BINDING_FILE,
    CREDENTIALS_DIRECTORY: process.env.CREDENTIALS_DIRECTORY,
  };
  const pullBackup = () =>
    node(
      "workstation-backup",
      ["pull", "--deployment-route"],
      backupEnv,
      4 * 3600_000 + restoreTimeout,
    );
  const installBackupSchedule = () =>
    node("workstation-backup-install", [], backupEnv);
  const snapshotId = async (host: string) =>
    z
      .object({ backup: z.string().regex(/^[a-f0-9]{64}$/) })
      .parse(JSON.parse(await hostRun(host, cli + " backup export-info")))
      .backup;
  const verifyWorkstationRecovery = async (host: string) => {
    const id = await snapshotId(host).catch(async (error: unknown) => {
      if ((error as { code?: unknown }).code !== 1) throw error;
      await captureBackup(host);
      return snapshotId(host);
    });
    await pullBackup();
    await hostRun(host, cli + " backup verify");
    return id;
  };
  const firewall = async () =>
    z
      .object({
        owned: z.literal(true),
        project_isolated: z.literal(true),
        firewall_rules_match: z.literal(true),
        public_inbound_closed: z.literal(true),
      })
      .parse(JSON.parse(await provision("status")));
  type Frontend = Awaited<ReturnType<typeof frontendSource>>;
  const pages = (action: string, frontend: Frontend) =>
    node(
      "frontend-production",
      [
        action,
        "--app",
        "founder-village-app",
        "--frontends-root",
        frontend.repo,
        "--config",
        file,
        "--revision",
        p.revision,
      ],
      action === "verify"
        ? {}
        : {
            CLOUDFLARE_API_TOKEN: p.values.FV_PAGES_API_TOKEN,
            CLOUDFLARE_ACCOUNT_ID: p.manifest.cloudflare.account_id,
            FV_PAGES_CLOUDFLARE_BINDING: p.pagesFile,
          },
      900_000,
    );
  const receipt = join(p.home, "deployment.json");
  const runtimeState = (manifest: typeof p.manifest) => ({
    runtime: p.revision,
    settings: digest(
      json([
        manifest,
        p.runtime,
        cf.ACCESS_ADMIN_EMAILS,
        cf.ACCESS_SSH_EMAILS,
        machine.id,
      ]),
    ),
  });
  const desired = (manifest: typeof p.manifest, frontend: Frontend) => {
    const state = runtimeState(manifest);
    return json({
      runtime: state.runtime,
      frontend: frontend.revision,
      settings: state.settings,
    });
  };
  const publishPages = async (
    manifest: typeof p.manifest,
    frontend: Frontend,
    recordFullDeployment = true,
  ) => {
    for (const action of ["provision", "deploy", "verify"]) {
      await stage("Founder Village Pages " + action + " failed.", () =>
        pages(action, frontend),
      );
    }
    if (recordFullDeployment)
      await publish(receipt, desired(manifest, frontend), true);
    console.log(
      "Verified production Pages deployment and registered frontend origins.",
    );
  };
  try {
    await publish(file, json(p.manifest));
    if (issuerOnly && frontend) {
      await firewall();
      await publicRuntime(p);
      await auditRuntimeActors(process.cwd(), p.home);
      if (workstationBackup)
        await stage(
          "Runtime recovery point verification failed before the issuer update.",
          () =>
            hostRun(tunnel, cli + " backup verify").catch(() =>
              verifyWorkstationRecovery(tunnel),
            ),
        );
      await stage(
        "Signed issuer configuration promotion or running issuer verification failed.",
        async () => {
          await promoteRuntimeIssuer(
            await identityHost(process.cwd(), p.home),
            p.revision,
            p.home,
            p.manifest.auth,
          );
        },
      );
      await retry(() => publicRuntime(p));
      try {
        await pages("verify", frontend);
        console.log(
          "Verified the running issuer and existing Pages configuration.",
        );
        return false;
      } catch {
        // Reconcile new frontend code, a changed binding or an interrupted publication.
      }
      await publishPages(p.manifest, frontend, false);
      return false;
    }
    const pagesCurrent =
      frontend &&
      p.sealed &&
      (await exists(receipt)) &&
      (await privateText(receipt)) === desired(p.manifest, frontend);
    const runtimeReceiptExists = await exists(runtimeReceipt);
    const runtimeCurrent =
      p.sealed &&
      runtimeReceiptExists &&
      (await privateText(runtimeReceipt)) === json(runtimeState(p.manifest));
    if (runtimeReceiptExists ? runtimeCurrent : pagesCurrent) {
      let healthy = false;
      try {
        await firewall();
        await cfStep("verify");
        await probeSsh();
        await hostRun(tunnel, cli + " release verify");
        await publicRuntime(p);
        healthy = true;
      } catch {
        console.log(
          "Live runtime verification failed. Reconciling the deployment.",
        );
      }
      if (healthy) {
        if (workstationBackup) {
          await stage("Workstation backup verification failed.", () =>
            verifyWorkstationRecovery(tunnel),
          );
          await stage(
            "Workstation backup schedule installation failed.",
            installBackupSchedule,
          );
        }
        if (!frontend) {
          console.log("Verified the existing runtime deployment.");
          return false;
        }
        if (pagesCurrent) {
          try {
            await pages("verify", frontend);
            console.log("Verified the existing runtime and Pages deployment.");
            return false;
          } catch {
            console.log(
              "Reconciling the Pages deployment after public verification failed.",
            );
          }
        }
        await publishPages(p.manifest, frontend);
        return false;
      }
    }
    await stage(
      "The Tunnel routes, DNS or Access policies could not be reconciled.",
      () => cfStep("apply"),
    );
    const connector = (
      await privateText(join(cfWork, "production/connector.token"))
    ).trim();
    if (!/^[A-Za-z0-9_+/=-]{40,8000}$/.test(connector))
      throw new BootstrapError("Invalid connector credential.");
    if (!p.sealed) {
      await stage(
        "Hetzner bootstrap firewall or network reconciliation failed.",
        () => provision("apply"),
      );
      await stage(
        "The bound VM did not accept its pinned machine enrollment identity.",
        () => retry(() => firstLogin(p)),
      );
    }
    const route = p.bootstrap.host;
    const bootstrapFile = join(temp, "bootstrap.private.json");
    await publish(bootstrapFile, json({ ...p.bootstrap, config: file }));
    await stage(
      "Pinned SSH enrollment or signed runtime installation failed.",
      () =>
        node(
          "remote-bootstrap",
          [bootstrapFile],
          route === tunnel ? machine.env : {},
          7200_000,
        ),
    );
    console.log("Signed runtime installed over pinned SSH.");
    await stage(
      "Runtime catalog installation or native service initialization failed.",
      async () => {
        await hostRun(
          route,
          candidate + " host install-catalog",
          json({ ...p.runtime, CLOUDFLARE_TUNNEL_TOKEN: connector }),
        );
        await hostRun(route, "systemctl enable --now fv-runtime.service");
        await hostRun(route, cli + " render");
        const escrow = z
          .object({
            fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
            encrypted: z
              .string()
              .regex(
                /^-----BEGIN AGE ENCRYPTED FILE-----[\s\S]+-----END AGE ENCRYPTED FILE-----\s*$/,
              ),
          })
          .parse(
            JSON.parse(
              await hostRun(route, candidate + " host escrow-backup-verifier"),
            ),
          );
        const escrowPath = join(p.home, "identity", "backup-verifier");
        await publish(escrowPath + ".sha256", escrow.fingerprint + "\n");
        await publish(escrowPath + ".age", escrow.encrypted, true);
        await hostRun(
          route,
          './.fv-current/node "$(realpath dist/scripts/materialize-service-env.js)" production',
        );
      },
    );
    const verifiedSnapshot = await stage(
      "Backup capture, independent copy verification or isolated restore failed.",
      async () => {
        if (workstationBackup) {
          return verifyWorkstationRecovery(route);
        }
        await hostRun(route, cli + " backup verify").catch(() =>
          captureBackup(route),
        );
        await hostRun(route, cli + " backup verify");
        await hostRun(
          route,
          cli + " backup restore-drill",
          undefined,
          restoreTimeout,
        );
      },
    );
    await stage(
      "Signed runtime promotion, readiness or ingress startup failed.",
      async () => {
        const promote = () =>
          hostRun(
            route,
            candidate + " release promote --revision " + p.revision,
          );
        try {
          await promote();
        } catch (error) {
          // Enabling the vault on an existing runtime can create a new recovery
          // point during activation. Restore the expanded capture before retrying.
          if (
            !verifiedSnapshot ||
            (await snapshotId(route)) === verifiedSnapshot
          )
            throw error;
          await verifyWorkstationRecovery(route);
          await promote();
        }
        await hostRun(route, cli + " doctor");
        await hostRun(
          route,
          "systemctl enable --now fv-ops.service fv-domain-worker.service fv-monitor.service fv-backup.timer fv-restore.timer fv-audit.timer fv-ingress.service",
        );
      },
    );
    await stage(
      "External Tunnel, API revision, admin Access challenge or pinned machine SSH proof failed.",
      () =>
        retry(async () => {
          await cfStep("verify");
          await publicRuntime(p);
          await probeSsh();
        }),
    );
    // Persist intent before touching either firewall. A retry always uses the
    // Tunnel after this point, including if only the host side completed.
    await publish(p.sealedFile, p.sealIntent);
    const live = JSON.parse(await privateText(file)) as typeof p.manifest;
    live.ssh_cidrs = [];
    await publish(file, json(live), true);
    await stage(
      "Public SSH lockdown or post-lockdown verification failed.",
      async () => {
        await hostRun(tunnel, cli + " host seal-ssh");
        await provision(
          "apply",
          "--tunnel-known-hosts",
          p.bootstrap.knownHosts,
          "--tunnel-identity",
          p.keys.operator,
        );
        await firewall();
        await probeSsh();
        await publicRuntime(p);
      },
    );
    console.log(
      "Verified serving revision, protected admin, machine SSH and closed public ingress.",
    );
    // A failed Pages upload can now retry against this exact healthy runtime.
    await publish(runtimeReceipt, json(runtimeState(live)), true);
    if (workstationBackup)
      await stage(
        "Workstation backup schedule installation failed.",
        installBackupSchedule,
      );
    if (frontend) await publishPages(live, frontend);
    return json(p.manifest) !== json(live);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
