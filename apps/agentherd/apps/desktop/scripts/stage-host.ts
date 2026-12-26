import {
  constants,
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join, relative, sep } from "node:path";

export function stageHost(staging: string, dest: string): void {
  const packages = join(dest, "packages");
  mkdirSync(packages, { recursive: true });
  const host = join(packages, "host");
  // pnpm may hard-link workspace sources into the deployment. Renaming
  // those files into a signed app would keep them writable from the repo.
  cpSync(staging, host, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
    force: false,
    errorOnExist: true,
  });
  const modules = join(host, "node_modules");
  // Do not move entries through a linked parent before validating the new layout.
  for (const dir of [modules, join(modules, "@agentherd")]) {
    if (!lstatSync(dir).isDirectory()) throw Error(`Expected a packaged directory: ${dir}`);
  }
  // pnpm's install state includes the builder's absolute store path.
  for (const name of [".modules.yaml", ".pnpm-workspace-state-v1.json"]) {
    rmSync(join(modules, name), { force: true });
  }
  renameSync(modules, join(dest, "node_modules"));
  const scope = join(dest, "node_modules", "@agentherd");
  for (const name of readdirSync(scope)) {
    renameSync(join(scope, name), join(packages, name));
    symlinkSync(relative(scope, join(packages, name)), join(scope, name));
  }
  const root = realpathSync(dest) + sep;
  for (const entry of readdirSync(dest, { recursive: true, withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue;
    const link = join(entry.parentPath, entry.name);
    if (!realpathSync(link).startsWith(root)) throw Error(`Link outside packaged host: ${link}`);
  }
  rmSync(staging, { recursive: true });
}
