import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import { planArchiveRanges } from "./archive-ranges.ts";

type Remote = (command: string, input?: Readable | Buffer) => Promise<string>;
type Chunk = { file: string; offset: number; length: number; hash: string };
type Artifact = {
  name: string;
  file: string;
  previous: string;
  sha256: string;
};

async function readChunk(file: string, offset: number, length: number) {
  const fd = await open(file, "r");
  try {
    const data = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const result = await fd.read(data, read, length - read, offset + read);
      if (!result.bytesRead) throw new Error("Incomplete release artifact");
      read += result.bytesRead;
    }
    return data;
  } finally {
    await fd.close();
  }
}

function batches<T>(values: T[], count: number) {
  const result: T[][] = [];
  for (let i = 0; i < values.length; i += count)
    result.push(values.slice(i, i + count));
  return result;
}

// Only create data inside the private scratch and unique bootstrap directories.
// The signed basis archive is opened for reading by the fixed guest commands.
export async function parallelArchiveUpload(options: {
  remote: Remote;
  artifacts: Artifact[];
  basisRevision: string;
  manifestHash: string;
  temporary: string;
}) {
  const { remote, artifacts, basisRevision, manifestHash, temporary } = options;
  if (
    !/^[a-f0-9]{40}$/.test(basisRevision) ||
    !/^[a-f0-9]{64}$/.test(manifestHash) ||
    !/^\/opt\/\.fv-bootstrap\.[a-zA-Z0-9]{10}$/.test(temporary)
  )
    throw new Error("Invalid private transfer target");
  const scratch = "/opt/.fv-ranges-" + manifestHash;
  const enter = `set -euo pipefail; umask 077
test ! -L ${scratch}; cd ${scratch}; test "$(stat -c %u:%a .)" = 0:700
exec 8<.; flock -s 8`;
  const chunks = new Map<string, Chunk>();
  const recipes = [];
  for (const artifact of artifacts) {
    if (
      !/^(fv|image\.tar|runtime\.tar|source\.tar|sbom\.cdx\.json)$/.test(
        artifact.name,
      ) ||
      !/^[a-f0-9]{64}$/.test(artifact.sha256)
    )
      throw new Error("Invalid release artifact");
    const { ranges } = await planArchiveRanges(
      artifact.file,
      artifact.previous,
      artifact.name.endsWith(".tar"),
    );
    const lines = [];
    for (const range of ranges) {
      if (range.sourceOffset !== undefined) {
        lines.push(`basis ${range.sourceOffset} ${range.length}`);
      } else {
        const data = await readChunk(artifact.file, range.offset, range.length);
        const hash = createHash("sha256").update(data).digest("hex");
        chunks.set(hash, {
          file: artifact.file,
          offset: range.offset,
          length: range.length,
          hash,
        });
        lines.push(`chunk ${hash} ${range.length}`);
      }
    }
    recipes.push({ artifact, input: Buffer.from(lines.join("\n") + "\n") });
  }
  await remote(`set -eu; umask 077; test ! -L ${scratch}; mkdir -p -m 0700 ${scratch}
test "$(stat -c %u:%a ${scratch})" = 0:700`);
  const keys = [...chunks.keys()];
  // A retry verifies persisted chunks and transmits only the missing ones.
  for (let attempt = 0; ; attempt++) {
    const ready = new Set<string>();
    for (const group of batches(keys, 256)) {
      const result = await remote(`${enter}
for h in ${group.join(" ")}; do
  if [[ -e "$h" || -L "$h" ]]; then
    [[ ! -L "$h" && -f "$h" && $(stat -c %u "$h") == 0 ]]
    echo "$h  $h" | sha256sum --check --status
    echo "$h"
  fi
done`);
      for (const key of result.split("\n")) ready.add(key);
    }
    const pending = [...chunks.values()].filter((c) => !ready.has(c.hash));
    if (!pending.length) break;
    if (attempt === 3)
      throw new Error("Private transfer interrupted; rerun to resume");
    // Balance literal bytes across six independent pinned SSH connections.
    const lanes = Array.from({ length: Math.min(6, pending.length) }, () => ({
      size: 0,
      chunks: [] as Chunk[],
    }));
    for (const chunk of pending.sort((a, b) => b.length - a.length)) {
      const lane = lanes.reduce((a, b) => (a.size <= b.size ? a : b));
      lane.size += chunk.length;
      lane.chunks.push(chunk);
    }
    const uploads = await Promise.allSettled(
      lanes.map(async (lane) => {
        for (const group of batches(lane.chunks, 128)) {
          async function* payload() {
            for (const c of group)
              yield await readChunk(c.file, c.offset, c.length);
          }
          await remote(
            `${enter}
tmp=$(mktemp .range.XXXXXXXX); trap 'rm -f -- "$tmp"' EXIT
set -- ${group.map((c) => c.hash + " " + c.length).join(" ")}
while (( $# )); do
  h=$1; n=$2; shift 2
  dd bs=64K iflag=fullblock,count_bytes count="$n" of="$tmp" status=none
  test "$(stat -c %s "$tmp")" = "$n"
  echo "$h  $tmp" | sha256sum --check --status
  if ! ln -- "$tmp" "$h" 2>/dev/null; then
    [[ ! -L "$h" && -f "$h" && $(stat -c %u "$h") == 0 ]]
    echo "$h  $h" | sha256sum --check --status
  fi
  rm -- "$tmp"; tmp=$(mktemp .range.XXXXXXXX)
done`,
            Readable.from(payload()),
          );
        }
      }),
    );
    if (uploads.every((result) => result.status === "fulfilled")) break;
  }
  for (const { artifact, input } of recipes) {
    const source = "/opt/.fv-staged-" + basisRevision + "/" + artifact.name;
    const output = temporary + "/" + artifact.name;
    await remote(
      `${enter}
while read -r kind off len; do
  if [[ "$kind" == basis ]]; then
    dd if=${source} bs=1M iflag=skip_bytes,count_bytes skip="$off" count="$len" status=none
  else
    [[ "$kind" == chunk && "$off" =~ ^[a-f0-9]{64}$ && ! -L "$off" && -f "$off" ]]
    cat -- "$off"
  fi
done > ${output}
echo '${artifact.sha256}  ${output}' | sha256sum --check --status`,
      input,
    );
  }
  return async () => {
    // Keep the directory inode as the shared lock target for concurrent retries.
    for (const group of batches(keys, 256))
      await remote(`${enter}
flock -x 8
rm -f -- ${group.join(" ")}`);
  };
}
