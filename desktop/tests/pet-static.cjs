// Offline check for people who turn off motion in System Settings. Run from
// desktop with the flag so Chromium reports prefers-reduced-motion: reduce:
//   ./node_modules/.bin/electron --force-prefers-reduced-motion tests/pet-static.cjs
const { app, BrowserWindow, ipcMain } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

app.setPath("userData", fs.mkdtempSync(path.join(app.getPath("temp"), "lulu-static-")));
const handlers = {
  history: () => [],
  folder: () => null,
  sessions: () => [],
  documentInfo: () => null,
  tasks: () => [],
  overview: () => ({ memories: [], reminders: [] }),
  switchSession: () => [],
  deleteSession: () => [],
  search: () => [],
  pauseReminder: () => {},
  resumeReminder: () => {},
  cancelReminder: () => {},
  forget: () => {},
  send: () => new Promise(() => {}),
  stop: () => true,
};
for (const [method, fn] of Object.entries(handlers))
  ipcMain.handle(method, (_, value) => fn(value));
ipcMain.on("collapse", () => {});
ipcMain.on("drag", () => {});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

app
  .whenReady()
  .then(async () => {
    const win = new BrowserWindow({
      width: 402,
      height: 620,
      frame: false,
      show: false,
      transparent: true,
      webPreferences: {
        preload: path.join(__dirname, "../preload.cjs"),
        backgroundThrottling: false,
        sandbox: true,
        contextIsolation: true,
      },
    });
    const wc = win.webContents;
    const run = code => wc.executeJavaScript(code);
    await win.loadFile(path.join(__dirname, "../renderer/index.html"));
    const deadline = Date.now() + 8000;
    while (!(await run("!draft.disabled"))) {
      if (Date.now() > deadline) throw Error("Timed out waiting for the pet");
      await sleep(25);
    }
    await sleep(400);

    assert.equal(
      await run("matchMedia('(prefers-reduced-motion: reduce)').matches"),
      true,
    );
    assert.match(
      await run("document.querySelector('#pet img').src"),
      /\/lulu\.png$/,
    );
    assert.equal(
      await run("document.querySelector('#pet img').naturalWidth > 0"),
      true,
    );
    assert.equal(await run("document.getElementById('pet').dataset.mood"), "resting");
    // The state logic still runs; only the animated clips are replaced by the
    // static portrait, so the image source must stay on lulu.png.
    wc.send("waiting", true);
    const waitMood = async name => {
      const end = Date.now() + 1500;
      while ((await run("document.getElementById('pet').dataset.mood")) !== name) {
        if (Date.now() > end) throw Error("Timed out waiting for mood " + name);
        await sleep(25);
      }
    };
    await waitMood("waiting");
    assert.match(
      await run("document.querySelector('#pet img').src"),
      /\/lulu\.png$/,
    );
    wc.send("waiting", false);
    await waitMood("resting");

    console.log("Passed reduced motion: static portrait with the same mood logic.");
    app.quit();
  })
  .catch(error => {
    console.error(error);
    app.exit(1);
  });
