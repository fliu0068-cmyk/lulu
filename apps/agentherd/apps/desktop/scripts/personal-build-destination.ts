import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

// Output and packaging directories may not exist yet. Resolve every existing parent link.
function physicalPath(path: string): string {
  let parent = path;
  while (!lstatSync(parent, { throwIfNoEntry: false })) {
    const next = dirname(parent);
    if (next === parent) throw Error("Cannot resolve output directory");
    parent = next;
  }
  return join(realpathSync.native(parent), relative(parent, path));
}

function within(path: string, root: string): boolean {
  // Keep builds portable to case-insensitive macOS volumes.
  const name = path.normalize("NFC").toLowerCase();
  const base = root.normalize("NFC").toLowerCase();
  return name === base || name.startsWith(base + sep);
}

export function personalBuildDestination(
  args: readonly string[],
  desktop = resolve(import.meta.dirname, ".."),
): string {
  const [input] = args;
  if (args.length !== 1 || !input?.trim() || input.startsWith("-"))
    throw Error("Pass one explicit new directory for the personal build");
  const path = resolve(input);
  if (lstatSync(path, { throwIfNoEntry: false }))
    throw Error("Choose a new directory for the personal build");
  const destination = physicalPath(path);
  // Even a new subdirectory can invalidate an installed app's signature.
  if (
    [path, destination].some((p) =>
      dirname(p)
        .split(sep)
        .some((part) => /\.app$/iu.test(part)),
    )
  )
    throw Error("Choose a directory outside the Mac app");
  // The regular packagers copy whole trees, including files left by an earlier build.
  for (const name of ["out", "resources", "agents", "dws", "release", "../../dist/windows"]) {
    const root = resolve(desktop, name);
    if (within(path, root) || within(destination, physicalPath(root)))
      throw Error("Choose a directory outside the regular desktop package");
  }
  return destination;
}

export function personalPackageDestination(client: string, output: string): string {
  const destination = personalBuildDestination([output]);
  // Extracting Electron into its own input would modify the verified payload before copying.
  if (within(destination, realpathSync.native(client)))
    throw Error("Choose a directory outside the personal client input");
  return destination;
}
