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
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";

export function deployHost(
  repo: string,
  staging: string,
  run: (command: string, args: string[], cwd: string) => void,
): void {
  // Without a shared lock pnpm deploy falls back to resolving fresh versions.
  const lock = join(repo, "pnpm-lock.yaml");
  if (!lstatSync(lock).isFile()) throw Error(`Expected a workspace lockfile: ${lock}`);
  // Deploy derives its manifest from the lock. Check the actual workspace manifests first.
  run(
    "pnpm",
    ["install", "--lockfile-only", "--frozen-lockfile", "--ignore-scripts", "--offline"],
    repo,
  );
  run(
    "pnpm",
    [
      "--filter",
      "@agentherd/host",
      "deploy",
      "--prod",
      "--config.inject-workspace-packages=true",
      "--config.force-legacy-deploy=false",
      "--config.shared-workspace-lockfile=true",
      "--config.node-linker=hoisted",
      "--prefer-offline",
      staging,
    ],
    repo,
  );
}

export function stageHost(staging: string, dest: string, manifest: Buffer): void {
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
  // Deploy rewrites workspace references to absolute file URLs. Replace only the copy.
  for (const name of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
    rmSync(join(host, name), { force: true });
  }
  writeFileSync(join(host, "package.json"), manifest, { flag: "wx" });
  // The hoisted install keeps a second private lock in the virtual store.
  const store = join(modules, ".pnpm");
  const info = lstatSync(store, { throwIfNoEntry: false });
  if (info) {
    if (!info.isDirectory()) throw Error(`Expected a packaged directory: ${store}`);
    rmSync(join(store, "lock.yaml"), { force: true });
  }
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
