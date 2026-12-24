import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { Store } from "../src/store.ts";

// Poison just the snapshot operations in the controlled fixture. Keep
// SQLite reads, backups, transactions and filesystem cleanup real.
const fault = vi.hoisted(() => ({ stage: "" }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    openSync(...args: Parameters<typeof fs.openSync>) {
      if (fault.stage === "create" && String(args[0]).endsWith(".partial"))
        throw Error("Storage unavailable");
      return fs.openSync(...args);
    },
    fsyncSync(fd: number) {
      if (fault.stage === "truncate") fs.ftruncateSync(fd, 1);
      if (fault.stage === "flush") throw Error("Cannot persist");
      fs.fsyncSync(fd);
    },
    linkSync(...args: Parameters<typeof fs.linkSync>) {
      if (fault.stage === "publish") throw Error("Cannot publish");
      if (fault.stage === "occupied") fs.writeFileSync(args[1], "prior file", { flag: "wx" });
      return fs.linkSync(...args);
    },
  };
});

const fixtures: string[] = [];
afterEach(() => {
  fault.stage = "";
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

it.each(["create", "flush", "truncate", "publish"])(
  "does not advance the schema after a failure at %s",
  (stage) => {
    const { dir, file, copies } = legacy();
    fault.stage = stage;
    expect(() => Store.open(file)).toThrow();
    expect(readPrevious(file)).toBe('"first"');
    expect(copies()).toEqual([]);
    expect(readdirSync(dir).filter((name) => name.includes(".partial"))).toEqual([]);
    fault.stage = "";
    Store.open(file).close();
    expect(copies().map(readPrevious)).toEqual(['"first"']);
  },
);

it("does not replace an independently created file at publication", () => {
  const { dir, file, copies } = legacy();
  fault.stage = "occupied";
  expect(() => Store.open(file)).toThrow();
  expect(readPrevious(file)).toBe('"first"');
  const [prior] = copies();
  if (!prior) throw Error("Missing prior file");
  expect(readFileSync(prior, "utf8")).toBe("prior file");
  expect(readdirSync(dir).filter((name) => name.includes(".partial"))).toEqual([]);
});

it("retains the checked copy and rolls back the live schema if migration fails", () => {
  const { file, copies } = legacy();
  const old = new DatabaseSync(file);
  old.exec(
    "CREATE TRIGGER blocked BEFORE UPDATE ON schema_version BEGIN SELECT RAISE(ABORT, 'fixture failure'); END",
  );
  old.close();
  expect(() => Store.open(file)).toThrow(/fixture failure/);
  expect(readPrevious(file)).toBe('"first"');
  expect(copies().map(readPrevious)).toEqual(['"first"']);
  const repair = new DatabaseSync(file);
  repair.exec("DROP TRIGGER blocked");
  repair.close();
  Store.open(file).close();
  expect(copies().map(readPrevious)).toEqual(['"first"', '"first"']);
});

it("creates no upgrade files for a fresh or already current store", () => {
  const dir = mkdtempSync(join(tmpdir(), "upgrade-current-"));
  fixtures.push(dir);
  const file = join(dir, "herd.db");
  Store.open(file).close();
  Store.open(file).close();
  expect(readdirSync(dir).some((name) => name.endsWith(".bak") || name.endsWith(".partial"))).toBe(
    false,
  );
});
