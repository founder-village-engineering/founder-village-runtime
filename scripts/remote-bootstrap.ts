import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parallelArchiveUpload } from "./production/archive-transfer.ts";
import { exists } from "./production/workstation.ts";
import { pinnedSshOptions } from "./production/ssh.ts";
import {
  readSignedRelease,
  runtimeArtifacts,
  verifiedArtifact,
} from "./verify-release-bundle.ts";
import { z } from "zod";
import path from "node:path";

const exec = promisify(execFile);
const uploadTimeout = 2 * 60 * 60 * 1000;
const options = z
  .object({
    host: z.string().min(1),
    knownHosts: z.string(),
    identityFile: z.string().optional(),
    initialRootPublicKey: z.string().optional(),
    initialRootIdentityFile: z.string().optional(),
    allowedSigners: z.string(),
    releaseDirectory: z.string(),
    config: z.string(),
    parallelStage: z
      .object({
        basis: z
          .object({
            revision: z.string().regex(/^[a-f0-9]{40}$/),
            manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .optional(),
      })
      .strict()
      .optional(),
    stageRevision: z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .optional(),
  })
  .strict();
const target = z.object({
  project: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  environment: z.enum(["staging", "production"]),
  cloudflare: z.object({ ssh_domain: z.string().nullish() }).optional(),
  provider: z.object({
    architecture: z.enum(["amd64", "arm64"]).default("amd64"),
    image: z.string(),
    existing_server: z.object({ ipv4: z.ipv4() }).optional(),
  }),
});

function digest(buffer: Buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function sh(arg: string) {
  return "'" + arg.replaceAll("'", "'\\''") + "'";
}

async function privateFile(file: string) {
  const info = await lstat(file);
  if (
    !info.isFile() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0
  )
    throw new Error(
      "private bootstrap inputs require a mode-0600 regular file",
    );
  return readFile(file);
}

let step = "read private bootstrap configuration";
async function main() {
  const args = options.parse(
    JSON.parse((await privateFile(process.argv[2] ?? "")).toString()),
  );
  const configFile = path.resolve(args.config);
  const config = await privateFile(configFile);
  const { environment, project, provider, cloudflare } = target.parse(
    JSON.parse(config.toString()),
  );
  const arch = provider.architecture;
  step = "validate the runtime manifest and SSH target";
  const staging = args.stageRevision !== undefined;
  if (args.parallelStage && !staging)
    throw new Error("Parallel transfers require private staging.");
  if (staging) {
    const tunnel = cloudflare?.ssh_domain === args.host;
    if (
      environment !== "production" ||
      !provider.existing_server ||
      (!tunnel && provider.existing_server.ipv4 !== args.host)
    )
      throw new Error(
        "Private staging requires the audited production target.",
      );
  } else {
    await exec("bin/fv", ["--config", configFile, "validate"], {
      timeout: 120_000,
    });
  }
  const sshOptions = await pinnedSshOptions(
    args,
    provider.existing_server?.ipv4,
    cloudflare?.ssh_domain,
  );
  const sealedStage =
    staging &&
    args.host === cloudflare?.ssh_domain &&
    args.host !== provider.existing_server?.ipv4;
  let masterDir: string | undefined;
  // A short path fits the Unix socket limit on both workstation platforms.
  // mkdtemp creates the per-attempt directory with mode 0700.
  function transferOptions() {
    if (!masterDir) return sshOptions;
    return [
      ...sshOptions,
      "-C",
      "-S",
      path.join(masterDir, "c"),
      "-o",
      "ControlMaster=auto",
      "-o",
      "ControlPersist=60",
    ];
  }
  async function ssh(
    user: "fv" | "root",
    command: string,
    timeout: number,
    input?: Buffer | Readable,
    {
      compress = false,
      independent = false,
    }: { compress?: boolean; independent?: boolean } = {},
  ) {
    const identity =
      user === "root"
        ? (args.initialRootIdentityFile ?? args.identityFile)
        : args.identityFile;
    const running = exec(
      "ssh",
      [
        ...(independent && sealedStage
          ? [...sshOptions, "-S", "none", "-o", "ControlMaster=no"]
          : transferOptions()),
        ...(compress && !masterDir ? ["-C"] : []),
        ...(identity ? ["-i", path.resolve(identity)] : []),
        "-l",
        user,
        args.host,
        command,
      ],
      {
        timeout,
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    if (input instanceof Readable && running.child.stdin) {
      const result = await Promise.all([
        running,
        pipeline(input, running.child.stdin),
      ]);
      return result[0].stdout.trim();
    } else if (input instanceof Buffer) {
      running.child.stdin?.on("error", () => {});
      running.child.stdin?.end(input);
    } else {
      running.child.stdin?.end();
    }
    return (await running).stdout.trim();
  }

  step = "verify the independently pinned workstation signature and platform";
  const { directory, manifest, signature, signers, metadata } =
    await readSignedRelease(args.releaseDirectory, args.allowedSigners, arch);
  if (
    staging &&
    (metadata.revision !== args.stageRevision ||
      metadata.checkoutRevision !== args.stageRevision ||
      metadata.sourceKind !== "git-commit")
  )
    throw new Error(
      "Private staging requires the requested committed release.",
    );
  const bytes = new Map<string, Buffer>([
    ["source-manifest.json", manifest],
    ["source-manifest.json.sig", signature],
    ["signers", signers],
  ]);
  if (!staging) bytes.set("runtime.json", config);
  const paths = new Map<string, string>();
  const largeFiles: string[] = [];
  const hashes = new Map<string, string>(
    Array.from(bytes, ([k, v]) => [k, digest(v)]),
  );
  let upload = 0;
  let unpacked = 0;
  for (const [name, field] of Object.entries(runtimeArtifacts)) {
    const want = metadata[field];
    const { file, size } = await verifiedArtifact(directory, name, want, arch);
    hashes.set(name, want);
    paths.set(name, file);
    if (size >= 4 * 1024 * 1024) largeFiles.push(name);
    upload += size;
    // Source and runtime expand once locally; image storage may grow by the
    // uncompressed archive size when Docker loads the protected candidate.
    unpacked += size;
  }
  const requiredKiB =
    Math.ceil((upload + (staging ? 0 : unpacked)) / 1024) + 2 * 1024 * 1024;
  const cacheHost = [
    'test ! -L /opt; test -d /opt; test "$(stat -c %u /opt)" = 0; test -z "$(find /opt -maxdepth 0 -perm /022 -print)"',
    "test ! -L /etc/fv; test ! -L /etc/fv-runtime-owner; test ! -L /opt/founder-village",
    'if test -e /etc/fv; then test -d /etc/fv; test "$(stat -c %u /etc/fv)" = 0; test -z "$(find /etc/fv -maxdepth 0 -perm /022 -print)"; fi',
    "if test -e /opt/founder-village; then test -f /etc/fv-runtime-owner; test -f /etc/fv/release.allowed_signers; fi",
    'if test -e /etc/fv-runtime-owner; then test -f /etc/fv-runtime-owner; test "$(stat -c %u /etc/fv-runtime-owner)" = 0; test -z "$(find /etc/fv-runtime-owner -maxdepth 0 -perm /022 -print)"; fi',
    'if test -e /etc/fv/release.allowed_signers; then test -f /etc/fv/release.allowed_signers; test -z "$(find /etc/fv/release.allowed_signers -maxdepth 0 -perm /022 -print)"; fi',
  ].join("\n");
  const preflight = [
    "set -eu",
    ". /etc/os-release",
    "command -v ssh-keygen >/dev/null",
    ...(staging ? [cacheHost] : []),
    `if test -e /etc/fv/release.allowed_signers || test -L /etc/fv/release.allowed_signers; then test ! -L /etc/fv/release.allowed_signers; test "$(stat -c %u /etc/fv/release.allowed_signers)" = 0; echo "${digest(signers)}  /etc/fv/release.allowed_signers" | sha256sum --check --status; fi`,
    `test "$ID" = ubuntu; test "ubuntu-$VERSION_ID" = ${sh(provider.image)}`,
    `test "$(dpkg --print-architecture)" = ${sh(arch)}`,
    `test "$(hostname -s)" = ${sh(project)}`,
    `if test -f /etc/fv-runtime-owner; then test "$(cat /etc/fv-runtime-owner)" = ${sh(project)}; fi`,
  ].join("\n");
  const elevated = (script: string) => `sudo -n /bin/bash -c ${sh(script)}`;
  step =
    "verify host identity, Ubuntu release, sudo access and native platform";
  try {
    await ssh("fv", elevated(preflight), 30_000);
  } catch (error) {
    if (!args.initialRootPublicKey) throw error;
    step = "enroll an Ed25519 operator on the existing VM";
    const keyFile = path.resolve(args.initialRootPublicKey);
    await exec("ssh-keygen", ["-lf", keyFile], { timeout: 5_000 });
    const key = (await readFile(keyFile, "utf8"))
      .trim()
      .match(/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: [^\r\n]*)?$/)?.[0]
      .split(" ")
      .slice(0, 2)
      .join(" ");
    if (!key) throw new Error("Ed25519 public key required");
    const enroll = await readFile("infra/templates/enroll-operator.sh", "utf8");
    await ssh(
      "root",
      `/bin/bash -c ${sh(preflight + "\n" + enroll)} fv-enroll ${sh(key)}`,
      90_000,
    );
    step = "confirm a new operator SSH session";
    await ssh("fv", elevated(preflight), 30_000);
  }

  const cache = "/opt/.fv-staged-" + metadata.revision;
  const manifestHash = digest(manifest);
  // All paths and executable hashes come from fixed names and an independently
  // verified signed manifest. Never execute uploaded code before both checks.
  const verifySignedUpload = (candidate: typeof metadata, signedHash: string) =>
    [
      "set -eu",
      'test "$(stat -c %u:%a .)" = 0:700',
      'for name in signers source-manifest.json source-manifest.json.sig fv source.tar runtime.tar image.tar sbom.cdx.json; do test ! -L "$name" && test -f "$name" && test "$(stat -c %u "$name")" = 0 || exit 1; done',
      `printf '%s\\n' ${sh(digest(signers) + "  signers")} ${sh(signedHash + "  source-manifest.json")} ${sh(candidate.binarySha256 + "  fv")} | sha256sum --check --status`,
      "ssh-keygen -Y verify -f signers -I founder-village-release -n fv-release-v3 -s source-manifest.json.sig <source-manifest.json >/dev/null",
      `./fv bundle-verify-upload . "$PWD/signers" ${arch} ${candidate.revision}`,
    ].join("\n");
  const verifyUpload = verifySignedUpload(metadata, manifestHash);
  const verifyCache = async () => {
    step = "verify the private cache through a new pinned SSH session";
    const checked = await ssh(
      "fv",
      elevated(
        [
          preflight,
          cacheHost,
          `test ! -L ${cache}; cd ${cache}`,
          verifyUpload,
          `printf '%s' ${manifestHash}`,
        ].join("\n"),
      ),
      1_800_000,
      undefined,
      { independent: true },
    );
    if (checked !== manifestHash)
      throw new Error("Staged release proof failed.");
  };
  const receipt = () =>
    console.log(
      JSON.stringify({
        revision: metadata.revision,
        architecture: arch,
        manifestSha256: manifestHash,
      }),
    );
  let cached = false;
  if (environment === "production") {
    const found = await ssh(
      "fv",
      elevated(
        `set -eu; test ! -L ${cache}; if test -d ${cache}; then echo staged; else test ! -e ${cache}; echo absent; fi`,
      ),
      30_000,
    );
    if (found !== "staged" && found !== "absent")
      throw new Error("Unexpected staging cache status.");
    cached = found === "staged";
    if (cached) {
      await verifyCache();
      if (staging) {
        receipt();
        return;
      }
    }
  }
  step = "create protected temporary upload storage";
  const temporary = await ssh(
    "fv",
    elevated(
      `set -eu; umask 077; test "$(df -Pk /opt | awk 'NR==2{print $4}')" -ge ${requiredKiB}; mktemp -d /opt/.fv-bootstrap.XXXXXXXXXX`,
    ),
    30_000,
  );
  if (!/^\/opt\/\.fv-bootstrap\.[a-zA-Z0-9]{10}$/.test(temporary))
    throw new Error("unexpected temporary path");
  // A specific signed manifest owns its mutable transfer files. Keep them
  // separate from the immutable staged release and from per-attempt secrets.
  const transfer = "/opt/.fv-transfer-" + manifestHash;
  const backup = transfer + "/basis";
  const names = largeFiles.join(" ");
  const lockTransfer = [
    "set -eu; umask 077",
    `test ! -L ${transfer}; test "$(stat -c %u:%a ${transfer})" = 0:700`,
    `exec 8<${transfer}; flock -n 8`,
  ].join("\n");
  async function deltaUpload(): Promise<boolean> {
    if (cached || environment !== "production" || !largeFiles.length)
      return false;
    const flags = [
      "--checksum",
      "--inplace",
      "--backup",
      "--backup-dir=" + backup,
      "--timeout=300",
    ];
    try {
      await exec("rsync", [...flags, "--version"], { timeout: 5000 });
    } catch {
      return false;
    }
    step = "prepare the protected resumable release transfer";
    const ready = await ssh(
      "fv",
      elevated(
        [
          "set -eu; umask 077",
          cacheHost,
          `if ! /usr/bin/rsync ${flags.join(" ")} --version >/dev/null 2>&1; then echo unavailable; exit 0; fi`,
          "basis=",
          "for dir in /opt/.fv-staged-*; do",
          '  [[ "$dir" =~ ^/opt/[.]fv-staged-[0-9a-f]{40}$ && -d "$dir" && ! -L "$dir" ]] || continue',
          '  [[ $(stat -c %u:%a "$dir") == 0:700 ]] || continue',
          '  [[ -z "$basis" || "$dir" -nt "$basis" ]] || continue',
          `  for name in signers source-manifest.json source-manifest.json.sig ${names}; do [[ -f "$dir/$name" && ! -L "$dir/$name" && $(stat -c %u "$dir/$name") == 0 ]] || continue 2; done`,
          `  (cd "$dir" && echo '${digest(signers)}  signers' | sha256sum --check --status && ssh-keygen -Y verify -f signers -I founder-village-release -n fv-release-v3 -s source-manifest.json.sig <source-manifest.json >/dev/null 2>&1) || continue`,
          "  basis=$dir",
          "done",
          `if [[ ! -e ${transfer} && ! -L ${transfer} && -z "$basis" ]]; then echo unavailable; exit 0; fi`,
          `test ! -L ${transfer}; mkdir -p -m 0700 ${transfer}`,
          lockTransfer,
          `cd ${transfer}; test ! -L basis; mkdir -p -m 0700 basis; test "$(stat -c %u:%a basis)" = 0:700`,
          `for name in ${names}; do`,
          '  for file in "$name" "basis/$name"; do if [[ -e "$file" || -L "$file" ]]; then [[ ! -L "$file" && -f "$file" && $(stat -c %u:%h "$file") == 0:1 ]] || exit 1; fi; done',
          // Never write to a previously staged file. A private copy gives an
          // interrupted receiver both its delivered prefix and the old suffix.
          '  if [[ ! -e "$name" && -n "$basis" ]]; then cp --reflink=auto -- "$basis/$name" "$name"; fi',
          "done",
          "echo ready",
        ].join("\n"),
      ),
      1_800_000,
    );
    if (ready === "unavailable") return false;
    if (ready !== "ready") throw new Error("Unexpected transfer capability.");
    // Keep the known-host pin, route and identity for the actual rsync session.
    const transport = [
      "ssh",
      ...transferOptions(),
      ...(args.identityFile ? ["-i", path.resolve(args.identityFile)] : []),
      "-l",
      "fv",
    ]
      .map((arg) => "'" + arg.replaceAll("'", "''") + "'")
      .join(" ");
    step = "resume the signed release upload (rerun to use retained progress)";
    const running = exec(
      "rsync",
      [
        ...flags,
        "-e",
        transport,
        `--rsync-path=sudo -n /usr/bin/flock -n ${transfer} /usr/bin/rsync`,
        "--",
        ...largeFiles.map((name) => paths.get(name)!),
        args.host + ":" + transfer + "/",
      ],
      { timeout: uploadTimeout, maxBuffer: 2 * 1024 * 1024 },
    );
    const cancel = () => {
      running.child.kill("SIGTERM");
    };
    process.once("SIGTERM", cancel);
    process.once("SIGINT", cancel);
    try {
      await running;
    } finally {
      process.off("SIGTERM", cancel);
      process.off("SIGINT", cancel);
    }
    // Rsync's working copy and backup are hints. Authenticate the completed
    // bytes, then detach the install/publish copy from all mutable state.
    const checks = largeFiles
      .map((name) => hashes.get(name) + "  " + name)
      .join("\n");
    step = "authenticate the resumed release transfer";
    await ssh(
      "fv",
      elevated(
        [
          lockTransfer,
          `cd ${transfer}`,
          `printf '%s\\n' ${sh(checks)} | sha256sum --check --status`,
          `for name in ${names}; do rm -f -- "basis/$name"; done`,
          `test "$(df -Pk /opt | awk 'NR==2{print $4}')" -ge ${requiredKiB}`,
          `cp --reflink=auto -- ${names} ${temporary}/`,
        ].join("\n"),
      ),
      1_800_000,
    );
    return true;
  }
  async function clearTransfer() {
    // Keep the directory inode as the shared flock target for concurrent retries.
    await ssh(
      "fv",
      elevated(
        [
          lockTransfer,
          `cd ${transfer}`,
          `for name in ${names}; do rm -f -- "$name" "basis/$name"; done`,
        ].join("\n"),
      ),
      30_000,
    ).catch(() => {
      console.error(
        "The verified release was delivered. Its private transfer files remain on the host.",
      );
    });
  }
  async function parallelUpload() {
    const basis = args.parallelStage?.basis;
    if (
      !basis ||
      cached ||
      !largeFiles.length ||
      basis.revision === metadata.revision
    )
      return;
    const previousDir = path.join(
      path.dirname(directory),
      basis.revision + "-" + arch,
    );
    if (!(await exists(previousDir))) return;
    step = "authenticate the prior signed staging receipt";
    const prior = await readSignedRelease(
      previousDir,
      args.allowedSigners,
      arch,
    );
    if (
      prior.metadata.sourceKind !== "git-commit" ||
      prior.metadata.revision !== basis.revision ||
      prior.metadata.checkoutRevision !== basis.revision ||
      digest(prior.manifest) !== basis.manifestSha256
    )
      throw new Error("The retained basis differs from its staging receipt.");
    const previousCache = "/opt/.fv-staged-" + basis.revision;
    const remote = (cmd: string, data?: Readable | Buffer) =>
      ssh("fv", elevated(cmd), uploadTimeout, data, {
        compress: data instanceof Readable,
      });
    const found = await remote(
      [
        preflight,
        cacheHost,
        `test ! -L ${previousCache}`,
        `if test ! -e ${previousCache}; then echo absent; exit 0; fi`,
        `cd ${previousCache}`,
        verifySignedUpload(prior.metadata, basis.manifestSha256) +
          " >/dev/null",
        "echo verified",
      ].join("\n"),
    );
    if (found === "absent") return;
    if (found !== "verified")
      throw new Error("Guest rejected the prior signed basis.");
    const artifacts = [];
    for (const name of largeFiles) {
      const field = runtimeArtifacts[name as keyof typeof runtimeArtifacts];
      const priorFile = await verifiedArtifact(
        prior.directory,
        name,
        prior.metadata[field],
        arch,
      );
      artifacts.push({
        name,
        file: paths.get(name)!,
        sha256: hashes.get(name)!,
        previous: priorFile.file,
      });
    }
    step = "transfer signed archive ranges (rerun to resume verified chunks)";
    return parallelArchiveUpload({
      remote,
      artifacts,
      manifestHash,
      basisRevision: basis.revision,
      temporary,
    });
  }
  try {
    if (sealedStage) masterDir = await mkdtemp("/tmp/fv-ssh-");
    const clearRanges = await parallelUpload();
    const reused = Boolean(clearRanges) || (await deltaUpload());
    for (const name of hashes.keys()) {
      if (reused && largeFiles.includes(name)) continue;
      step = `upload verified ${name}`;
      if (cached && name !== "runtime.json") {
        await ssh(
          "fv",
          elevated(
            `cp --reflink=auto -- ${cache}/${name} ${temporary}/${name}`,
          ),
          1_800_000,
        );
      } else {
        await ssh(
          "fv",
          elevated(`umask 077; cat > ${temporary}/${name}`),
          uploadTimeout,
          bytes.get(name) ?? createReadStream(paths.get(name)!),
          { compress: name === "source.tar" || name === "runtime.tar" },
        );
      }
    }
    if (staging) {
      step = "verify and atomically publish the private runtime cache";
      await ssh(
        "fv",
        elevated(
          [
            preflight,
            "umask 077",
            "test ! -L /opt/.fv-release.install.lock",
            "exec 8>/opt/.fv-release.install.lock",
            "flock -x 8",
            `cd ${temporary}`,
            "chmod 0700 fv",
            verifyUpload,
            `test ! -L ${cache}; if test ! -e ${cache}; then mv -T ${temporary} ${cache}; fi`,
          ].join("\n"),
        ),
        1_800_000,
      );
      await verifyCache();
      if (clearRanges)
        await clearRanges().catch(() =>
          console.error("Verified release retained its private range scratch."),
        );
      else if (reused) await clearTransfer();
      receipt();
      return;
    }
    step = "verify the transfer and install the signed runtime";
    const checks = Array.from(
      hashes,
      ([name, hash]) => `${hash}  ${name}`,
    ).join("\n");
    const install = await readFile("infra/templates/install-release.sh");
    await ssh(
      "fv",
      elevated(
        `set -eu; cd ${temporary}; printf '%s\\n' ${sh(checks)} | sha256sum --check --status; exec /bin/bash -s -- ${environment} ${sh(project)} ${arch} ${metadata.revision}`,
      ),
      1_800_000,
      install,
    );
    step = "prepare offline images or converge a fresh owned host";
    const root = "/opt/founder-village",
      targetConfig = `config/${environment}.private.json`;
    await ssh(
      "fv",
      elevated(
        `set -eu; cd ${root}; if test -f .state/${environment}/current-release; then .fv-releases/${metadata.revision}/target/release/fv --config ${targetConfig} release stage --revision ${metadata.revision}; else bin/fv --config ${targetConfig} host apply; fi`,
      ),
      1_800_000,
    );
    if (reused) await clearTransfer();
  } finally {
    await ssh("fv", elevated(`rm -rf -- ${temporary}`), 30_000).catch(() => {
      console.error(
        "Host cleanup failed. Remove the protected bootstrap staging directory through the operator session.",
      );
    });
    if (masterDir) {
      const close = exec(
        "ssh",
        [
          ...sshOptions,
          "-S",
          path.join(masterDir, "c"),
          "-O",
          "exit",
          "-l",
          "fv",
          "--",
          args.host,
        ],
        { timeout: 5000 },
      );
      close.child.stdin?.end();
      // The idle master may already have exited after a lost connection.
      await close.catch(() => {});
      await rm(masterDir, { recursive: true, force: true });
    }
  }
  console.log(
    `Verified Linux ${arch} runtime ${metadata.revision} available for protected promotion.`,
  );
}
main().catch(() => {
  console.error(`Remote bootstrap failed while attempting to ${step}.`);
  process.exitCode = 1;
});
