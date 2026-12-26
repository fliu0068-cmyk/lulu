import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stageRollback } from "./stage-rollback.mjs";

const command = fileURLToPath(new URL("./stage-rollback.mjs", import.meta.url));
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "lulu-prepare-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "herd.db.v22-20261214T030405-01234567-89ab-cdef-0123-456789abcdef.bak");
  const target = join(root, "checked");
  const db = new DatabaseSync(source);
  db.exec("CREATE TABLE schema_version(version INTEGER); INSERT INTO schema_version VALUES (22);" +
    "CREATE TABLE state(value TEXT); INSERT INTO state VALUES ('synthetic'); CREATE TABLE sessions(id TEXT);");
  db.close();
  return { source, root, target };
}

test("stage only the verified legacy database without selecting it as the active profile", (t) => {
  const { root, source, target } = setup(t);
  const bytes = readFileSync(source);
  writeFileSync(join(root, "config.json"), "{}");
  mkdirSync(join(root, "project-grants"));
  const out = execFileSync(process.execPath, [command, source, target], { encoding: "utf8" });
  assert.match(out, /当前档案未切换/u);
  assert.ok(!out.includes(root));
  assert.deepEqual(readdirSync(target), ["herd.db"]);
  const copy = join(target, "herd.db");
  if (process.platform !== "win32") {
    assert.equal(statSync(target).mode & 0o077, 0);
    assert.equal(statSync(copy).mode & 0o077, 0);
  }
  assert.equal(statSync(copy).nlink, 1);
  assert.deepEqual(readFileSync(copy), bytes);
  assert.deepEqual(readFileSync(source), bytes);
  writeFileSync(join(target, "marker"), "keep");
  assert.throws(() => stageRollback(source, target));
  assert.equal(readFileSync(join(target, "marker"), "utf8"), "keep");
  assert.deepEqual(readFileSync(copy), bytes);
});

for (const kind of ["wrong schema", "ledger", "damaged", "journal", "hard link", "symbolic link",
  "partial", "current", "empty", "duplicate schema"]) {
  test("reject a rollback from " + kind, { skip: kind === "symbolic link" && process.platform === "win32" }, (t) => {
    const { root, source, target } = setup(t);
    let input = source;
    if (["wrong schema", "ledger", "duplicate schema"].includes(kind)) {
      const db = new DatabaseSync(source);
      if (kind === "ledger") db.exec("CREATE TABLE project_grants(id TEXT)");
      else if (kind === "duplicate schema") db.exec("INSERT INTO schema_version VALUES(22)");
      else db.exec("UPDATE schema_version SET version=23");
      db.close();
    }
    if (kind === "damaged" || kind === "empty") writeFileSync(source, kind === "empty" ? "" : "broken");
    if (kind === "journal") writeFileSync(source + "-wal", "unsaved");
    if (kind === "hard link") linkSync(source, join(root, "other"));
    if (kind === "symbolic link") {
      input = join(root, "herd.db.v22-20261214T030405.bak");
      symlinkSync(source, input);
    }
    if (kind === "partial" || kind === "current") {
      input = kind === "partial" ? source + ".partial" : join(root, "herd.db");
      copyFileSync(source, input);
    }
    const bytes = readFileSync(source);
    assert.throws(() => stageRollback(input, target));
    assert.equal(existsSync(target), false);
    assert.deepEqual(readFileSync(source), bytes);
  });
}
