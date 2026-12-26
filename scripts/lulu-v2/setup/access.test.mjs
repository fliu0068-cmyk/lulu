import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const candidate = process.env.LULU_TEST_CANDIDATE;
const res = candidate && realpathSync(join(candidate, "Contents/Resources"));
const trial = res && join(res, "trial");
const ui = res ? join(res, "app/setup") : import.meta.dirname;
const { probe, checkTitles } = await import(trial ? join(trial, "scripts/lulu-v2/setup/access.mjs") : "./access.mjs");
const mac = { skip: process.platform !== "darwin" };
let build;
after(() => { if (build) rmSync(build, { recursive: true, force: true }); });
function binary() {
  if (trial) {
    assert.equal(realpathSync(process.execPath), join(trial, "node"));
    const executable = join(trial, "LuluFiles");
    assert.equal(realpathSync(executable), executable);
    return executable;
  }
  if (!build) {
    build = realpathSync(mkdtempSync(join(tmpdir(), "access-build-")));
    execFileSync("/usr/bin/xcrun", ["swiftc",
      fileURLToPath(new URL("../../../apps/agentherd/apps/desktop/native/LuluFiles.swift", import.meta.url)),
      "-o", join(build, "LuluFiles"),
    ]);
  }
  return join(build, "LuluFiles");
}

test("real listing has no writes, aliases and extra arguments are refused", mac, async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "lulu-access-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const docs = join(home, "Documents");
  await mkdir(docs);
  const helper = binary();
  assert.equal(await probe("Documents", home, helper), "listed");
  await writeFile(join(docs, "kept.md"), "private");
  const before = await stat(docs, { bigint: true });
  assert.equal(await probe("Documents", home, helper), "listed");
  assert.equal((await stat(docs, { bigint: true })).mtimeNs, before.mtimeNs);
  assert.equal(await probe("Desktop", home, helper), "missing");
  await symlink(docs, join(home, "Downloads"));
  for (const action of ["Downloads", "Downloads:write"])
    assert.equal(await probe(action, home, helper), "unsupported");
  for (const key of ["../", "Documents/file", "toString", null, "Desktop:write:write",
      "Desktop:write\n", ["Downloads"], "all", "settings", "titles", "screen"])
    await assert.rejects(probe(key, home, helper));
  assert.equal(await probe("Documents:write", home, join(home, "absent")), "error");
  assert.equal(await probe("Documents:write", home + "/..", helper), "error");
  assert.equal(await probe("Documents:write", home, "/usr/bin/true"), "error");
  assert.deepEqual(await readdir(docs), ["kept.md"]);
});

test("listing and creation never accept one another's result or non-status output", mac, async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "access-helper-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const helper = join(home, "stub");
  for (const value of ["listed", "writable", "cleanup", "unexpected filename", "ready"]) {
    await writeFile(helper, "#!/bin/sh\necho '" + value + "'\n", { mode: 0o700 });
    assert.equal(await probe("Desktop", home, helper), value === "listed" ? value : "error");
    assert.equal(await probe("Desktop:write", home, helper),
      ["writable", "cleanup"].includes(value) ? value : "error");
  }
});

async function panel(respond) {
  const html = await readFile(join(ui, "access.html"), "utf8");
  const keys = [...html.matchAll(/data-key="([^"]+)"/g)].map((m) => m[1]);
  const controls = { titles: {}, "title-settings": {}, "title-status": { dataset: {} }, all: {}, settings: {}, close: {}, hint: {} };
  const buttons = keys.map((key) => {
    const label = { textContent: "未检查" };
    return { dataset: { key }, label, querySelector: () => label };
  });
  const calls = [];
  const window = { access: async (key) => { calls.push(key); return respond(key); } };
  const document = {
    getElementById: (id) => controls[id],
    querySelectorAll: (selector) => selector === "[data-key]" ? buttons : [],
  };
  runInNewContext(await readFile(join(ui, "access.js"), "utf8"), { window, document });
  return { calls, controls, buttons, byKey: (key) => buttons.find((b) => b.dataset.key === key) };
}

test("opening and skipping are inert, and the combined check is always read-only", async () => {
  let active = 0, peak = 0;
  const { calls, controls, buttons, byKey } = await panel(async (key) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    if (key === "Downloads") throw Error("offline");
    return key.endsWith(":write") ? "writable" : "listed";
  });
  assert.equal(calls.length, 0);
  assert.equal(buttons.length, 6);
  await Promise.all([controls.all.onclick(), byKey("Desktop:write").onclick()]);
  assert.equal(peak, 1);
  assert.deepEqual(calls, ["Documents", "Desktop", "Downloads"]);
  assert.match(controls.hint.textContent, /2 \/ 3/u);
  assert.equal(byKey("Downloads").label.textContent, "无法验证");
  assert.equal(byKey("Documents:write").label.textContent, "未检查");
  await byKey("Documents:write").onclick();
  assert.equal(calls.at(-1), "Documents:write");
  assert.equal(byKey("Documents:write").label.textContent, "试写成功");
  await byKey("Documents").onclick();
  assert.equal(byKey("Documents:write").label.textContent, "未检查");
  await controls.close.onclick();
  assert.equal(calls.at(-1), "close");
  const skipped = await panel(() => undefined);
  await skipped.controls.close.onclick();
  assert.deepEqual(skipped.calls, ["close"]);
});

test("settings, missing folders and uncertain cleanup grant no access", async () => {
  const { controls, calls, byKey } = await panel((key) => ({
    settings: "opened", Documents: "listed", "Documents:write": "cleanup",
    Desktop: "missing", "Desktop:write": "listed", "Downloads:write": "denied",
  })[key]);
  await byKey("Desktop").onclick();
  assert.equal(byKey("Desktop").label.textContent, "目录不存在");
  await byKey("Desktop:write").onclick();
  assert.equal(byKey("Desktop:write").label.textContent, "无法验证");
  await byKey("Downloads:write").onclick();
  assert.equal(byKey("Downloads:write").label.textContent, "未获允许");
  await byKey("Documents").onclick();
  await byKey("Documents:write").onclick();
  assert.match(controls.hint.textContent, /清理未确认/u);
  await controls.settings.onclick();
  assert.equal(calls.at(-1), "settings");
  assert.equal(byKey("Documents").label.textContent, "未检查");
  assert.equal(byKey("Documents:write").label.textContent, "清理未确认");
  assert.match(controls.hint.textContent, /复查/u);
});

test("a folder that can only be listed must never appear writable", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "access-split-")));
  const docs = join(home, "Documents");
  await mkdir(docs);
  t.after(async () => {
    await chmod(docs, 0o700);
    await rm(home, { recursive: true, force: true });
  });
  const helper = binary();
  const existing = join(docs, "kept.md");
  await writeFile(existing, "unchanged");
  await chmod(docs, 0o500);
  await assert.rejects(writeFile(join(docs, "blocked"), "x", { flag: "wx" }), { code: "EACCES" });
  assert.equal(await probe("Documents", home, helper), "listed");
  assert.equal(await probe("Documents:write", home, helper), "denied");
  await chmod(docs, 0o700);
  assert.equal(await probe("Documents:write", home, helper), "writable");
  await chmod(docs, 0o500);
  assert.equal(await probe("Documents:write", home, helper), "denied");
  assert.deepEqual(await readdir(docs), ["kept.md"]);
  assert.equal(await readFile(existing, "utf8"), "unchanged");
});

test("closing the panel aborts its probe without blocking the next panel", async () => {
  const { EventEmitter } = await import("node:events");
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const module = { exports: {} };
  const checks = [];
  let handler, current;
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      current = this;
      this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {} });
    }
    loadFile(path) { this.webContents.mainFrame = { url: require("node:url").pathToFileURL(path).href }; }
    close() { this.emit("closed"); }
  }
  const ipcMain = {
    handle(_name, callback) { handler = callback; },
    removeHandler() { handler = undefined; },
  };
  const source = await readFile(join(ui, "access.cjs"), "utf8");
  // Defer the native helper, including its response to cancellation.
  runInNewContext(source.replace("await import(", "await load("), {
    module, __dirname: ui, AbortController,
    require: (name) => name === "electron" ? { BrowserWindow, ipcMain } : require(name),
    load: async () => ({
      probe(_key, _home, _helper, signal) {
        const check = Promise.withResolvers();
        checks.push({ ...check, signal });
        return check.promise;
      },
    }),
  });
  function ask(key) {
    const sender = current.webContents;
    return handler({ sender, senderFrame: sender.mainFrame }, key);
  }
  module.exports.openAccess({ filesHome: ui });
  const old = ask("Documents");
  await new Promise(setImmediate);
  await ask("close");
  assert.equal(checks[0].signal.aborted, true);
  module.exports.openAccess({ filesHome: ui });
  const fresh = ask("Desktop");
  await new Promise(setImmediate);
  assert.equal(checks.length, 2);
  checks[0].resolve("error");
  await old;
  assert.equal(await ask("Downloads"), "error");
  assert.equal(checks[1].signal.aborted, false);
  checks[1].resolve("listed");
  assert.equal(await fresh, "listed");
  current.close();
});

test("accessibility status stays separate from files and never claims a successful read", async () => {
  const answers = ["trusted", "opened", "denied", "private text", "listed"];
  const { calls, controls, buttons } = await panel(() => answers.shift());
  const status = controls["title-status"];
  await controls.titles.onclick();
  assert.equal(status.textContent, "已授权");
  assert.match(controls.hint.textContent, /查询时核验/u);
  await controls["title-settings"].onclick();
  assert.equal(status.textContent, "未检查");
  await controls.titles.onclick();
  assert.equal(status.textContent, "未获允许");
  for (let i = 0; i < 2; i++) {
    await controls.titles.onclick();
    assert.equal(status.textContent, "无法验证");
  }
  assert.ok(buttons.every((cell) => cell.label.textContent === "未检查"));
  assert.deepEqual(calls, ["titles", "title-settings", "titles", "titles", "titles"]);
});
test("the accessibility probe accepts only a single check status from the helper", mac, async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "probe-ax-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "probe");
  for (const response of ["trusted", "denied", "listed", "trusted\\nprivate", "trusted "]) {
    await writeFile(path, "#!/bin/sh\n[ \"$#\" = 1 ] && [ \"$1\" = check ] || exit 2\nprintf '" + response + "\\n'\n", { mode: 0o700 });
    assert.equal(await checkTitles(path), ["trusted", "denied"].includes(response) ? response : "error");
  }
  assert.equal(await checkTitles("probe"), "error");
});
