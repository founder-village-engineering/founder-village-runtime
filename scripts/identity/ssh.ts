import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { savedMachineAccess } from "../production/access.ts";
import { accountPin, enrolledCandidate } from "../production/discovery.ts";
import { pinnedSshOptions } from "../production/ssh.ts";
import {
  baseEnv,
  BootstrapError,
  ed25519,
  exists,
  json,
  privateText,
  publish,
} from "../production/workstation.ts";

type AuditedVm = {
  project: string;
  provider: {
    architecture: "amd64" | "arm64";
    existing_server: { id: number; ipv4: string };
  };
  publicInboundClosed: boolean;
};
export async function stagingTunnel(
  root: string,
  home: string,
  audited: AuditedVm,
) {
  if (
    audited.publicInboundClosed ||
    (await exists(join(home, "seal-intent.json")))
  )
    return identityHost(root, home, audited);
}
export async function identityHost(
  root: string,
  home: string,
  audited?: AuditedVm,
) {
  const candidate = audited ?? (await enrolledCandidate(root));
  if (!candidate)
    throw new BootstrapError(
      "Enroll the production VM before provisioning identity.",
    );
  const server = candidate.provider.existing_server;
  const bound = z
    .object({
      id: z.literal(server.id),
      ipv4: z.literal(server.ipv4),
      project: z.literal(candidate.project),
      key: z.string(),
    })
    .parse(JSON.parse(await privateText(join(home, "server-binding.json"))));
  const intentFile = join(home, "seal-intent.json");
  const hasIntent = await exists(intentFile);
  const sealed = hasIntent || audited?.publicInboundClosed;
  const configuration = z
    .object({
      cloudflare: z.object({
        ssh_domain: z.hostname(),
        zone_name: z.hostname(),
      }),
    })
    .parse(
      JSON.parse(
        await readFile(join(root, "config/production.example.json"), "utf8"),
      ),
    ).cloudflare;
  const domain = configuration.ssh_domain;
  const host = sealed ? domain : server.ipv4;
  const knownHosts = sealed
    ? join(home, "current", "known_hosts")
    : join(home, "bootstrap-known_hosts");
  const rows = (await privateText(knownHosts)).trim().split(/\r?\n/);
  if (!rows.includes(host + " " + ed25519(bound.key)))
    throw new BootstrapError(
      "The SSH host key differs from the enrolled production target.",
    );
  const key = join(home, "identity", "operator");
  const opts = await pinnedSshOptions(
    { host, knownHosts },
    server.ipv4,
    domain,
  );
  let env: NodeJS.ProcessEnv = baseEnv();
  let recoveredIntent: string | undefined;
  if (sealed) {
    const pinned = await accountPin(root);
    const bindingFile = join(home, "cloudflare-binding.json");
    const boundAccount = (await exists(bindingFile))
      ? z
          .object({
            account_id: z.string().regex(/^[a-f0-9]{32}$/),
            zone_name: z.literal(configuration.zone_name),
          })
          .parse(JSON.parse(await privateText(bindingFile))).account_id
      : undefined;
    if (pinned && boundAccount && pinned !== boundAccount)
      throw new BootstrapError(
        "The stored Cloudflare account differs from the workspace pin.",
      );
    const account = pinned ?? boundAccount;
    if (!account)
      throw new BootstrapError(
        "The Founder Cloudflare account pin is missing.",
      );
    if (hasIntent)
      z.object({
        account: z.literal(account),
        server: z.literal(server.id),
        ssh: z.literal(domain),
      })
        .strict()
        .parse(JSON.parse(await privateText(intentFile)));
    if (!hasIntent && audited?.publicInboundClosed)
      recoveredIntent = json({ account, server: server.id, ssh: domain });
    const saved = await savedMachineAccess(
      home,
      account,
      server.id,
      ed25519(await readFile(key + ".pub", "utf8")),
    );
    env = { ...env, ...saved.env };
  }
  const target = {
    host,
    knownHosts,
    architecture: candidate.provider.architecture,
    ipv4: server.ipv4,
    project: candidate.project,
    args: [...opts, "-i", key, "-l", "fv", "--", host],
    env,
  };
  await identitySsh(
    target,
    `test "$(hostname -s)" = ${target.project} && test "$(dpkg --print-architecture)" = ${target.architecture} && sudo -n true`,
  );
  // The live firewall audit and this fresh pinned Access login establish the
  // same binding activation records when it closes public ingress.
  if (recoveredIntent) await publish(intentFile, recoveredIntent);
  return target;
}

export async function identitySsh(
  host: { args: string[]; env: NodeJS.ProcessEnv },
  command: string,
  input?: string | Readable,
  timeoutMs = 600_000,
  output?: Writable,
): Promise<string> {
  const child = spawn("ssh", [...host.args, command], {
    env: host.env,
    stdio: ["pipe", "pipe", "ignore"],
    timeout: timeoutMs,
  });
  const bytes: Buffer[] = [];
  let length = 0;
  if (!output)
    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > 2 * 1024 * 1024) child.kill();
      else bytes.push(chunk);
    });
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 && length <= 2 * 1024 * 1024
        ? resolve()
        : reject(new Error("SSH failed")),
    );
  });
  try {
    await Promise.all([
      done,
      output ? pipeline(child.stdout, output) : undefined,
      pipeline(
        typeof input === "string"
          ? Readable.from([input])
          : (input ?? Readable.from([])),
        child.stdin,
      ),
    ]);
  } catch {
    child.kill();
    throw new BootstrapError("A pinned identity-host SSH operation failed.");
  }
  return Buffer.concat(bytes).toString("utf8").trim();
}
