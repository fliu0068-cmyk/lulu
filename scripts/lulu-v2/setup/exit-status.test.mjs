// Exercise the shipped startup listeners in a child process with a disposable
// profile. The fake desktop supplies only app events and a native heartbeat.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import startupModule from "./startup.cjs";

function exercise(t, scenario) {
  const base = mkdtempSync(join(tmpdir(), "lulu-exit-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const state = startupModule.startup(base);
  const home = join(state.root, ".lulu-wx-" + "a".repeat(24));
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, "config.json"), "{}");
  state.save(home, "b".repeat(64), false);
  const original = readFileSync(join(state.root, "startup.json"));
  const put = (relative, data) => writeFileSync(join(base, relative), data);
  for (const dir of ["setup", "out/main", "node_modules/electron"])
    mkdirSync(join(base, dir), { recursive: true });
  for (const file of ["entry.mjs", "startup.cjs"])
    copyFileSync(new URL(file, import.meta.url), join(base, "setup", file));
  put("setup/access.cjs", "module.exports = {};");
  put("node_modules/electron/index.js", `
    const { EventEmitter } = require("node:events");
    exports.app = Object.assign(new EventEmitter(), {
      setPath() {}, requestSingleInstanceLock: () => true,
      whenReady: () => Promise.resolve(),
      dock: { setMenu() {} },
    });
    exports.Menu = { buildFromTemplate: x => x };
  `);
  put("out/main/index.js", `
    const fs = require("node:fs"), path = require("node:path");
    const { session } = JSON.parse(process.env.LULU_NATIVE_WEIXIN);
    fs.writeFileSync(path.join(process.env.HOME, "native-weixin.json"),
      JSON.stringify({ session, state: "online", at: Date.now() }));
  `);
  put("run.mjs", `
    import { app } from "electron";
    import { readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    process.resourcesPath = process.cwd();
    await import("./setup/entry.mjs");
    const status = join(process.env.HOME, "wechat-status.json");
    const read = () => JSON.parse(readFileSync(status, "utf8"));
    const before = read();
    app.emit("before-quit");
    const { session } = JSON.parse(process.env.LULU_NATIVE_WEIXIN);
    const state = process.argv[2];
    if (state === "newer")
      writeFileSync(status, JSON.stringify({ label: "new owner", pid: process.pid + 1, at: Date.now() }));
    else if (state !== "no-final-heartbeat")
      writeFileSync(join(process.env.HOME, "native-weixin.json"),
        JSON.stringify({ state, at: Date.now(), session }));
    app.emit("before-quit");
    app.emit("will-quit");
    console.log(JSON.stringify({ before, after: read() }));
  `);
  const result = JSON.parse(execFileSync(process.execPath, ["run.mjs", scenario], {
    cwd: base, env: { HOME: base, USERPROFILE: base, PATH: process.env.PATH }, encoding: "utf8",
    timeout: 10000,
  }));
  assert.deepEqual(readFileSync(join(state.root, "startup.json")), original);
  assert.equal(result.before.label, "微信已连接");
  return result;
}

for (const [state, expected] of [
  ["stopped", "微信已停止"],
  ["no-final-heartbeat", "微信连接未确认"],
  ["expired", "微信登录已失效，桌宠仍可使用"],
  ["invalid-link", "微信档案不匹配，请重新设置"],
]) {
  test("quit retires the connected snapshot on " + state, (t) => {
    const { before, after } = exercise(t, state);
    assert.equal(after.label, expected);
    assert.equal(after.pid, before.pid);
    assert.ok(after.at >= before.at);
  });
}

test("an older shutdown never overwrites another app's status", (t) => {
  assert.equal(exercise(t, "newer").after.label, "new owner");
});
