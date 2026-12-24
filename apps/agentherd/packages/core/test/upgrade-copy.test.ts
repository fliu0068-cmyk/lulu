import { copyFileSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { Store } from "../src/store.ts";

const fixtures: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function legacy() {
  const dir = mkdtempSync(join(tmpdir(), "upgrade-snapshot-"));
  fixtures.push(dir);
  const file = join(dir, "herd.db");
  const initial = Store.open(file);
  initial.setState("test-value", "first");
  initial.close();
  const old = new DatabaseSync(file);
  old.exec("DROP TABLE project_grants; UPDATE schema_version SET version=22");
  old.close();
  const copies = () =>
    readdirSync(dir)
      .filter((name) => /^herd\.db\.v22-.*\.bak$/.test(name))
      .map((name) => join(dir, name));
  return { dir, file, copies };
}

function readPrevious(file: string) {
  const old = new DatabaseSync(file, { readOnly: true });
  try {
    expect(old.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(old.prepare("SELECT version FROM schema_version").get()).toEqual({ version: 22 });
    expect(old.prepare("SELECT name FROM sqlite_master WHERE name='project_grants'").all()).toEqual(
      [],
    );
    return old.prepare("SELECT value_json FROM state WHERE key='test-value'").get()?.value_json;
  } finally {
    old.close();
  }
}

it("keeps both rollback points when two upgrades use the same timestamp", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-12T01:02:03Z"));
  const { file, copies } = legacy();
  expect(copies()).toEqual([]);
  Store.open(file).close();
  const prior = copies()[0];
  if (!prior) throw Error("Expected a rollback copy");
  expect(readPrevious(prior)).toBe('"first"');
  copyFileSync(prior, file);
  const old = new DatabaseSync(file);
  old.prepare("UPDATE state SET value_json=? WHERE key='test-value'").run('"second"');
  old.close();
  const upgraded = Store.open(file);
  expect(upgraded.getState("test-value")).toBe("second");
  upgraded.close();
  expect(copies().map(readPrevious).sort()).toEqual(['"first"', '"second"']);
  expect(readPrevious(prior)).toBe('"first"');
});

it("protects each plaintext rollback file independently of the directory mode", () => {
  const { file, copies } = legacy();
  Store.open(file).close();
  const [copy] = copies();
  if (!copy) throw Error("Expected a rollback copy");
  if (process.platform !== "win32") expect(statSync(copy).mode & 0o077).toBe(0);
  expect(statSync(copy).nlink).toBe(1);
  expect(readPrevious(copy)).toBe('"first"');
});
