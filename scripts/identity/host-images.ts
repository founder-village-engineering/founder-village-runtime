import { createReadStream } from "node:fs";
import { mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { hashFile } from "../local-release.ts";
import {
  digest,
  exists,
  privateDirectory,
  privateText,
  publish,
  run,
  runQuiet,
} from "../production/workstation.ts";
import { identityHost, identitySsh } from "./ssh.ts";

export async function identityImages(
  root: string,
  home: string,
  host: Awaited<ReturnType<typeof identityHost>>,
) {
  const dir = join(home, "keycloak-images");
  await privateDirectory(dir);
  const pin = z
    .string()
    .regex(/^[a-z0-9][A-Za-z0-9.:/_-]+@sha256:[a-f0-9]{64}$/);
  const pins = z
    .object({ keycloak: pin, postgres: pin, node: pin })
    .parse(
      JSON.parse(await readFile(join(root, "config/images.lock.json"), "utf8")),
    );
  const dockerfile = join(root, "infra/keycloak/Keycloak.Dockerfile");
  const walletDockerfile = join(root, "infra/keycloak/Wallet.Dockerfile");
  const walletInputs = [
    "package.json",
    "package-lock.json",
    "services/admin-web/package.json",
    "infra/keycloak/Wallet.Dockerfile",
  ];
  for (const dir of ["services/wallet-identity", "packages/keycloak"]) {
    const files = (await readdir(join(root, dir)))
      .filter((file) => file.endsWith(".ts"))
      .sort();
    walletInputs.push(...files.map((file) => join(dir, file)));
  }
  const version = digest(
    JSON.stringify([
      host.architecture,
      pins,
      await readFile(dockerfile, "utf8"),
      await Promise.all(walletInputs.map((path) => hashFile(join(root, path)))),
    ]),
  ).slice(0, 24);
  const output = join(dir, version);
  const kc = "fv-identity-keycloak:" + version,
    pg = "fv-identity-postgres:" + version,
    wallet = "fv-identity-wallet:" + version;
  if (!(await exists(output))) {
    const temp = await mkdtemp(join(dir, ".build-"));
    try {
      const platform = "linux/" + host.architecture;
      await runQuiet(
        "docker",
        [
          "buildx",
          "build",
          "--platform",
          platform,
          "--provenance=false",
          "--load",
          "--build-arg",
          "KEYCLOAK_IMAGE=" + pins.keycloak,
          "-t",
          kc,
          "-f",
          dockerfile,
          join(root, "infra/keycloak"),
        ],
        {},
        1800000,
      );
      await runQuiet(
        "docker",
        ["pull", "--platform", platform, pins.postgres],
        {},
        900000,
      );
      await run("docker", ["tag", pins.postgres, pg]);
      await runQuiet(
        "docker",
        [
          "buildx",
          "build",
          "--platform",
          platform,
          "--provenance=false",
          "--load",
          "--build-arg",
          "NODE_IMAGE=" + pins.node,
          "-t",
          wallet,
          "-f",
          walletDockerfile,
          root,
        ],
        {},
        1_800_000,
      );
      const inspect = (tag: string) =>
        run("docker", [
          "image",
          "inspect",
          "--platform",
          platform,
          "--format",
          "{{.Os}}/{{.Architecture}} {{.Id}}",
          tag,
        ]);
      const imageId = async (tag: string) =>
        z
          .string()
          .regex(/^sha256:[0-9a-f]{64}$/)
          .parse((await inspect(tag)).split(" ").at(1));
      const ids = {
        keycloak: await imageId(kc),
        postgres: await imageId(pg),
        wallet: await imageId(wallet),
      };
      await runQuiet(
        "docker",
        [
          "save",
          "--platform",
          platform,
          "-o",
          join(temp, "images.tar"),
          kc,
          pg,
          wallet,
        ],
        {},
        1200000,
      );
      const manifest =
        JSON.stringify({
          type: "fv-identity-images-v2",
          version,
          platform,
          ids,
          sha256: await hashFile(join(temp, "images.tar")),
        }) + "\n";
      await publish(join(temp, "manifest"), manifest);
      await run("ssh-keygen", [
        "-Y",
        "sign",
        "-f",
        join(home, "identity/release"),
        "-n",
        "fv-release-v3",
        join(temp, "manifest"),
      ]);
      await rename(temp, output);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  const manifest = await privateText(join(output, "manifest"));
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
      join(output, "manifest.sig"),
    ],
    {},
    manifest,
  );
  const id = z.string().regex(/^sha256:[a-f0-9]{64}$/);
  const meta = z
    .object({
      type: z.literal("fv-identity-images-v2"),
      version: z.literal(version),
      platform: z.literal("linux/" + host.architecture),
      ids: z.object({ keycloak: id, postgres: id, wallet: id }),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .parse(JSON.parse(manifest));
  if ((await hashFile(join(output, "images.tar"))) !== meta.sha256)
    throw new Error("Identity image archive checksum failed");
  const verifyImages = [
    "set -euo pipefail",
    ...Object.entries({ keycloak: kc, postgres: pg, wallet }).map(
      ([kind, tag]) =>
        `test "$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Id}}' ${tag})" = "${meta.platform} ${meta.ids[kind as keyof typeof meta.ids]}"`,
    ),
  ].join("\n");
  const result = { kc, pg, wallet, ids: meta.ids };
  try {
    await identitySsh(host, "sudo -n bash -s", verifyImages);
    return result;
  } catch {
    // A missing tag or image is reconciled only from the signed workstation archive.
  }
  const input = await identitySsh(
    host,
    "sudo -n mktemp -d /opt/.fv-identity-images.XXXXXXXX",
  );
  if (!/^\/opt\/\.fv-identity-images\.[a-zA-Z0-9]{8}$/.test(input))
    throw new Error("Unsafe image staging path");
  try {
    for (const file of ["manifest", "manifest.sig", "images.tar"])
      await identitySsh(
        host,
        "sudo -n tee " + input + "/" + file + " >/dev/null",
        createReadStream(join(output, file)),
        1800000,
      );
    const cmd = [
      "set -euo pipefail",
      "cd " + input,
      "ssh-keygen -Y verify -f /etc/fv/release.allowed_signers -I founder-village-release -n fv-release-v3 -s manifest.sig <manifest >/dev/null",
      "echo '" + digest(manifest) + "  manifest' | sha256sum -c --status",
      "echo '" + meta.sha256 + "  images.tar' | sha256sum -c --status",
      "docker load -i images.tar >/dev/null",
      verifyImages,
    ].join("\n");
    await identitySsh(host, "sudo -n bash -s", cmd);
  } finally {
    await identitySsh(host, "sudo -n rm -rf -- " + input);
  }
  return result;
}
