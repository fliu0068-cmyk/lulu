import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// SSR treats dependencies as external by default. They never appear in chunk.modules.
const external = new Set([
  "electron",
  "node:child_process",
  "node:crypto",
  "node:fs",
  "node:fs/promises",
  "node:https",
  "node:net",
  "node:path",
  "node:stream",
  "node:tls",
  "node:url",
]);

export function personalExternals(imports: Iterable<string>): string[] {
  const seen = new Set<string>();
  for (const name of imports) {
    if (!external.has(name)) throw Error(`Unexpected personal runtime dependency: ${name}`);
    seen.add(name);
  }
  return [...seen].sort();
}

const files = new Set(["main.js", "preload.cjs", "renderer/index.html", "package.json"]);
const asset = /^renderer\/assets\/[a-zA-Z0-9_-]+\.(?:css|js|png|svg|webp|woff2)$/u;
export const inventoryName = "personal-runtime.json";

export function personalInventory(directory: string, imports: Iterable<string>, mac: boolean) {
  const required = new Set(files);
  if (mac) required.add("lulu-private-prompt");
  const entries: { path: string; size: number; sha256: string }[] = [];
  function visit(folder: string) {
    // A trailing slash makes lstat follow a directory symlink on POSIX.
    const root = resolve(directory, folder);
    if (!lstatSync(root).isDirectory()) throw Error("Invalid personal client directory");
    for (const entry of readdirSync(root).sort()) {
      const path = folder ? `${folder}/${entry}` : entry;
      if (path === "renderer" || path === "renderer/assets") {
        visit(path);
        continue;
      }
      const info = lstatSync(join(directory, path));
      if (!info.isFile() || info.nlink !== 1 || info.size < 1)
        throw Error(`Invalid personal file: ${path}`);
      if (mac && path === "lulu-private-prompt") {
        if (!(info.mode & 0o100)) throw Error("Personal prompt is not executable by its owner");
        accessSync(join(directory, path), constants.X_OK);
      }
      if (path === inventoryName) continue;
      if (!required.delete(path) && !asset.test(path))
        throw Error(`Unexpected personal file: ${path}`);
      const sha256 = createHash("sha256")
        .update(readFileSync(join(directory, path)))
        .digest("hex");
      entries.push({ path, size: info.size, sha256 });
    }
  }
  visit("");
  if (
    required.size ||
    !entries.some((e) => e.path.startsWith("renderer/assets/") && e.path.endsWith(".js"))
  )
    throw Error("Incomplete personal client");
  return { format: 1, imports: personalExternals(imports), files: entries };
}

export function verifyPersonalClient(directory: string, mac = process.platform === "darwin") {
  const path = join(directory, inventoryName);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 256 * 1024) throw Error("Invalid personal inventory");
  const serialized = readFileSync(path, "utf8");
  const meta = JSON.parse(serialized);
  if (!Array.isArray(meta.imports) || !meta.imports.includes("electron"))
    throw Error("Missing personal runtime");
  const inventory = personalInventory(directory, meta.imports, mac);
  if (JSON.stringify(inventory) !== serialized) throw Error("Personal package changed since build");
  const app = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  if (
    app.name !== "lulu-personal-client" ||
    app.main !== "main.js" ||
    app.type !== "module" ||
    app.private !== true ||
    app.dependencies ||
    app.optionalDependencies
  )
    throw Error("Unexpected personal package metadata");
  return { inventory, buildId: createHash("sha256").update(serialized).digest("hex") };
}
