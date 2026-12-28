import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "vitest";

const root = resolve(import.meta.dirname, "../../..");
const configs = [
  "tsconfig.base.json",
  "packages/personal-service/tsconfig.json",
  "packages/herder-loop/tsconfig.json",
  "packages/rules/tsconfig.json",
];

test.each(configs)("a partial export without %s cannot produce a service", (missing) => {
  const stage = mkdtempSync(join(tmpdir(), "lulu-build-input-"));
  try {
    const desktop = "apps/desktop";
    const script = `${desktop}/scripts/build-personal-service.ts`;
    for (const path of [
      script,
      `${desktop}/scripts/build-personal-service-lock.ts`,
      `${desktop}/scripts/personal-build-destination.ts`,
      ...configs.filter((name) => name !== missing),
    ]) {
      mkdirSync(dirname(join(stage, path)), { recursive: true });
      cpSync(join(root, path), join(stage, path));
    }
    const modules = `${desktop}/node_modules`;
    symlinkSync(join(root, modules), join(stage, modules), "junction");
    const output = join(stage, "service");
    const run = spawnSync(process.execPath, [join(stage, script), output], {
      cwd: stage,
      encoding: "utf8",
      timeout: 10000,
    });
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`Missing personal service build input: ${missing}`);
    expect(existsSync(output)).toBe(false);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
});
