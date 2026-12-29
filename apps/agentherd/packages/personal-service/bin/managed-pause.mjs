// Exercise a crash in the isolated manager profile. No real login or provider is used.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

function interruptUsage(root) {
  // A real poll can be killed between journal sync and COMMIT. Force a cache
  // spill so the pause check exercises that case independently of timing.
  const crash = spawnSync(
    process.execPath,
    [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync("file:service.sqlite?mode=rw");
       db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA cache_size=1; BEGIN EXCLUSIVE;" +
         "UPDATE personal_model_usage SET attempts=attempts+100;" +
         "CREATE TABLE interrupted_write(x BLOB); INSERT INTO interrupted_write VALUES(zeroblob(131072))");
       process.kill(process.pid, "SIGKILL");`,
    ],
    { cwd: root, env: {}, timeout: 5000 },
  );
  assert.equal(crash.signal, "SIGKILL");
  const path = join(root, "service.sqlite");
  const probe = new DatabaseSync(path, { readOnly: true });
  try {
    assert.throws(() => probe.prepare("SELECT attempts FROM personal_model_usage").get(), {
      errcode: 776,
    });
  } finally {
    probe.close();
  }
  const before = [digest(path), digest(`${path}-journal`)];
  return () => assert.deepEqual([digest(path), digest(`${path}-journal`)], before);
}

// Reuse the small synthetic profile between cases, always with the daemon down.
// Restore its original sealed intent in each case. No counter is reset.
export async function checkPauseGuards(root, layout) {
  const entry = (name) => pathToFileURL(join(layout, "weixin/personal", name)).href;
  const { controller } = await import(entry("controller.mjs"));
  const { openVault, lockManager } = await import(entry("vault.mjs"));
  const lock = lockManager(root);
  const path = join(root, "service.sqlite");
  const other = join(root, "other.sqlite");
  const sealed = join(root, "manager.sealed");
  const intent = readFileSync(sealed);
  const reject = async (label) => {
    const before = existsSync(path) && digest(path);
    const manager = controller(root);
    try {
      assert.deepEqual(
        await manager.request({ op: "stop" }),
        { ok: false, error: "storage" },
        label,
      );
      assert.equal((await manager.request({ op: "status" })).service, "failed");
      assert.equal(openVault(root).state.resume, false);
      assert.equal(existsSync(path) && digest(path), before, label);
    } finally {
      await manager.close();
      writeFileSync(sealed, intent);
    }
  };
  try {
    const writer = new DatabaseSync(path);
    try {
      writer.exec("BEGIN EXCLUSIVE");
      await reject("busy writer");
      assert.ok(writer.isTransaction);
    } finally {
      writer.close();
    }
    const bytes = readFileSync(path);
    const foreign = new DatabaseSync(path);
    try {
      foreign.exec("UPDATE personal_bindings SET generation=2");
    } finally {
      foreign.close();
    }
    await reject("wrong binding generation");
    writeFileSync(path, Buffer.alloc(0));
    await reject("empty database");
    writeFileSync(path, Buffer.alloc(4096, 0x58));
    await reject("malformed database");
    writeFileSync(path, bytes);
    chmodSync(path, 0o644);
    await reject("public database");
    chmodSync(path, 0o600);
    renameSync(path, other);
    await reject("missing database");
    symlinkSync(other, path);
    await reject("linked database");
    unlinkSync(path);
    copyFileSync(other, path);
    const unchanged = interruptUsage(root);
    await reject("replaced database with a hot journal");
    unchanged();
    unlinkSync(`${path}-journal`);
    unlinkSync(path);
    renameSync(other, path);
    openVault(root).update({ resumeFile: undefined });
    const legacy = controller(root);
    try {
      assert.deepEqual(await legacy.request({ op: "stop" }), { ok: true });
      assert.equal((await legacy.request({ op: "status" })).attempts, 1);
    } finally {
      await legacy.close();
      writeFileSync(sealed, intent);
    }
    const check = interruptUsage(root);
    const policy = join(root, "pilot.json");
    const original = readFileSync(policy);
    writeFileSync(policy, "");
    await reject("missing usage policy");
    check();
    writeFileSync(policy, original);
    openVault(root).update({ resumeFile: undefined });
    await reject("legacy intent cannot authorize a rollback");
    check();
    return check;
  } finally {
    lock.close();
  }
}
