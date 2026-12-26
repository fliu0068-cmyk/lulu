// Prepare a checked 1.0.4 database in a new directory. Never switch a
// profile, replace a running database or import a permission receipt.
import { randomUUID } from "node:crypto";
import {
  chmodSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync,
  rmdirSync, unlinkSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

function snapshot(path) {
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.size === 0n ||
      (process.getuid && info.uid !== BigInt(process.getuid())) ||
      ["-wal", "-shm", "-journal"].some((suffix) => existsSync(path + suffix)))
    throw Error("请使用独立、已关闭且属于本人的升级前备份。");
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
}

function verify(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare("SELECT version FROM schema_version LIMIT 2").all();
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((r) => r.name);
    if (rows.length !== 1 || rows[0].version !== 22 || !tables.includes("state") ||
        !tables.includes("sessions") || tables.includes("project_grants") ||
        db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok")
      throw Error("备份不符合 1.0.4 数据库要求。");
  } finally {
    db.close();
  }
}

export function stageRollback(input, destination) {
  if (!input || !destination ||
      !/^herd\.db\.v22-\d{8}T\d{6}(?:-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})?\.bak$/u.test(basename(input)))
    throw Error("请选择一个第 22 版的升级前备份和全新目录。");
  const source = resolve(input);
  const before = snapshot(source);
  const directory = resolve(destination);
  const draft = join(directory, randomUUID() + ".partial");
  const checked = join(directory, "herd.db");
  mkdirSync(directory, { mode: 0o700 });
  let copied = false;
  let ready = false;
  try {
    copyFileSync(source, draft, constants.COPYFILE_EXCL);
    copied = true;
    chmodSync(draft, 0o600);
    if (snapshot(source) !== before) throw Error("复制期间备份发生变化。");
    verify(draft);
    linkSync(draft, checked);
    ready = true;
    return checked;
  } finally {
    if (copied) unlinkSync(draft);
    if (!ready) {
      try { rmdirSync(directory); } catch { /* Never remove someone else's files. */ }
    }
  }
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 4) throw Error("Expected two arguments");
    stageRollback(process.argv[2], process.argv[3]);
    console.log("已在新目录准备好 1.0.4 数据库。当前档案未切换。");
  } catch {
    console.error("未能准备回退。请检查备份版本、文件状态、磁盘空间，并指定尚不存在的目录。当前档案未切换。");
    process.exitCode = 1;
  }
}
