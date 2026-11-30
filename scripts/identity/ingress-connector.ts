import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  assertNativeElf,
  hashFile,
  localDockerContext,
  readPrefix,
} from "../local-release.ts";
import { run } from "../production/workstation.ts";
import { identitySsh, type identityHost } from "./ssh.ts";

const dest = "/opt/fv-identity-ingress";
const service = "fv-identity-ingress.service";
const unit = "/etc/systemd/system/" + service;

export async function installIdentityConnector(
  root: string,
  work: string,
  target: Awaited<ReturnType<typeof identityHost>>,
  token: string,
) {
  const image = z
    .string()
    .regex(/^cloudflare\/cloudflared:[\w.-]+@sha256:[a-f0-9]{64}$/)
    .parse(
      JSON.parse(await readFile(join(root, "config/images.lock.json"), "utf8"))
        .cloudflared,
    );
  const scratch = await mkdtemp(join(work, ".connector-"));
  const docker = (args: string[]) =>
    run("docker", ["--context", context, ...args], {}, undefined, 600_000);
  const context = localDockerContext();
  try {
    const binary = join(scratch, "cloudflared");
    const container = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(
        await docker([
          "create",
          "--platform",
          "linux/" + target.architecture,
          "--network",
          "none",
          image,
        ]),
      );
    try {
      await docker(["cp", container + ":/usr/local/bin/cloudflared", binary]);
    } finally {
      await docker(["rm", container]);
    }
    assertNativeElf(readPrefix(binary, 64), target.architecture);
    const expected = await hashFile(binary);
    const rootSsh = (
      script: string,
      input?: Parameters<typeof identitySsh>[2],
    ) =>
      identitySsh(
        target,
        "sudo -n /bin/sh -eu -c '" + script.replaceAll("'", "'\\''") + "'",
        input,
      );
    const remote = await rootSsh(
      "umask 077; mktemp -d /opt/.fv-identity-ingress.XXXXXXXXXX",
    );
    if (!/^\/opt\/\.fv-identity-ingress\.[a-zA-Z0-9]{10}$/.test(remote))
      throw new Error("Invalid temporary path.");
    try {
      const state = await rootSsh(`test ! -L ${dest}; test ! -L ${unit}
if test -e ${dest}; then test -d ${dest}; test "$(stat -c %u:%a ${dest})" = 0:755; test -f ${dest}/.managed; test "$(cat ${dest}/.managed)" = fv-identity-ingress-v1; fi
if test -e ${unit}; then test -f ${dest}/.managed; fi
if test -f ${dest}/cloudflared && echo '${expected}  ${dest}/cloudflared' | sha256sum --check --status; then echo current; else echo upload; fi`);
      if (state !== "current" && state !== "upload")
        throw new Error("Unexpected connector state.");
      if (state === "upload")
        await rootSsh(
          "umask 077; cat > " + remote + "/cloudflared",
          createReadStream(binary),
        );
      await rootSsh("umask 077; cat > " + remote + "/connector", token + "\n");
      await rootSsh(
        "umask 077; cat > " + remote + "/unit",
        await readFile(join(root, "infra/keycloak", service), "utf8"),
      );
      await rootSsh(`umask 077; cd ${remote}
if test ! -e ${dest}; then mkdir new; echo fv-identity-ingress-v1 > new/.managed; chmod 0755 new; mv -T new ${dest}; fi
test ! -L ${dest}; test "$(stat -c %u:%a ${dest})" = 0:755; test "$(cat ${dest}/.managed)" = fv-identity-ingress-v1
changed=false
if test -f cloudflared; then echo '${expected}  cloudflared' | sha256sum --check --status; chmod 0755 cloudflared; mv -T cloudflared ${dest}/cloudflared; changed=true; fi
echo '${expected}  ${dest}/cloudflared' | sha256sum --check --status
if ! cmp -s connector ${dest}/connector; then chmod 0600 connector; mv -T connector ${dest}/connector; changed=true; fi
if ! cmp -s unit ${unit}; then install -m 0644 unit ${unit}.next; mv -T ${unit}.next ${unit}; systemctl daemon-reload; changed=true; fi
systemctl enable ${service} >/dev/null
if "$changed"; then systemctl restart ${service}; else systemctl start ${service}; fi
systemctl is-active --quiet ${service}`);
    } finally {
      await rootSsh("rm -rf -- " + remote);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
