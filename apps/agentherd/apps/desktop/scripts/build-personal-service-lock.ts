import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";

export const modelPackages = ["@earendil-works/pi-ai", "@earendil-works/pi-schema"] as const;
type Pin = { specifier: string; version: string };
type Snapshot = {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};
type Lock = {
  lockfileVersion: string;
  settings: Record<string, unknown>;
  importers: Record<string, { dependencies: Record<string, Pin> }>;
  packages: Record<string, { resolution: { integrity: string } }>;
  snapshots: Record<string, Snapshot>;
};

// Select existing snapshots, including peer-qualified versions. Never resolve a new version.
export function serviceMetadata(workspace: string) {
  const read = (name: string) => readFileSync(join(workspace, name), "utf8");
  const manifest = JSON.parse(read("packages/personal-service/package.json"));
  const lock: Lock = parse(read("pnpm-lock.yaml"));
  if (lock.lockfileVersion !== "9.0") throw Error("Unsupported pnpm lock format");
  const importer = lock.importers["packages/personal-service"].dependencies;
  const pins: Record<string, Pin> = {};
  const dependencies: Record<string, string> = {};
  const packages: Lock["packages"] = {};
  const snapshots: Lock["snapshots"] = {};

  function include(name: string, version: string) {
    const key = `${name}@${version}`;
    if (Object.hasOwn(snapshots, key)) return;
    const base = key.split("(")[0];
    const snapshot = lock.snapshots[key];
    const pkg = lock.packages[base];
    if (!snapshot || !pkg?.resolution.integrity) throw Error(`Missing registry pin for ${key}`);
    packages[base] = pkg;
    snapshots[key] = snapshot;
    for (const [child, ref] of Object.entries({
      ...snapshot.dependencies,
      ...snapshot.optionalDependencies,
    })) {
      include(child, ref);
    }
  }

  for (const name of modelPackages) {
    const pin = importer[name];
    if (
      !pin ||
      !/^\d+\.\d+\.\d+$/u.test(pin.specifier) ||
      pin.specifier !== manifest.dependencies[name] ||
      pin.version.split("(")[0] !== pin.specifier
    )
      throw Error("The service model packages need exact, matching workspace pins");
    pins[name] = pin;
    dependencies[name] = pin.specifier;
    include(name, pin.version);
  }
  return {
    lock: stringify({
      lockfileVersion: lock.lockfileVersion,
      settings: lock.settings,
      importers: { ".": { dependencies: pins } },
      packages,
      snapshots,
    }),
    manifest: {
      name: "lulu-personal-service",
      private: true,
      version: "0.0.0",
      type: "module",
      exports: "./run.mjs",
      engines: { node: "24.x" },
      packageManager: JSON.parse(read("package.json")).packageManager,
      dependencies,
    },
  };
}
