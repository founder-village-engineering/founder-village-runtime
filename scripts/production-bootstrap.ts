import {
  mkdtemp,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { z } from "zod";
import {
  accountPin,
  bootstrapCidr,
  cloudApi,
  cloudBinding,
  credentialPreflight,
  enrolledCandidate,
  launcherHash,
  loadInputs,
  oidcSettings,
  productionBackupMode,
  providerBinding,
  storageBinding,
} from "./production/discovery.ts";
import {
  acquireWorkstationLock,
  BootstrapError,
  credential,
  digest,
  exists,
  identities,
  json,
  privateDirectory,
  privateText,
  publish,
  run,
  runQuiet,
  stage,
  useVaultwardenBindings,
  workstationDirectory,
} from "./production/workstation.ts";
import { bootstrapAction, bootstrapUsage } from "./production/actions.ts";
import { stagingTunnel } from "./identity/ssh.ts";
import { buildRuntimeBundle, deploy } from "./production/deploy.ts";
import { issueGrants } from "./production/authority.ts";
import { openProductionVault } from "./production/vaultwarden.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

async function bindVm(rootDir: string, home: string, work: string) {
  const bearer = await credential("FV_HCLOUD_TOKEN");
  if (!bearer)
    throw new BootstrapError(
      "The runner has no Founder Village Hetzner project grant (FV_HCLOUD_TOKEN).",
    );
  return stage(
    "Hetzner candidate identity or dedicated-project audit failed.",
    () => providerBinding(rootDir, work, home, bearer),
  );
}

async function releaseTarget(home: string, architecture: "amd64" | "arm64") {
  const revision = z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .parse(await run("git", ["rev-parse", "HEAD"]));
  const releaseDir = join(home, "releases", revision + "-" + architecture);
  return { revision, releaseDir, architecture };
}

export async function prepare(
  rootDir: string,
  home: string,
  work: string,
  keys: Awaited<ReturnType<typeof identities>>,
  apply = false,
) {
  const template = JSON.parse(
    await readFile(join(rootDir, "config/production.example.json"), "utf8"),
  ) as {
    environment: "production";
    api_domain: string;
    admin_domain: string;
    vaultwarden_domain?: string;
    ssh_cidrs: string[];
    cloudflare: {
      zone_name: string;
      ssh_domain: string;
      managed_names: string[];
      cf_binary: string;
      access_aud: string;
    };
    backup: {
      retention_days: number;
      rpo_seconds: number;
      rto_seconds: number;
    };
  };
  const server = await bindVm(rootDir, home, work);
  const issuer = await credential("FV_CF_TOKEN_ISSUER");
  const issued = issuer
    ? await stage(
        "Delegated Founder Village Cloudflare grant issuance failed.",
        () => issueGrants(rootDir, home, work, apply, issuer),
      )
    : {};
  const mode = await productionBackupMode(rootDir, home);
  const { values, host } = await loadInputs(issued, mode);
  const [cloud, oidc, backup, sha] = await Promise.all([
    stage(
      "Cloudflare did not verify both active apex zones and the Access organization.",
      async () =>
        cloudBinding(
          template.cloudflare.zone_name,
          template.admin_domain,
          server.project,
          cloudApi(values.FV_PAGES_API_TOKEN!),
          cloudApi(values.CLOUDFLARE_PROVISION_TOKEN!),
          await accountPin(rootDir),
        ),
    ),
    stage("OIDC discovery or client policy validation failed.", () =>
      oidcSettings(values),
    ),
    mode === "s3"
      ? stage(
          "Independent immutable storage custody could not be verified.",
          () => storageBinding(values),
        )
      : {
          s3_endpoint: "",
          bucket: "",
          region: "",
          immutable_copy_confirmed: false,
        },
    launcherHash(rootDir),
  ]);
  // Pin account custody across workstation checkouts as well as within the repo.
  await publish(
    join(home, "cloudflare-binding.json"),
    json({
      account_id: cloud.account_id,
      zone_id: cloud.zone_id,
      zone_name: template.cloudflare.zone_name,
    }),
  );
  const manifest = {
    ...template,
    project: server.project,
    provider: server.provider,
    auth: oidc,
    cloudflare: { ...template.cloudflare, ...cloud, cf_sha256: sha },
    backup: {
      retention_days: template.backup.retention_days,
      rpo_seconds: template.backup.rpo_seconds,
      rto_seconds: template.backup.rto_seconds,
      ...backup,
      ...(mode === "workstation" ? { mode } : {}),
    },
    ssh_cidrs: [] as string[],
  };
  const file = join(work, "production.private.json");
  await publish(file, json(manifest));
  const hc = { FV_HCLOUD_TOKEN: values.FV_HCLOUD_TOKEN };
  const status = await stage(
    "The production manifest or live firewall binding failed validation.",
    async () => {
      await run("bin/fv", ["--config", file, "validate"]);
      return z
        .object({
          project_isolated: z.literal(true),
          public_inbound_closed: z.boolean(),
          owned: z.boolean(),
        })
        .parse(
          JSON.parse(
            await run("bin/fv", ["--config", file, "provision", "status"], hc),
          ),
        );
    },
  );
  const sealedFile = join(home, "seal-intent.json");
  const sealIntent = json({
    account: cloud.account_id,
    server: server.provider.existing_server.id,
    ssh: manifest.cloudflare.ssh_domain,
  });
  const sealing = await exists(sealedFile);
  if (sealing && (await privateText(sealedFile)) !== sealIntent)
    throw new BootstrapError("Firewall lockdown belongs to another target.");
  const sealed = status.public_inbound_closed || sealing;
  if (!sealed)
    manifest.ssh_cidrs = [
      await stage(
        "Cannot resolve the workstation IPv4 allowlist.",
        bootstrapCidr,
      ),
    ];
  await publish(file, json(manifest), true);
  await run("bin/fv", ["--config", file, "validate"]);
  const { revision, releaseDir } = await releaseTarget(
    home,
    server.provider.architecture,
  );
  const ipv4 = server.provider.existing_server.ipv4,
    ssh = manifest.cloudflare.ssh_domain;
  await publish(
    join(work, "known_hosts"),
    [ipv4, ssh].map((h) => h + " " + server.key + "\n").join(""),
  );
  const rootIdentity = sealed
    ? undefined
    : await credential("FV_INITIAL_ROOT_SSH_KEY");
  // An existing server may trust a different first-login key. Only the
  // workstation uses that key, until the dedicated operator has been enrolled.
  const rootKey = rootIdentity ? join(work, "enroll-key") : undefined;
  if (rootKey) await publish(rootKey, rootIdentity + "\n");
  const runtime = { ...host, ...keys.catalog };
  const pages = {
    account_id: cloud.account_id,
    zone_name: template.cloudflare.zone_name,
  };
  const knownHosts = join(home, "current", "known_hosts");
  const bootstrap = {
    host: sealed ? ssh : ipv4,
    identityFile: keys.operator,
    knownHosts,
    ...(rootKey
      ? {
          initialRootPublicKey: keys.operator + ".pub",
          initialRootIdentityFile: join(home, "current", "enroll-key"),
        }
      : {}),
    config: join(home, "current", "production.private.json"),
    releaseDirectory: releaseDir,
    allowedSigners: keys.signers,
  };
  await publish(join(work, "bootstrap.private.json"), json(bootstrap));
  await publish(join(work, "pages-account.private.json"), json(pages));
  await publish(join(work, "host-catalog.json"), json(runtime));
  // Nothing is published for consumers until all inputs and live evidence pass.
  const generation =
    "generation-" +
    digest(
      json([manifest, bootstrap, server.key, runtime, rootIdentity ?? null]),
    );
  const dir = join(home, generation);
  if (!(await exists(dir))) await rename(work, dir);
  const current = join(home, "current");
  if (await exists(current)) {
    const prior = await readlink(current);
    if (!/^generation-[0-9a-f]{64}$/.test(prior))
      throw new BootstrapError("Unmanaged preparation pointer.");
  }
  const link = await mkdtemp(join(home, ".publish-"));
  try {
    await symlink(generation, join(link, "current"));
    await rename(join(link, "current"), current);
  } finally {
    await rm(link, { recursive: true, force: true });
  }
  return {
    home,
    values,
    manifest,
    file: bootstrap.config,
    keys,
    bootstrap,
    runtime,
    revision,
    releaseDir,
    pagesFile: join(current, "pages-account.private.json"),
    sealed,
    sealedFile,
    sealIntent,
  };
}

async function main() {
  const action = bootstrapAction(process.argv.slice(2));
  if (!action) throw new BootstrapError(bootstrapUsage);
  const vault = await openProductionVault();
  const stored = vault && (await vault.read()).values;
  useVaultwardenBindings(stored ?? new Map());
  if (
    ["preflight", "prepare", "apply", "apply-runtime", "apply-issuer"].includes(
      action,
    )
  ) {
    const report = await credentialPreflight();
    if (action === "preflight" || !report.credentialProjectionComplete) {
      process.stdout.write(
        json({
          ...report,
          ...(stored ? { vaultwardenBindings: stored.size } : {}),
        }),
      );
      process.exitCode = report.credentialProjectionComplete ? 0 : 1;
      return;
    }
  }
  process.chdir(root);
  if (action !== "init" && action !== "bundle-runtime")
    await stage("Could not build the workstation release CLI.", () =>
      runQuiet(
        "cargo",
        ["build", "--release", "--locked", "--quiet", "-p", "fv-cli"],
        {},
        7200_000,
      ),
    );
  process.umask(0o077);
  const home = await workstationDirectory(root);
  const db = await acquireWorkstationLock(
    join(home, "bootstrap.lock"),
    "Another production bootstrap holds the workstation lock.",
  );
  try {
    const withWork = async <T>(operation: (work: string) => Promise<T>) => {
      const work = await mkdtemp(join(home, ".prepare-"));
      try {
        return await operation(work);
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    };
    if (action === "ssh-pin") {
      await withWork((work) => bindVm(root, home, work));
      console.log("Hetzner target audited and direct SSH host key pinned.");
      return;
    }
    const keys = await stage("Workstation identity enrollment failed.", () =>
      identities(home),
    );
    console.log("Production workstation identities ready.");
    if (action === "init") return;
    await privateDirectory(join(home, "releases"));
    const parallel = action === "stage-runtime-parallel";
    if (action === "bundle-runtime" || action === "stage-runtime" || parallel) {
      await withWork(async (work) => {
        const server =
          action === "stage-runtime" || parallel
            ? await bindVm(root, home, work)
            : undefined;
        const candidate = server ?? (await enrolledCandidate(root));
        if (!candidate)
          throw new BootstrapError(
            "A pinned production candidate is required to select the release architecture.",
          );
        const target = await releaseTarget(
          home,
          candidate.provider.architecture,
        );
        await stage(
          "Signed workstation release build or verification failed.",
          () =>
            buildRuntimeBundle({
              ...target,
              signer: keys.signer,
              signers: keys.signers,
            }),
        );
        console.log(
          "Verified workstation release " +
            target.revision +
            " for Linux " +
            target.architecture +
            ".",
        );
        if (!server) return;
        const sealed = await stagingTunnel(root, home, server);
        const previousReceipt = join(home, "runtime-staging.json");
        const basis =
          parallel && (await exists(previousReceipt))
            ? z
                .object({
                  revision: z.string().regex(/^[a-f0-9]{40}$/),
                  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
                  architecture: z.literal(target.architecture),
                  serverId: z.literal(server.provider.existing_server.id),
                })
                .parse(JSON.parse(await privateText(previousReceipt)))
            : undefined;
        const initialIdentity = sealed
          ? undefined
          : await credential("FV_INITIAL_ROOT_SSH_KEY");
        const initialKey = join(work, "enroll-key");
        if (initialIdentity) await publish(initialKey, initialIdentity + "\n");
        const settings = join(work, "stage-bootstrap.json");
        const candidateFile = join(work, "stage-target.json");
        await publish(
          candidateFile,
          json({
            project: server.project,
            environment: "production",
            provider: server.provider,
            ...(sealed ? { cloudflare: { ssh_domain: sealed.host } } : {}),
          }),
        );
        await publish(
          settings,
          json({
            host: sealed?.host ?? server.provider.existing_server.ipv4,
            knownHosts:
              sealed?.knownHosts ?? join(home, "bootstrap-known_hosts"),
            ...(parallel
              ? {
                  parallelStage: {
                    basis: basis && {
                      revision: basis.revision,
                      manifestSha256: basis.manifestSha256,
                    },
                  },
                }
              : {}),
            identityFile: keys.operator,
            allowedSigners: keys.signers,
            releaseDirectory: target.releaseDir,
            config: candidateFile,
            stageRevision: target.revision,
            ...(initialIdentity
              ? {
                  initialRootPublicKey: keys.operator + ".pub",
                  initialRootIdentityFile: initialKey,
                }
              : {}),
          }),
        );
        const receipt = await stage(
          "Private runtime staging or pinned SSH read-back failed.",
          async () => {
            const output = await run(
              process.execPath,
              ["--import", "tsx", "scripts/remote-bootstrap.ts", settings],
              sealed?.env ?? {},
              undefined,
              7200_000,
            );
            return z
              .object({
                revision: z.literal(target.revision),
                architecture: z.literal(target.architecture),
                manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
              })
              .strict()
              .parse(JSON.parse(output));
          },
        );
        await publish(
          join(home, "runtime-staging.json"),
          json({
            ...receipt,
            serverId: server.provider.existing_server.id,
            verifiedAt: new Date().toISOString(),
          }),
          true,
        );
        console.log(
          "Verified privately staged Linux " +
            target.architecture +
            " release " +
            target.revision +
            " through pinned SSH.",
        );
      });
      return;
    }
    const prepareGeneration = (issue: boolean) =>
      withWork((work) => prepare(root, home, work, keys, issue));
    const applying = ["apply", "apply-runtime", "apply-issuer"].includes(
      action,
    );
    const prepared = await prepareGeneration(applying);
    console.log(
      "Verified production inputs available in FV_PRODUCTION_HOME/current.",
    );
    // Rediscover the Access audience and sealed firewall before publishing their
    // final generation. Previously published configurations stay immutable.
    if (
      applying &&
      (await deploy(
        prepared,
        action === "apply-runtime",
        action === "apply-issuer",
      ))
    )
      await prepareGeneration(false);
  } finally {
    db.close();
  }
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  main().catch((error) => {
    console.error(
      error instanceof BootstrapError
        ? error.message
        : "Production bootstrap failed a private input or provider check.",
    );
    process.exitCode = 1;
  });
}
