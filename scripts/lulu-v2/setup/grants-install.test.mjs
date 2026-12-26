// Only test data goes into this directory. The two app bundles are read-only
// inputs. No login, live profile, external transport or app launch is needed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { stageRollback } from "./stage-rollback.mjs";
import { binding, pairedFixture } from "../weixin/fixtures/paired.mjs";

const signed = process.env.LULU_TEST_CANDIDATE;
const prior = process.env.LULU_TEST_PREVIOUS;
const enabled = process.platform === "darwin" && signed && prior;

function bundle(input) {
  const app = realpathSync(input);
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  const file = (relative) => {
    const path = realpathSync(join(app, "Contents", relative));
    assert.ok(path.startsWith(app + sep));
    return path;
  };
  return {
    file,
    load: (name) => import(pathToFileURL(file("Resources/" + name)).href),
  };
}

function checkDatabase(file, expected) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.equal(db.prepare("SELECT version FROM schema_version").get().version, expected);
    if (expected === 22) {
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='project_grants'").get(), undefined);
    } else {
      return db.prepare("SELECT COUNT(*) AS n FROM project_grants").get().n;
    }
  } finally {
    db.close();
  }
}

test("a disposable 1.0.4 profile survives upgrade, restart, revocation, rollback and a new upgrade", {
  skip: !enabled && "requires the signed app and a separate 1.0.4 bundle on macOS",
}, async (t) => {
  const current = bundle(signed);
  const previous = bundle(prior);
  assert.notEqual(realpathSync(signed), realpathSync(prior));
  assert.equal(realpathSync(process.execPath), current.file("Resources/trial/node"));
  assert.equal(execFileSync("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString",
    "raw", previous.file("Info.plist")], { encoding: "utf8" }).trim(), "1.0.4");
  const store = "host/packages/core/src/store.ts";
  const { Store: Old } = await previous.load(store);
  const { Store: Next } = await current.load(store);
  const { Host } = await current.load("host/packages/host/src/host.ts");
  const { writeConfig } = await current.load("host/packages/host/src/config.ts");
  const { WeixinChannel } = await current.load("trial/scripts/lulu-v2/weixin/native-channel.mjs");
  const { openState } = await current.load("trial/scripts/lulu-v2/weixin/bridge.mjs");
  const { parseBatchAnswer } = await current.load("host/packages/core/src/inbox.ts");

  const base = realpathSync(mkdtempSync(join(tmpdir(), "lulu-upgrade-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "profile");
  const project = join(base, "manual");
  const file = join(project, "guide.md");
  const db = join(home, "herd.db");
  const copies = () => readdirSync(home).filter((n) => /^herd\.db\.v22-.*\.bak$/.test(n));
  const restore = (source, keep) => {
    // Only after the fixture Host and every Store have closed.
    assert.equal(existsSync(db + "-wal"), false);
    assert.equal(existsSync(db + "-shm"), false);
    renameSync(db, join(base, keep));
    copyFileSync(source, db);
  };
  const start = async (run) => {
    const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer });
    f.channel.followUpScope = "b".repeat(64);
    const host = new Host({
      home, userHome: home, profiles: () => [], env: {},
      secrets: { get: () => undefined, set() {}, delete() {} },
      createChannel: () => { throw Error("Unexpected channel"); },
      createWeixin: () => f.channel,
    });
    try {
      await host.start();
      await f.say("任务列表");
      await run(host, f);
    } finally {
      await host.stop();
    }
  };
  mkdirSync(project, { mode: 0o700 });
  writeFileSync(file, "original wording");
  const fresh = join(base, "fresh", "herd.db");
  Next.open(fresh).close();
  assert.equal(checkDatabase(fresh, 23), 0);
  assert.deepEqual(readdirSync(join(base, "fresh")).filter((n) => n.endsWith(".bak")), []);

  const old = Old.open(db);
  old.setState("fixture.version", "before upgrade");
  old.insertRule({ id: "legacy-rule", action: "allow", match: { toolKind: "edit" },
    createdBy: "owner", createdAt: new Date().toISOString() });
  old.close();
  checkDatabase(db, 22);
  writeConfig(home, { channel: { channelId: "local", ownerId: binding.ownerId, data: {} } });

  const fault = new DatabaseSync(db);
  fault.exec("CREATE TRIGGER fail_once BEFORE UPDATE ON schema_version BEGIN SELECT RAISE(ABORT, 'fixture refusal'); END");
  fault.close();
  assert.throws(() => Next.open(db), /fixture refusal/);
  checkDatabase(db, 22);
  const [earlier] = copies();
  assert.ok(earlier);
  const repair = new DatabaseSync(db);
  repair.exec("DROP TRIGGER fail_once");
  repair.close();
  const retry = Old.open(db);
  retry.setState("fixture.version", "ready");
  retry.close();

  let code, pending;
  await start(async (host) => {
    assert.deepEqual(await host.projectPermissions(), []);
    const view = await host.petSay("授权项目「" + project + "」");
    const card = view.pending.find((p) => p.options.some((o) => o.action === "grant-project"));
    assert.ok(card);
    await host.petPress(card.target, "grant-project");
    const [choice] = await host.projectPermissions();
    assert.equal(choice.active, true);
    code = choice.code;
    const path = join(base, "other.md");
    writeFileSync(path, "first");
    const only = await host.petSay("修改文案「" + path + "」把「first」改为「second」");
    pending = only.pending.find((p) => p.options.some((o) => o.action === "grant-step"))?.target;
    assert.ok(pending);
  });
  assert.equal(checkDatabase(db, 23), 1);
  assert.equal(copies().length, 2);
  const before = join(home, copies().find((n) => n !== earlier));
  checkDatabase(before, 22);
  assert.equal(statSync(before).mode & 0o077, 0);
  const saved = join(base, "later.db");
  copyFileSync(db, saved);

  await start(async (host, f) => {
    assert.equal((await host.projectPermissions())[0].code, code);
    await assert.rejects(host.petPress(pending, "grant-step"));
    assert.equal(readFileSync(join(base, "other.md"), "utf8"), "first");
    await host.petSay("修改文案「" + file + "」把「original」改为「verified」");
    const end = Date.now() + 10000;
    while (!f.sent.some((m) => m.text?.includes("已修改 1 处"))) {
      if (Date.now() > end) assert.fail("No verified write after restart");
      await delay(10);
    }
    assert.equal(readFileSync(file, "utf8"), "verified wording");
    await f.say("撤销项目授权 " + code);
    assert.deepEqual(await host.projectPermissions(), []);
  });
  assert.equal(checkDatabase(db, 23), 0);
  assert.throws(() => Old.open(db), /unsupported herd.db schema version 23/);

  restore(saved, "revoked.db");
  await start(async (host) => {
    assert.deepEqual(await host.projectPermissions(), []);
    const view = await host.petSay("修改文案「" + file + "」把「verified」改为「unexpected」");
    assert.ok(view.pending.some((p) => p.options.some((o) => o.action === "grant-step")));
    assert.equal(readFileSync(file, "utf8"), "verified wording");
  });

  const staged = stageRollback(before, join(base, "checked-rollback"));
  checkDatabase(staged, 22);
  assert.equal(statSync(staged).mode & 0o077, 0);
  restore(staged, "restored-without-receipt.db");
  const previousReader = Old.open(db);
  assert.equal(previousReader.getState("fixture.version"), "ready");
  assert.equal(previousReader.listRules().length, 1);
  previousReader.setState("fixture.version", "after rollback");
  previousReader.close();
  checkDatabase(db, 22);
  await start(async (host) => {
    assert.deepEqual(await host.projectPermissions(), []);
  });
  const last = Next.open(db);
  assert.equal(last.getState("fixture.version"), "after rollback");
  last.close();
  assert.equal(checkDatabase(db, 23), 0);
  assert.equal(copies().length, 3);
  for (const name of copies()) checkDatabase(join(home, name), 22);
  assert.equal(readFileSync(file, "utf8"), "verified wording");
  assert.equal(readdirSync(home).some((name) => name.includes(".partial")), false);
});
