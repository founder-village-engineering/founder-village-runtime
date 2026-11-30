import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  rm,
  readFile,
  writeFile,
  chmod,
  symlink,
  realpath,
  lstat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const entry = fileURLToPath(
  new URL("../scripts/remote-bootstrap.ts", import.meta.url),
);
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");

test("bootstrap authenticates independent signer and console pins before sending only verified runtime artifacts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "fv-ssh-bootstrap-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  for (const dir of ["bin", "bundle", "received", "infra/templates"])
    await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, "bin/fv"), '#!/bin/sh\n[ "$3" = validate ]\n', {
    mode: 0o700,
  });
  await writeFile(
    join(root, "infra/templates/install-release.sh"),
    "fixture installer\n",
  );
  // This stub records transfers locally. No network connection is possible.
  await writeFile(
    join(root, "bin/ssh"),
    [
      "#!/bin/sh",
      "set -eu",
      "for arg do command=$arg; done",
      'printf "%s\\n" "$*" >> "$SYNTHETIC_ROOT/calls"',
      'kind=other; case "$command" in *"bundle-verify-upload"*"mv -T "*) kind=publish;; *"bundle-verify-upload"*) kind=readback;; *"cat > /opt/.fv-bootstrap."*) kind=upload;; esac',
      'opts=; prev=; socket=; for arg do case "$arg" in "sudo -n "*) break;; esac; if test "$prev" = -S; then socket=$arg; fi; opts="$opts $arg"; prev=$arg; done',
      'if test -n "$socket" && test "$socket" != none; then dir=${socket%/*}; test ! -L "$dir"; test "$(ls -ld "$dir" | cut -c1-10)" = drwx------; fi',
      'printf "%s\\t%s\\n" "$kind" "$opts" >> "$SYNTHETIC_ROOT/channels"',
      'case "$command" in',
      '*"echo ready"*) if test -f "$SYNTHETIC_ROOT/resume"; then echo ready; else echo unavailable; fi;;',
      '*"cp --reflink=auto -- image.tar"*) test ! -f "$SYNTHETIC_ROOT/refuse-resume-hash";;',
      '*"echo staged"*) if test -f "$SYNTHETIC_ROOT/cached"; then echo staged; else echo absent; fi;;',
      '*"bundle-verify-upload"*"mv -T "*) touch "$SYNTHETIC_ROOT/cached";;',
      '*"bundle-verify-upload"*) test ! -f "$SYNTHETIC_ROOT/refuse-cache"; shasum -a 256 "$SYNTHETIC_ROOT/bundle/source-manifest.json" | cut -d" " -f1;;',
      "*mktemp*) echo /opt/.fv-bootstrap.ABCDEFGHIJ;;",
      "*'cat > /opt/.fv-bootstrap.'*) name=$(printf '%s' \"$command\" | sed -E 's@.*ABCDEFGHIJ/([A-Za-z0-9.-]+).*@\\1@'); cat > \"$SYNTHETIC_ROOT/received/$name\";;",
      "*) cat >/dev/null;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  await writeFile(
    join(root, "bin/rsync"),
    [
      "#!/bin/sh",
      "set -eu",
      'for arg do test "$arg" != --version || exit 0; done',
      'printf "%s\\n" "$*" >> "$SYNTHETIC_ROOT/rsync-calls"',
      'test -f "$SYNTHETIC_ROOT/retry" || exit 30',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  const key = join(root, "operator"),
    signers = join(root, "signers"),
    kh = join(root, "known_hosts");
  await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
  const publicKey = (await readFile(key + ".pub", "utf8"))
    .trim()
    .split(" ")
    .slice(0, 2)
    .join(" ");
  const host = "192.0.2.9";
  await writeFile(
    signers,
    'founder-village-release namespaces="fv-release-v3" ' + publicKey + "\n",
    { mode: 0o600 },
  );
  await writeFile(kh, host + " " + publicKey + "\n", { mode: 0o600 });
  const project = join(root, "project.json");
  await writeFile(
    project,
    JSON.stringify({
      project: "fv-fixture",
      environment: "staging",
      cloudflare: { ssh_domain: "ssh.example.test" },
      provider: {
        architecture: "amd64",
        image: "ubuntu-24.04",
        existing_server: { ipv4: host },
      },
    }),
    { mode: 0o600 },
  );
  const bundle = join(root, "bundle"),
    manifest = join(bundle, "source-manifest.json");
  const elf = Buffer.alloc(64);
  elf.writeUInt32BE(0x7f454c46, 0);
  elf[4] = 2;
  elf[5] = 1;
  elf[6] = 1;
  elf.writeUInt16LE(3, 16);
  elf.writeUInt16LE(62, 18);
  const artifacts: Record<string, Buffer> = {
    fv: elf,
    "source.tar": Buffer.from("source"),
    "runtime.tar": Buffer.from("runtime"),
    "image.tar": Buffer.alloc(4 * 1024 * 1024, 17),
    "sbom.cdx.json": Buffer.from("sbom"),
  };
  for (const [name, data] of Object.entries(artifacts))
    await writeFile(join(bundle, name), data);
  await writeFile(join(bundle, "build-source.tar"), "workstation-only");
  const release = {
    version: 3,
    distribution: "workstation",
    architecture: "amd64",
    revision: "a".repeat(40),
    sourceKind: "git-commit",
    checkoutRevision: "a".repeat(40),
    sourceSha256: hash(artifacts["source.tar"]!),
    binarySha256: hash(elf),
    imageArchiveSha256: hash(artifacts["image.tar"]!),
    runtimeArchiveSha256: hash(artifacts["runtime.tar"]!),
    sbomSha256: hash(artifacts["sbom.cdx.json"]!),
  };
  await writeFile(manifest, JSON.stringify(release));
  await run("ssh-keygen", [
    "-Y",
    "sign",
    "-f",
    key,
    "-n",
    "fv-release-v3",
    manifest,
  ]);
  const options = {
    host,
    identityFile: key,
    knownHosts: kh,
    config: project,
    allowedSigners: signers,
    releaseDirectory: bundle,
  };
  const config = join(root, "bootstrap.json");
  async function invoke(
    overrides: Partial<typeof options> & {
      stageRevision?: string;
      parallelStage?: { basis?: { revision: string; manifestSha256: string } };
    } = {},
  ) {
    await writeFile(config, JSON.stringify({ ...options, ...overrides }), {
      mode: 0o600,
    });
    return run(process.execPath, [entry, config], {
      cwd: root,
      env: {
        PATH: join(root, "bin") + ":" + process.env.PATH,
        SYNTHETIC_ROOT: root,
      },
    });
  }
  await invoke();
  for (const [name, data] of Object.entries(artifacts))
    assert.deepEqual(await readFile(join(root, "received", name)), data);
  await assert.rejects(readFile(join(root, "received", "build-source.tar")));
  const success = await readFile(join(root, "calls"), "utf8");
  for (const guard of [
    "StrictHostKeyChecking=yes",
    "HostKeyAlgorithms=ssh-ed25519",
    "BatchMode=yes",
    "sha256sum --check --status",
    "/etc/fv/release.allowed_signers",
    "release stage",
    "host apply",
  ])
    assert.ok(success.includes(guard), guard);
  async function refused(f: () => Promise<unknown>) {
    await assert.rejects(f);
    assert.equal(
      await readFile(join(root, "calls"), "utf8"),
      success,
      "no SSH permitted before the failed trust check",
    );
  }
  await refused(() => invoke({ host: "192.0.2.10" }));
  await writeFile(kh, "* " + publicKey + "\n");
  await refused(() => invoke());
  await writeFile(kh, host + " " + publicKey + "\n");
  const embedded = join(bundle, "signers");
  await writeFile(embedded, await readFile(signers), { mode: 0o600 });
  await refused(() => invoke({ allowedSigners: embedded }));
  await chmod(signers, 0o666);
  await refused(() => invoke());
  await chmod(signers, 0o600);
  await writeFile(join(bundle, "image.tar"), "incorrect");
  await refused(() => invoke());
  await writeFile(join(bundle, "image.tar"), artifacts["image.tar"]!);
  await writeFile(
    manifest,
    JSON.stringify({ ...release, architecture: "arm64" }),
  );
  await refused(() => invoke());
  await writeFile(manifest, JSON.stringify(release));
  const production = JSON.parse(await readFile(project, "utf8"));
  production.environment = "production";
  await writeFile(project, JSON.stringify(production));
  await writeFile(join(root, "calls"), "");
  await rm(join(root, "received/runtime.json"));
  const staged = { stageRevision: release.revision };
  const result = JSON.parse((await invoke(staged)).stdout);
  assert.deepEqual(result, {
    revision: release.revision,
    architecture: "amd64",
    manifestSha256: hash(await readFile(manifest)),
  });
  await assert.rejects(readFile(join(root, "received/runtime.json")));
  const initial = await readFile(join(root, "calls"), "utf8");
  assert(initial.includes("mv -T") && initial.includes("flock -x"));
  assert(!initial.includes("ControlMaster=auto"));
  assert(!/host apply|systemctl|release stage|runtime\.json/.test(initial));
  assert(
    initial.indexOf("sha256sum --check --status") <
      initial.indexOf("./fv bundle-verify-upload"),
  );
  assert(
    initial.indexOf("ssh-keygen -Y verify") <
      initial.indexOf("./fv bundle-verify-upload"),
  );
  await writeFile(join(root, "calls"), "");
  await invoke(staged);
  const repeated = await readFile(join(root, "calls"), "utf8");
  assert(
    repeated.includes("bundle-verify-upload") &&
      !repeated.includes("cat > /opt/"),
  );
  await writeFile(
    kh,
    host + " " + publicKey + "\nssh.example.test " + publicKey + "\n",
  );
  for (const mode of [{}, { parallelStage: {} }]) {
    await writeFile(join(root, "calls"), "");
    const routed = await invoke({
      ...staged,
      ...mode,
      host: "ssh.example.test",
    });
    assert.equal(JSON.parse(routed.stdout).revision, release.revision);
    const captured = await readFile(join(root, "calls"), "utf8");
    assert(
      captured.includes("ProxyCommand=cloudflared access ssh --hostname %h"),
    );
    assert(captured.includes("-l fv ssh.example.test"));
    assert(!captured.includes("ControlMaster=auto"));
    assert(
      captured.includes("-S none") && captured.includes("ControlMaster=no"),
    );
    await assert.rejects(
      invoke({ ...staged, ...mode, host: "unbound.example.test" }),
    );
    assert.equal(await readFile(join(root, "calls"), "utf8"), captured);
  }
  for (const failReadback of [false, true]) {
    await rm(join(root, "cached"));
    await writeFile(join(root, "channels"), "");
    if (failReadback) {
      for (const flag of ["resume", "retry", "refuse-cache"])
        await writeFile(join(root, flag), "");
    }
    const fresh = invoke({ ...staged, host: "ssh.example.test" });
    if (failReadback) await assert.rejects(fresh, /verify the private cache/);
    else
      assert.equal(JSON.parse((await fresh).stdout).revision, release.revision);
    const channels = (await readFile(join(root, "channels"), "utf8"))
      .trim()
      .split("\n");
    const uploads = channels.filter((row) => row.startsWith("upload\t"));
    assert(uploads.length >= 6);
    const socket = uploads[0]!.match(/ -S (\S+\/fv-ssh-[^ /]+\/c)(?: |$)/)?.[1];
    assert(socket, "expected a private per-run SSH control socket");
    for (const row of uploads) {
      for (const value of [
        "-S " + socket,
        "ControlMaster=auto",
        "ControlPersist=60",
        "StrictHostKeyChecking=yes",
        "HostKeyAlgorithms=ssh-ed25519",
        'UserKnownHostsFile="' + kh + '"',
        "-i " + key,
        "ProxyCommand=cloudflared access ssh --hostname %h",
        "-l fv ssh.example.test",
      ])
        assert(row.includes(value), value);
    }
    const readbacks = channels.filter((row) => row.startsWith("readback\t"));
    assert.equal(readbacks.length, 1);
    assert(
      readbacks[0]!.includes("-S none") &&
        readbacks[0]!.includes("ControlMaster=no"),
    );
    assert(!readbacks[0]!.includes(socket));
    assert(
      channels.some(
        (row) => row.includes("-O exit") && row.includes("-S " + socket),
      ),
    );
    await assert.rejects(lstat(dirname(socket)), { code: "ENOENT" });
    if (failReadback) {
      const fallback = await readFile(join(root, "rsync-calls"), "utf8");
      assert(
        fallback.includes(socket) && fallback.includes("ControlMaster=auto"),
      );
      assert(
        fallback.includes("ControlPersist=60") &&
          fallback.includes("StrictHostKeyChecking=yes"),
      );
      for (const name of ["rsync-calls", "resume", "retry", "refuse-cache"])
        await rm(join(root, name));
    }
  }
  await writeFile(
    join(root, "refuse-cache"),
    "reject fresh guest verification",
  );
  await assert.rejects(invoke(staged));
  await rm(join(root, "refuse-cache"));
  await writeFile(join(root, "calls"), "");
  await invoke();
  const installed = await readFile(join(root, "calls"), "utf8");
  assert(
    installed.includes("cp --reflink=auto") &&
      installed.includes("/runtime.json"),
  );
  assert(!installed.includes("cat > /opt/.fv-bootstrap.ABCDEFGHIJ/image.tar"));

  await rm(join(root, "cached"));
  await writeFile(join(root, "resume"), "");
  await writeFile(join(root, "calls"), "");
  await assert.rejects(invoke(staged), /rerun to use retained progress/);
  const interrupted = await readFile(join(root, "calls"), "utf8");
  assert(
    !interrupted.includes("cat > /opt/.fv-bootstrap.ABCDEFGHIJ/image.tar"),
  );
  assert(!interrupted.includes("mv -T"));
  await writeFile(join(root, "retry"), "");
  await writeFile(join(root, "refuse-resume-hash"), "");
  await assert.rejects(
    invoke(staged),
    /authenticate the resumed release transfer/,
  );
  await assert.rejects(readFile(join(root, "cached")));
  await rm(join(root, "refuse-resume-hash"));
  const completed = JSON.parse((await invoke(staged)).stdout);
  assert.equal(completed.manifestSha256, result.manifestSha256);
  const attempts = (await readFile(join(root, "rsync-calls"), "utf8"))
    .trim()
    .split("\n");
  assert.equal(attempts.length, 3);
  assert.equal(new Set(attempts).size, 1);
  assert(attempts[0]!.includes("--timeout=300"));
  assert(attempts[0]!.includes("StrictHostKeyChecking=yes"));
  assert(
    attempts[0]!.endsWith(
      host + ":/opt/.fv-transfer-" + result.manifestSha256 + "/",
    ),
  );
  // The prior receipt is only a locator. Refuse a different signed manifest
  // before any basis bytes or upload workers are used.
  await rm(join(root, "cached"));
  await writeFile(join(root, "calls"), "");
  const previousRevision = "b".repeat(40);
  const previousDir = join(root, previousRevision + "-amd64");
  await mkdir(previousDir);
  const previousManifest = join(previousDir, "source-manifest.json");
  await writeFile(
    previousManifest,
    JSON.stringify({
      ...release,
      revision: previousRevision,
      checkoutRevision: previousRevision,
    }),
  );
  await run("ssh-keygen", [
    "-Y",
    "sign",
    "-f",
    key,
    "-n",
    "fv-release-v3",
    previousManifest,
  ]);
  await assert.rejects(
    invoke({
      ...staged,
      parallelStage: {
        basis: {
          revision: previousRevision,
          manifestSha256: result.manifestSha256,
        },
      },
    }),
    /authenticate the prior signed staging receipt/,
  );
  assert(!(await readFile(join(root, "calls"), "utf8")).includes("fv-ranges-"));
});

test("the physical active wrapper selects the stable host root and a stale wrapper refuses", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "fv-wrapper-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const wrapper = await readFile(new URL("../bin/fv", import.meta.url));
  const generation = join(root, ".fv-releases", "a".repeat(40));
  const stale = join(root, ".fv-releases", "b".repeat(40));
  for (const path of [generation, stale]) {
    await mkdir(join(path, "bin"), { recursive: true });
    await writeFile(join(path, "bin/fv"), wrapper, { mode: 0o755 });
  }
  await mkdir(join(generation, "target/release"), { recursive: true });
  await writeFile(
    join(generation, "target/release/fv"),
    '#!/bin/sh\nprintf "%s\\n" "$@"\n',
    { mode: 0o755 },
  );
  await symlink(".fv-releases/" + "a".repeat(40), join(root, ".fv-current"));
  await symlink(".fv-current/target", join(root, "target"));
  await symlink(".fv-current/bin", join(root, "bin"));
  for (const script of [join(root, "bin/fv"), join(generation, "bin/fv")]) {
    assert.equal(
      (await run(script, ["doctor"])).stdout,
      "--root\n" + root + "\ndoctor\n",
    );
  }
  await assert.rejects(
    run(join(stale, "bin/fv"), ["doctor"]),
    /outside the active runtime generation/,
  );
});
