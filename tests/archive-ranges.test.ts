import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { planArchiveRanges } from "../scripts/production/archive-ranges.ts";

test("reconstructs reordered tar members and sends bounded ranges of the changed layer", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "fv-range-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const unit = 2 * 1024 * 1024;
  const layer = Buffer.concat(
    [1, 2, 3, 4].map((byte) => Buffer.alloc(unit, byte)),
  );
  await writeFile(join(dir, "layer"), layer);
  await writeFile(join(dir, "manifest"), "synthetic manifest");
  await writeFile(join(dir, "assets"), Buffer.alloc(65_536, 17));
  const archive = (name: string, entries: string[]) =>
    promisify(execFile)("tar", ["-cf", join(dir, name), "-C", dir, ...entries]);
  await archive("previous.tar", ["manifest", "layer", "assets"]);
  layer.fill(55, unit, 3 * unit);
  await writeFile(join(dir, "layer"), layer);
  await archive("current.tar", ["assets", "layer", "manifest"]);
  const previous = join(dir, "previous.tar"),
    current = join(dir, "current.tar");
  const plan = await planArchiveRanges(current, previous, true);
  const oldBytes = await readFile(previous),
    newBytes = await readFile(current);
  const proof = createHash("sha256");
  let offset = 0,
    literal = 0,
    moved = 0;
  for (const range of plan.ranges) {
    assert.equal(range.offset, offset);
    assert(range.length > 0);
    if (range.sourceOffset === undefined) {
      assert(range.length <= unit);
      proof.update(newBytes.subarray(offset, offset + range.length));
      literal += range.length;
    } else {
      proof.update(
        oldBytes.subarray(
          range.sourceOffset,
          range.sourceOffset + range.length,
        ),
      );
      if (offset !== range.sourceOffset) moved += range.length;
    }
    offset += range.length;
  }
  assert.equal(offset, newBytes.length);
  assert.equal(plan.size, offset);
  assert.equal(
    proof.digest("hex"),
    createHash("sha256").update(newBytes).digest("hex"),
  );
  assert(literal >= 2 * unit && literal < 2 * unit + 64 * 1024);
  assert(moved >= 2 * unit);
});
