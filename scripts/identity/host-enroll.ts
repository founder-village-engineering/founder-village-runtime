import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { enrolledCandidate } from "../production/discovery.ts";
import { digest, privateText } from "../production/workstation.ts";
import { readSignedRelease } from "../verify-release-bundle.ts";
import { identityHost, identitySsh } from "./ssh.ts";

export async function enrollIdentityHost(
  root: string,
  home: string,
  host: Awaited<ReturnType<typeof identityHost>>,
) {
  const candidate = await enrolledCandidate(root);
  if (!candidate) throw new Error("Missing production candidate");
  // An enrolled host can be maintained after its original staging cache expires.
  const owner = await identitySsh(
    host,
    "sudo -n bash -s",
    [
      "set -euo pipefail",
      "if test ! -e /etc/fv-runtime-owner && test ! -L /etc/fv-runtime-owner; then echo fresh; exit; fi",
      "test ! -L /etc/fv-runtime-owner && test -f /etc/fv-runtime-owner",
      'test "$(stat -c %u /etc/fv-runtime-owner)" = 0 && test -z "$(find /etc/fv-runtime-owner -maxdepth 0 -perm /022 -print)"',
      'test "$(cat /etc/fv-runtime-owner)" = ' + host.project,
      "test ! -L /etc/fv && test ! -L /etc/fv/release.allowed_signers",
      'test "$(stat -c %u /etc/fv/release.allowed_signers)" = 0',
      "echo '" +
        digest(await privateText(join(home, "identity/allowed_signers"))) +
        "  /etc/fv/release.allowed_signers' | sha256sum --check --status",
      "echo enrolled",
    ].join("\n"),
  );
  if (owner === "enrolled") return;
  if (owner !== "fresh") throw new Error("Invalid host ownership");
  const receipt = z
    .object({
      revision: z.string().regex(/^[a-f0-9]{40}$/),
      serverId: z.literal(candidate.provider.existing_server.id),
      architecture: z.literal(host.architecture),
      manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .parse(JSON.parse(await privateText(join(home, "runtime-staging.json"))));
  const release = await readSignedRelease(
    join(home, "releases", receipt.revision + "-" + host.architecture),
    join(home, "identity", "allowed_signers"),
    host.architecture,
  );
  if (
    release.metadata.revision !== receipt.revision ||
    digest(release.manifest) !== receipt.manifestSha256
  )
    throw new Error("Staging receipt and signed release differ");
  const cache = "/opt/.fv-staged-" + receipt.revision;
  const preflight = [
    "set -euo pipefail",
    'test "$(uname -s)" = Linux',
    'test "$(hostname -s)" = ' + host.project,
    'test "$(dpkg --print-architecture)" = ' + host.architecture,
    "source /etc/os-release",
    'test "$ID" = ubuntu',
    "test ! -L " + cache,
    "cd " + cache,
    'test "$(stat -c %u:%a .)" = 0:700',
    'for file in signers source-manifest.json source-manifest.json.sig fv; do test ! -L "$file" && test -f "$file" && test "$(stat -c %u "$file")" = 0 || exit 1; done',
    "echo '" +
      digest(release.signers) +
      "  signers' | sha256sum --check --status",
    "echo '" +
      receipt.manifestSha256 +
      "  source-manifest.json' | sha256sum --check --status",
    "echo '" +
      release.metadata.binarySha256 +
      "  fv' | sha256sum --check --status",
  ].join("\n");
  const install = await readFile(
    join(root, "infra/templates/install-release.sh"),
    "utf8",
  );
  await identitySsh(
    host,
    "sudo -n bash -s -- production " +
      host.project +
      " " +
      host.architecture +
      " " +
      receipt.revision +
      " enroll-host",
    preflight + "\n" + install,
  );
}
