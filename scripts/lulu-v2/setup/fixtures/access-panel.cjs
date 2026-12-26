// Run with Electron on macOS. Real panel, preload, IPC and Swift helper.
// Both entry points use disposable folders. Never open System Settings.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { app, BrowserWindow, shell } = require("electron");
const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lulu-access-ui-")));
const capture = process.env.LULU_ACCESS_CAPTURE;
const candidate = process.env.LULU_TEST_CANDIDATE;
const resources = candidate
  ? fs.realpathSync(join(candidate, "Contents/Resources"))
  : join(base, "resources");
const setup = join(resources, "app/setup");
const source = join(__dirname, "..");
const home = join(base, "home");
const root = join(base, "profile");
const docs = join(home, "Documents");
const desktop = join(home, "Desktop");
const downloads = join(home, "Downloads");
for (const dir of [home, root, docs, desktop, downloads]) fs.mkdirSync(dir);
app.setPath("userData", root);
app.dock?.hide();
app.on("window-all-closed", () => {});
app.on("browser-window-created", (_, win) => {
  win.show = () => {};
  win.focus = () => {};
  win.webContents.setBackgroundThrottling(false);
});

async function run() {
  const trial = join(resources, "trial");
  if (!candidate) {
    const target = join(trial, "scripts/lulu-v2/setup");
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(join(source, "access.mjs"), join(target, "access.mjs"));
    fs.mkdirSync(setup, { recursive: true });
    for (const name of ["access.cjs", "access-preload.cjs", "access.html", "access.js", "style.css"])
      fs.copyFileSync(join(source, name), join(setup, name));
    execFileSync("/usr/bin/xcrun", ["swiftc",
      join(source, "../../../apps/agentherd/apps/desktop/native/LuluFiles.swift"),
      "-o", join(trial, "LuluFiles"),
    ]);
    execFileSync("/usr/bin/xcrun", ["swiftc", "-parse-as-library",
      join(source, "../../../apps/agentherd/apps/desktop/native/LuluTitles.swift"),
      "-o", join(trial, "LuluTitles"),
    ]);
  }
  const { openAccess } = require(join(setup, "access.cjs"));
  let settings = 0;
  shell.openExternal = async (uri) => {
    assert.equal(uri, "x-apple.systempreferences:com.apple.preference.security?Privacy_" +
      ["Accessibility", "FilesAndFolders"][settings]);
    settings++;
  };
  const parent = new BrowserWindow({ show: false });
  const open = async (fromSetup) => {
    const created = once(app, "browser-window-created");
    openAccess({ filesHome: home, root }, fromSetup ? parent : undefined);
    const [, win] = await created;
    const wc = win.webContents;
    if (wc.isLoadingMainFrame() || !wc.getURL()) await once(wc, "did-finish-load");
    assert.equal(win.isModal(), fromSetup);
    const js = (code) => wc.executeJavaScript(code);
    const wait = async (code) => {
      const limit = Date.now() + 8000;
      while (!(await js(code))) {
        if (Date.now() > limit) throw Error("Panel timeout: " + code);
        await delay(30);
      }
    };
    const click = async (selector) => {
      await js("document.querySelector(" + JSON.stringify(selector) + ").click()");
      await wait("!document.getElementById('all').disabled");
    };
    const values = () => js("Array.from(document.querySelectorAll('[data-key]'), b => b.dataset.status || '')");
    const close = async () => {
      const done = once(win, "closed");
      await js("document.getElementById('close').click()").catch(() => {});
      await done;
    };
    const shot = async (name) => {
      assert.equal(await js("document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth"), true);
      assert.ok(await js("Array.from(document.querySelectorAll('button')).every(b => b.scrollWidth <= b.clientWidth + 1)"));
      if (!capture) return;
      await delay(120);
      await wc.capturePage();
      fs.writeFileSync(join(capture, name + ".png"), (await wc.capturePage()).toPNG());
    };
    assert.equal(await js("typeof window.access"), "function");
    assert.equal(await js("typeof window.require"), "undefined");
    assert.equal(await js("new Set(Array.from(document.querySelectorAll('[data-key]'), b => b.getAttribute('aria-label'))).size"), 6);
    assert.ok(await js("Array.from(document.querySelectorAll('[data-key]')).every(b => b.querySelector('span') === document.getElementById(b.getAttribute('aria-describedby')))"));
    assert.deepEqual(await values(), Array(6).fill(""));
    assert.equal(await js("window.access('/tmp/untrusted:write')"), "error");
    return { js, shot, close, click, values };
  };
  const kept = join(docs, "private-name.md");
  fs.writeFileSync(kept, "unchanged");
  fs.chmodSync(docs, 0o500);
  try {
    const modal = await open(true);
    await modal.shot("access-start");
    const before = fs.statSync(desktop, { bigint: true }).mtimeNs;
    await modal.click("#all");
    assert.equal(fs.statSync(desktop, { bigint: true }).mtimeNs, before);
    assert.deepEqual(await modal.values(), ["listed", "", "listed", "", "listed", ""]);
    await modal.click('[data-key="Documents:write"]');
    await modal.click('[data-key="Desktop:write"]');
    assert.deepEqual(await modal.values(), ["listed", "denied", "listed", "writable", "listed", ""]);
    assert.equal(await modal.js("document.body.innerText.includes('private-name')"), false);
    assert.equal(await modal.js("document.querySelector('#title-status').textContent"), "未检查");
    assert.equal(await modal.js("window.access('titles --read')"), "error");
    await modal.click("#titles");
    assert.match(await modal.js("document.querySelector('#title-status').textContent"), /^(已授权|未获允许)$/u);
    await modal.shot("access-results");
    await modal.click("#title-settings");
    assert.equal(settings, 1);
    assert.equal(await modal.js("document.querySelector('#title-status').textContent"), "未检查");
    assert.deepEqual(await modal.values(), ["listed", "denied", "listed", "writable", "listed", ""]);
    await modal.click("#settings");
    assert.equal(settings, 2);
    assert.deepEqual(await modal.values(), Array(6).fill(""));
    await modal.close();
    const dock = await open(false);
    fs.chmodSync(docs, 0o700);
    await dock.click('[data-key="Documents:write"]');
    assert.deepEqual(await dock.values(), ["", "writable", "", "", "", ""]);
    assert.equal(fs.readFileSync(kept, "utf8"), "unchanged");
    assert.deepEqual(fs.readdirSync(docs), ["private-name.md"]);
    assert.deepEqual(fs.readdirSync(desktop), []);
    await dock.close();
    console.log("access panel: setup modal, read-only batch, denied write, successful write, separate accessibility check, settings reset and Dock reopen passed");
  } finally {
    fs.chmodSync(docs, 0o700);
    parent.destroy();
  }
}
app.whenReady().then(run).then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});
app.on("quit", () => fs.rmSync(base, { recursive: true, force: true }));
