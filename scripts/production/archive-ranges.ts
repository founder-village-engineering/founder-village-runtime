import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

const chunkSize = 2 * 1024 * 1024;
const tarRecord = 512;

type Range = { offset: number; length: number; sourceOffset?: number };

function paddedBody(header: Buffer, available: number) {
  const field = header.subarray(124, 136);
  let size: number;
  if (field[0] === 0x80) {
    // GNU tar uses big-endian base-256 for sizes above the octal limit.
    size = 0;
    for (const byte of field.subarray(1)) size = size * 256 + byte;
  } else {
    const octal = field
      .toString("ascii")
      .replace(/[\0 ]+$/, "")
      .trimStart();
    if (!/^[0-7]+$/.test(octal)) return undefined;
    size = Number.parseInt(octal, 8);
  }
  const padded = Math.ceil(size / tarRecord) * tarRecord;
  return Number.isSafeInteger(padded) && padded <= available
    ? padded
    : undefined;
}

async function* blocks(path: string, tar: boolean) {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    if (!Number.isSafeInteger(size))
      throw new Error("Unsupported archive size.");
    const buffer = Buffer.allocUnsafe(chunkSize);
    let offset = 0;
    async function read(length: number) {
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await file.read(
          buffer,
          filled,
          length - filled,
          offset + filled,
        );
        if (!bytesRead)
          throw new Error("Release artifact changed during planning.");
        filled += bytesRead;
      }
      return buffer.subarray(0, length);
    }
    const block = (data: Buffer) => ({
      offset,
      length: data.length,
      hash: createHash("sha256").update(data).digest("hex"),
    });
    while (offset < size) {
      let remaining = size - offset;
      if (tar && remaining >= tarRecord) {
        const header = await read(tarRecord);
        const body = paddedBody(header, remaining - tarRecord);
        if (body === undefined) {
          // Preserve the trailer or an unfamiliar archive format byte for byte.
          tar = false;
        } else {
          yield block(header);
          offset += tarRecord;
          remaining = body;
        }
      }
      while (remaining) {
        const length = Math.min(remaining, chunkSize);
        yield block(await read(length));
        offset += length;
        remaining -= length;
      }
    }
  } finally {
    await file.close();
  }
}

/** Match exact bytes from the verified basis, even when tar members move. */
export async function planArchiveRanges(
  current: string,
  previous: string,
  tar: boolean,
) {
  const byHash = new Map<string, number>();
  const byOffset = new Map<number, string>();
  for await (const block of blocks(previous, tar)) {
    byHash.set(block.hash, block.offset);
    byOffset.set(block.offset, block.hash);
  }
  const ranges: Range[] = [];
  let size = 0;
  for await (const block of blocks(current, tar)) {
    size += block.length;
    const last = ranges.at(-1);
    if (
      last?.sourceOffset !== undefined &&
      byOffset.get(last.sourceOffset + last.length) === block.hash
    ) {
      last.length += block.length;
      continue;
    }
    const sourceOffset =
      byOffset.get(block.offset) === block.hash
        ? block.offset
        : byHash.get(block.hash);
    if (sourceOffset !== undefined) {
      ranges.push({ offset: block.offset, length: block.length, sourceOffset });
      continue;
    }
    const joined =
      last && last.sourceOffset === undefined
        ? Math.min(chunkSize - last.length, block.length)
        : 0;
    if (last) last.length += joined;
    if (joined < block.length)
      ranges.push({
        offset: block.offset + joined,
        length: block.length - joined,
      });
  }
  return { size, ranges };
}
