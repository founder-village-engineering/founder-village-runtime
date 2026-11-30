import { execFile } from "node:child_process";
import {
  lstat,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { z } from "zod";
import {
  assertNativeElf,
  hashFile,
  readPrefix,
  type Architecture,
} from "./local-release.ts";

class BundleError extends Error {}

const exec = promisify(execFile);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const release = z.object({
  version: z.literal(3),
  distribution: z.literal("workstation"),
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  architecture: z.enum(["amd64", "arm64"]),
  sourceSha256: sha256,
  binarySha256: sha256,
  imageArchiveSha256: sha256,
  sbomSha256: sha256,
  runtimeArchiveSha256: sha256,
  sourceKind: z.string().optional(),
  checkoutRevision: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
  buildSourceSha256: sha256.optional(),
});

async function artifact(directory: string, name: string, limit?: number) {
  const file = path.join(directory, name);
  const st = await lstat(file);
  if (!st.isFile() || (limit !== undefined && st.size > limit))
    throw new BundleError("invalid release artifact");
  return { file, size: st.size };
}

export async function readSignedRelease(
  bundle: string,
  allowedSigners: string,
  architecture: Architecture,
) {
  const directory = await realpath(bundle);
  const signersPath = await realpath(allowedSigners);
  if (signersPath.startsWith(directory + path.sep) || signersPath === directory)
    throw new BundleError(
      "release trust must be provisioned outside the artifact directory",
    );
  const signerStat = await lstat(allowedSigners);
  if (
    !signerStat.isFile() ||
    signerStat.uid !== process.getuid?.() ||
    (signerStat.mode & 0o022) !== 0
  )
    throw new BundleError("the release trust file must be owner controlled");
  const signers = await readFile(signersPath);
  if (
    !/^founder-village-release namespaces="fv-release-v3" ssh-ed25519 [A-Za-z0-9+/]+={0,2}\n?$/.test(
      signers.toString("utf8"),
    )
  )
    throw new BundleError("pin exactly one Founder release Ed25519 signer");
  const manifest = await readFile(
    (await artifact(directory, "source-manifest.json", 32 * 1024 * 1024)).file,
  );
  const signature = await readFile(
    (await artifact(directory, "source-manifest.json.sig", 16 * 1024)).file,
  );
  const proof = await mkdtemp(path.join(tmpdir(), "fv-release-verify-"));
  try {
    await writeFile(path.join(proof, "signers"), signers, { mode: 0o600 });
    await writeFile(path.join(proof, "signature"), signature, { mode: 0o600 });
    const verification = exec(
      "ssh-keygen",
      [
        "-Y",
        "verify",
        "-f",
        path.join(proof, "signers"),
        "-I",
        "founder-village-release",
        "-n",
        "fv-release-v3",
        "-s",
        path.join(proof, "signature"),
      ],
      { timeout: 10_000 },
    );
    verification.child.stdin?.on("error", () => {});
    verification.child.stdin?.end(manifest);
    await verification.catch(() => {
      throw new BundleError(
        "The pinned signer could not verify the release manifest signature.",
      );
    });
  } finally {
    await rm(proof, { force: true, recursive: true });
  }
  const metadata = release.parse(JSON.parse(manifest.toString()));
  if (metadata.architecture !== architecture)
    throw new BundleError("wrong release platform");
  return { directory, manifest, signature, signers, metadata };
}

export const runtimeArtifacts = {
  "source.tar": "sourceSha256",
  fv: "binarySha256",
  "runtime.tar": "runtimeArchiveSha256",
  "sbom.cdx.json": "sbomSha256",
  "image.tar": "imageArchiveSha256",
} as const;

export async function verifiedArtifact(
  directory: string,
  name: string,
  expected: string,
  architecture: Architecture,
) {
  const entry = await artifact(directory, name);
  if ((await hashFile(entry.file)) !== expected)
    throw new BundleError("Release artifact checksum mismatch for " + name);
  if (name === "fv") assertNativeElf(readPrefix(entry.file, 64), architecture);
  return entry;
}

async function cleanCheckoutRevision(checkout: string) {
  const git = (args: string[]) =>
    exec("git", ["-C", checkout, ...args], {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GIT_OPTIONAL_LOCKS: "0",
        GIT_NO_REPLACE_OBJECTS: "1",
      },
    });
  if ((await git(["status", "--porcelain", "--untracked-files=normal"])).stdout)
    throw new BundleError(
      "Release verification requires a clean runtime checkout.",
    );
  return z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .parse(
      (await git(["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim(),
    );
}

export async function verifyCheckoutBundle(
  bundle: string,
  allowedSigners: string,
  architecture: Architecture,
  checkout: string,
  expectedRevision?: string,
) {
  const revision = await cleanCheckoutRevision(checkout);
  if (expectedRevision && expectedRevision !== revision)
    throw new BundleError(
      "The selected release no longer matches the checkout.",
    );
  const trust = await realpath(allowedSigners);
  if (trust.startsWith((await realpath(checkout)) + path.sep))
    throw new BundleError("The signer pin must be held outside the checkout.");
  const signed = await readSignedRelease(bundle, allowedSigners, architecture);
  const evidence = signed.metadata;
  if (
    evidence.sourceKind !== "git-commit" ||
    evidence.revision !== revision ||
    evidence.checkoutRevision !== revision
  )
    throw new BundleError(
      "The signed release does not match the checkout revision.",
    );
  if (!evidence.buildSourceSha256)
    throw new BundleError(
      "The manifest lacks the build-source archive checksum.",
    );
  await verifiedArtifact(
    signed.directory,
    "build-source.tar",
    evidence.buildSourceSha256,
    architecture,
  );
  for (const [name, field] of Object.entries(runtimeArtifacts))
    await verifiedArtifact(
      signed.directory,
      name,
      signed.metadata[field],
      architecture,
    );
  return revision;
}

async function main() {
  const usage =
    "Usage: npm run release:verify-bundle -- --arch amd64|arm64 --bundle DIRECTORY --allowed-signers TRUST_FILE";
  const { values } = parseArgs({
    options: {
      help: { type: "boolean" },
      arch: { type: "string" },
      bundle: { type: "string" },
      "allowed-signers": { type: "string" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const architecture = values.arch;
  if (
    (architecture !== "amd64" && architecture !== "arm64") ||
    !values.bundle ||
    !values["allowed-signers"]
  )
    throw new BundleError(usage);
  const revision = await verifyCheckoutBundle(
    values.bundle,
    values["allowed-signers"],
    architecture,
    fileURLToPath(new URL("../", import.meta.url)),
  );
  console.log(
    "Verified signed Linux " +
      architecture +
      " release " +
      revision +
      " and all six artifact checksums.",
  );
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  main().catch((error: unknown) => {
    console.error(
      error instanceof BundleError
        ? error.message
        : "The checkout, signer pin or release artifacts could not be verified.",
    );
    process.exitCode = 1;
  });
}
