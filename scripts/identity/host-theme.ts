import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { digest } from "../production/workstation.ts";

/** Prepare the same theme tree for the signed host bundle and the isolated browser. */
export async function buildLoginTheme(root: string, output: string) {
  const source = join(root, "infra/keycloak/themes/founder-village");
  const files = new Map<string, Buffer>();
  const entries = await readdir(source, {
    recursive: true,
    withFileTypes: true,
  });
  for (const entry of entries) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(entry.name))
      throw new Error("Unexpected login theme filename.");
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) throw new Error("Expected regular login theme files.");
    const file = join(entry.parentPath, entry.name);
    files.set(relative(source, file), await readFile(file));
  }
  const checksums = (inputs: Map<string, Buffer>) =>
    [...inputs.keys()]
      .sort()
      .map((name) => digest(inputs.get(name)!) + "  " + name)
      .join("\n") + "\n";
  const revision = digest(checksums(files));
  const resources = "login/resources/";
  const propertiesPath = "login/theme.properties";
  const properties = files.get(propertiesPath);
  if (!properties) throw new Error("Login theme properties are missing.");
  // Keycloak caches resource URLs across custom theme edits. Keep CSS-relative
  // assets together and leave inherited Keycloak resources at their original URLs.
  files.set(
    propertiesPath,
    Buffer.from(
      properties.toString("utf8").replace(
        /^(styles|scripts|favicons)=(.+)$/gm,
        (_line, key: string, value: string) =>
          key +
          "=" +
          value
            .trim()
            .split(/\s+/)
            .map((path) =>
              files.has(resources + path) ? revision + "/" + path : path,
            )
            .join(" "),
      ),
    ),
  );
  const published = new Map<string, Buffer>();
  for (const [name, contents] of files) {
    const path = name.startsWith(resources)
      ? resources + revision + "/" + name.slice(resources.length)
      : name;
    published.set(path, contents);
    const target = join(output, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents, { flag: "wx", mode: 0o644 });
  }
  const manifest = checksums(published);
  return {
    version: digest(manifest),
    manifest,
    paths: [...published.keys()].sort(),
  };
}
