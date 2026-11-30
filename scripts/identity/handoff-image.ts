import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { verifySavedImages } from "../local-release.ts";
import { run, runQuiet } from "../production/workstation.ts";
import { identitySsh, type identityHost } from "./ssh.ts";

// Fresh hosts receive only the missing Caddy image in the signed identity
// bundle. Existing hosts can reuse the same content from a runtime release.
export async function prepareHandoffImage(
  root: string,
  temp: string,
  host: Awaited<ReturnType<typeof identityHost>>,
) {
  const pin = z
    .string()
    .regex(/^caddy:[\w.-]+@sha256:[a-f0-9]{64}$/)
    .parse(
      JSON.parse(await readFile(join(root, "config/images.lock.json"), "utf8"))
        .caddy,
    );
  const platform = "linux/" + host.architecture;
  const inspect = () =>
    run("docker", [
      "image",
      "inspect",
      "--platform",
      platform,
      "--format",
      "{{.Os}}/{{.Architecture}} {{.Id}}",
      pin,
    ]);
  const attributes = await inspect().catch(async () => {
    await runQuiet(
      "docker",
      ["pull", "--platform", platform, pin],
      {},
      600_000,
    );
    return inspect();
  });
  const [, engineId] = z
    .tuple([z.literal(platform), z.string().regex(/^sha256:[a-f0-9]{64}$/)])
    .parse(attributes.split(" "));
  const tag = "fv-identity-handoff:" + engineId.slice(7);
  const file = join(temp, "handoff-image.tar");
  await run("docker", ["tag", pin, tag]);
  await runQuiet(
    "docker",
    ["save", "--platform", platform, "-o", file, tag],
    {},
    600_000,
  );
  const image = verifySavedImages(
    file,
    { caddy: { tag, engineId } },
    host.architecture,
    "",
  ).caddy;
  // Classic and containerd stores can identify one image by its config or
  // manifest digest. Compare both to the verified architecture-specific OCI.
  const matches = [
    `matches() { case "$(docker image inspect --platform ${platform} --format '{{.Os}}/{{.Architecture}} {{.Id}}' "$1" 2>/dev/null)" in`,
    `  '${platform} ${image.id}'|'${platform} ${image.manifestId}') return 0;; *) return 1;; esac; }`,
  ].join("\n");
  const source = await identitySsh(
    host,
    "sudo -n bash -s",
    [
      "set -euo pipefail",
      matches,
      `if docker image inspect ${tag} >/dev/null 2>&1; then matches ${tag}; echo ${tag}; exit; fi`,
      `for ref in $(docker image ls --filter reference='fv-caddy:*' --format '{{.Repository}}:{{.Tag}}'); do if matches "$ref"; then echo "$ref"; exit; fi; done`,
      "echo missing",
    ].join("\n"),
  );
  if (
    source !== "missing" &&
    source !== tag &&
    !/^fv-caddy:[A-Za-z0-9_.-]+$/.test(source)
  )
    throw new Error("Unexpected handoff source image.");
  const install = [
    matches,
    `if ! docker image inspect ${tag} >/dev/null 2>&1; then`,
    source === "missing"
      ? "  docker load -i handoff-image.tar >/dev/null"
      : `  matches ${source}; docker tag ${source} ${tag}`,
    "fi",
    `matches ${tag}`,
  ].join("\n");
  return { tag, archive: source === "missing" ? file : undefined, install };
}
