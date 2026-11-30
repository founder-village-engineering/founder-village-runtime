import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import { parallelArchiveUpload } from "../scripts/production/archive-transfer.ts";

const run = promisify(execFile);
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const image = process.env.FV_TEST_ARCHIVE_IMAGE;

test(
  "resumes missing ranges across six upload lanes and preserves the prior release",
  { skip: !image },
  async (t) => {
    const container = (
      await run("docker", [
        "run",
        "--detach",
        "--rm",
        "--pull=never",
        "--network=none",
        "--read-only",
        "--tmpfs",
        "/opt",
        "--user",
        "0:0",
        "--entrypoint",
        "/bin/sleep",
        image!,
        "300",
      ])
    ).stdout.trim();
    t.after(() => run("docker", ["rm", "--force", container]));
    const dir = await mkdtemp(join(tmpdir(), "fv-range-upload-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    async function guest(command: string, input?: Readable | Buffer) {
      const child = run("docker", [
        "exec",
        "-i",
        container,
        "/bin/bash",
        "-c",
        command,
      ]);
      const stream =
        input instanceof Readable ? input : Readable.from(input ? [input] : []);
      const [result] = await Promise.all([
        child,
        pipeline(stream, child.child.stdin!),
      ]);
      return result.stdout.trim();
    }

    const unit = 2 * 1024 * 1024;
    const block = (n: number) => Buffer.alloc(unit, n);
    const previous = Buffer.concat([block(10), block(11)]);
    const current = Buffer.concat([10, 1, 2, 3, 4, 5, 6, 7, 8, 11].map(block));
    const basisRevision = "a".repeat(40),
      manifestHash = hash(current);
    const basis = "/opt/.fv-staged-" + basisRevision;
    const temporary = "/opt/.fv-bootstrap.ABCDEFGHIJ";
    const scratch = "/opt/.fv-ranges-" + manifestHash;
    const file = join(dir, "current"),
      before = join(dir, "previous");
    await Promise.all([writeFile(file, current), writeFile(before, previous)]);
    await guest(
      `umask 077; mkdir ${basis} ${temporary}; cat > ${basis}/fv`,
      previous,
    );

    let interrupted = true,
      active = 0,
      peak = 0,
      resumedBytes = 0;
    async function remote(command: string, input?: Readable | Buffer) {
      if (!(input instanceof Readable)) return guest(command, input);
      peak = Math.max(peak, ++active);
      async function* transmit(stream: Readable) {
        for await (const data of stream) {
          if (interrupted && data[0] === 7) {
            yield data.subarray(0, 123);
            return;
          }
          if (!interrupted) resumedBytes += data.length;
          yield data;
        }
      }
      try {
        return await guest(command, Readable.from(transmit(input)));
      } finally {
        active--;
      }
    }

    const upload = () =>
      parallelArchiveUpload({
        remote,
        temporary,
        manifestHash,
        basisRevision,
        artifacts: [
          { name: "fv", previous: before, file, sha256: hash(current) },
        ],
      });
    await assert.rejects(upload(), /rerun to resume/);
    assert.equal(peak, 6);
    assert.equal(await guest(`find ${scratch} -type f | wc -l`), "7");
    assert.equal(
      await guest(`test ! -e ${temporary}/fv && echo absent`),
      "absent",
    );
    interrupted = false;
    const cleanup = await upload();
    assert.equal(resumedBytes, unit);
    await guest(
      `printf '%s\\n' '${hash(previous)}  ${basis}/fv' '${hash(current)}  ${temporary}/fv' | sha256sum --check --status`,
    );
    await cleanup();
    assert.equal(await guest(`find ${scratch} -type f | wc -l`), "0");
  },
);
