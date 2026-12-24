// Run with Electron. Exercise the real first-run renderer and preload,
// without reading a profile, pairing a phone or starting a Host.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { app, BrowserWindow, ipcMain } = require("electron");

const dir = fs.mkdtempSync(join(tmpdir(), "lulu-welcome-"));
const candidate = process.env.LULU_TEST_CANDIDATE;
const setup = candidate
  ? fs.realpathSync(join(candidate, "Contents/Resources/app/setup"))
  : join(__dirname, "..");
app.setPath("userData", dir);
app.once("quit", () => fs.rmSync(dir, { recursive: true, force: true }));

async function check() {
  const requests = [];
  ipcMain.handle("setup:request", (_, action) => {
    requests.push(action);
    assert.equal(action, "status");
    return { configured: true, paired: true, model: "本机示例" };
  });
  const win = new BrowserWindow({
    show: false, width: 920, height: 640, minWidth: 760, minHeight: 570,
    backgroundColor: "#181818", titleBarStyle: "hiddenInset",
    webPreferences: {
      preload: join(setup, "preload.cjs"),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  await win.loadFile(join(setup, "index.html"));
  const run = (fn) => win.webContents.executeJavaScript("(" + fn + ")()");
  const summary = () => run(() => {
    const get = (id) => document.getElementById(id);
    const visible = (id) => get(id).getClientRects().length > 0;
    return {
      scope: get("scope").innerText,
      summary: get("summary").innerText,
      permissions: visible("permissions"),
      start: get("start").innerText,
      onScreen: visible("scope") && visible("start") &&
        get("start").getBoundingClientRect().bottom <= innerHeight &&
        document.documentElement.scrollWidth <= innerWidth,
    };
  });
  await run(async () => {
    await document.getElementById("begin").onclick();
    document.getElementById("test").click();
    document.getElementById("paired").click();
  });
  const phone = await summary();
  assert.match(phone.scope, /引用.*审批.*完整选项/);
  assert.match(phone.scope, /无法引用.*「待审批」/);
  assert.doesNotMatch(phone.scope, /回复「同意」/);
  assert.match(phone.scope, /本人微信/);
  assert.equal(phone.permissions, true);
  assert.match(phone.summary, /已选择微信档案/);
  assert.match(phone.start, /微信/);
  assert.ok(phone.onScreen, "phone action must fit the default setup window");
  if (process.env.LULU_WELCOME_CAPTURE) {
    // Hidden windows can finish the DOM update before Chromium has
    // submitted a frame. Wait for the selected profile to be painted.
    await run(async () => {
      await document.fonts.ready;
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    });
    const image = await win.webContents.capturePage();
    assert.ok(!image.isEmpty(), "setup capture must contain a frame");
    fs.writeFileSync(process.env.LULU_WELCOME_CAPTURE, image.toPNG());
  }
  win.setSize(760, 570);
  await run(() => new Promise((resolve) => {
    if (innerWidth === 760 && innerHeight === 570) return resolve();
    const timer = setTimeout(() => resolve(), 3000);
    window.addEventListener("resize", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  }));
  assert.deepEqual(await run(() => [innerWidth, innerHeight]), [760, 570]);
  assert.ok((await summary()).onScreen, "phone action must fit the smallest setup window");
  await run(() => {
    document.querySelector("section:not([hidden]) .back").click();
    document.getElementById("skip").click();
  });
  const local = await summary();
  assert.match(local.summary, /仅使用桌面/);
  assert.doesNotMatch(local.summary, /微信/);
  assert.match(local.scope, /独立桌面档案/);
  assert.doesNotMatch(local.scope, /待审批|完整选项/);
  assert.equal(local.start, "打开桌宠");
  assert.ok(local.onScreen);
  assert.deepEqual(requests, ["status"]);
  console.log("PASS paired approval guidance and desktop-only back navigation");
  win.destroy();
}

app.whenReady().then(check).then(() => app.quit(), (err) => {
  console.error(err);
  app.exit(1);
});
