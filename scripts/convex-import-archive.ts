import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { Doc, ImportError, sourceTables } from "./convex-import-mapping.ts";

const exec = promisify(execFile);
export const sourceId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const document = z.looseObject({ _id: sourceId, _creationTime: z.number() });
const storage = z.object({
  _id: sourceId,
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
  contentType: z.string().min(1).nullish(),
});
export type File = z.infer<typeof storage> & { member: string };

export async function readConvexArchive<T>(
  path: string,
  run: (snapshot: {
    digest: string;
    docs: Map<string, Doc[]>;
    files: File[];
    readObject: (file: File) => Promise<Buffer>;
    verifyUnchanged: () => Promise<void>;
  }) => Promise<T>,
): Promise<T> {
  if (!path.startsWith("/") || /[\n\r]/.test(path))
    throw new ImportError("Use an absolute archive path outside Git.");
  const archivePath = await realpath(path);
  for (let dir = dirname(archivePath); ; dir = dirname(dir)) {
    try {
      const git = await open(
        `${dir}/.git`,
        constants.O_RDONLY | constants.O_NONBLOCK,
      );
      await git.close();
      throw new ImportError("Keep Convex exports outside Git.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (dir === dirname(dir)) break;
  }
  const archive = await open(
    archivePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await archive.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.mode & 0o077 ||
      info.uid !== process.getuid?.()
    )
      throw new ImportError("The export must be an owner-only regular file.");
    const installed = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const listed = await installed.stat();
      if (listed.ino !== info.ino || listed.dev !== info.dev)
        throw new ImportError("Archive path changed.");
    } finally {
      await installed.close();
    }
    const hash = createHash("sha256");
    for await (const chunk of archive.createReadStream({
      autoClose: false,
      start: 0,
    }))
      hash.update(chunk);
    const digest = hash.digest("hex");
    // unzip's filename arguments are patterns, so only pass validated members.
    // On Linux the descriptor path also prevents a renamed path changing input.
    const input = `/proc/${process.pid}/fd/${archive.fd}`;
    async function unzip(args: string[], limit: number) {
      try {
        return (
          await exec("unzip", args, { encoding: "buffer", maxBuffer: limit })
        ).stdout;
      } catch {
        throw new ImportError(
          "Could not read the Convex ZIP (requires Info-ZIP unzip).",
        );
      }
    }
    const names = (await unzip(["-Z1", input], 64 * 1024 ** 2))
      .toString("utf8")
      .trimEnd()
      .split("\n");
    const entries = new Set(names);
    if (entries.size !== names.length)
      throw new ImportError("The Convex ZIP contains duplicate entries.");
    const known = new Set(sourceTables);
    const objects = new Map<string, string>();
    for (const name of names) {
      if (["README.md", "_tables/", "_tables/documents.jsonl"].includes(name))
        continue;
      const table = name.split("/")[0]!;
      if (!known.has(table))
        throw new ImportError(
          "The export contains an unmapped table or component.",
        );
      if (
        [
          `${table}/`,
          `${table}/documents.jsonl`,
          `${table}/generated_schema.jsonl`,
        ].includes(name)
      )
        continue;
      const blob =
        /^_storage\/([A-Za-z0-9_-]{1,128})(?:\.[a-zA-Z0-9.+_-]+)?$/.exec(name);
      if (!blob || objects.has(blob[1]!))
        throw new ImportError("The export contains an unexpected ZIP member.");
      objects.set(blob[1]!, name);
    }
    if (!entries.has("users/documents.jsonl"))
      throw new ImportError(
        "The export does not contain the Platform users table.",
      );
    const docs = new Map<string, Doc[]>();
    for (const table of sourceTables) {
      const entry = `${table}/documents.jsonl`;
      const rows: Doc[] = [];
      if (entries.has(entry)) {
        const ids = new Set<string>();
        const lines = (await unzip(["-p", input, entry], 256 * 1024 ** 2))
          .toString("utf8")
          .split("\n");
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const doc = document.parse(JSON.parse(line));
            if (ids.has(doc._id)) throw new Error();
            ids.add(doc._id);
            rows.push(doc);
          } catch {
            throw new ImportError(`Invalid or duplicate document in ${table}.`);
          }
        }
      }
      docs.set(table, rows);
    }
    const files = docs.get("_storage")!.map((doc) => {
      const parsed = storage.safeParse(doc);
      const member = objects.get(doc._id);
      if (!parsed.success || !member)
        throw new ImportError(
          "Missing or invalid _storage entry. Export with --include-file-storage.",
        );
      objects.delete(doc._id);
      return { ...parsed.data, member };
    });
    if (objects.size)
      throw new ImportError(
        "The export contains files without _storage metadata.",
      );
    return await run({
      digest,
      docs,
      files,
      async readObject(file) {
        const body = await unzip(
          ["-p", input, file.member],
          Math.max(1, file.size),
        );
        if (
          body.length !== file.size ||
          createHash("sha256").update(body).digest("base64") !== file.sha256
        )
          throw new ImportError(
            "An exported object does not match its metadata.",
          );
        return body;
      },
      async verifyUnchanged() {
        const current = await archive.stat();
        if (
          current.size !== info.size ||
          current.mtimeMs !== info.mtimeMs ||
          current.ctimeMs !== info.ctimeMs
        )
          throw new ImportError("The input archive changed while reading.");
      },
    });
  } finally {
    await archive.close();
  }
}
