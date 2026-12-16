// Electron integration test, separate host, profile, Chromium session and hidden windows.
const { app, BrowserWindow, Notification } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");
const temp = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "lulu-recover-"));
const home = path.join(temp, "profile");
process.env.HOME = temp;
process.env.AGENTHERD_HOME = home;
process.env.AGENTHERD_HOST_ENTRY = path.join(temp, "fixture.mjs");
app.setAppPath(path.resolve(__dirname, ".."));
app.dock?.hide();
app.on("browser-window-created", (_, w) => {
  w.show = () => {};
  w.showInactive = () => {};
});
Notification.prototype.show = () => {};
const entry = path.resolve(__dirname, "../../../packages/host/bin/host.ts");
fs.writeFileSync(
  process.env.AGENTHERD_HOST_ENTRY,
  `
import fs from "node:fs";
import {join} from "node:path";
const base=process.env.HOME;
await import(${JSON.stringify(require("node:url").pathToFileURL(entry).href)});
fs.appendFileSync(join(base,"starts"),"x");
const marker=join(base,"exit-once");
setInterval(()=>{if(fs.existsSync(marker)){fs.unlinkSync(marker);process.exit(27)}},100);
`,
);
async function wait(label, check) {
  const until = Date.now() + 25000;
  while (Date.now() < until) {
    if (await check()) return;
    await sleep(150);
  }
  throw Error(label);
}
async function run() {
  await import("../out/main/index.js");
  const pet = () =>
    BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/pet.html"));
  await wait("hidden pet", () => pet());
  const js = (s) => pet().webContents.executeJavaScript(s);
  await wait("ready", () => js("!!window.agentherd?.host"));
  await js("window.events=[];window.agentherd.onConnection(on=>window.events.push(on));true");
  assert.equal(await js("(async()=> (await window.agentherd.host.status()).home)()"), home);
  await js("window.agentherd.host.petSay('/每日预算 1.25')");
  fs.writeFileSync(path.join(temp, "exit-once"), "1");
  await wait("disconnect then recovery", () =>
    js("window.events.join(',').includes('false,true')"),
  );
  assert.equal(
    await js("(async()=> (await window.agentherd.host.pet(true)).meter.dailyUSD)()"),
    1.25,
  );
  await sleep(1600);
  assert.equal(fs.readFileSync(path.join(temp, "starts"), "utf8"), "xx");
  console.log("Recovered once; local budget persisted");
}
app.on("quit", () => fs.rmSync(temp, { recursive: true, force: true }));
run()
  .then(() => app.quit())
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
    app.quit();
  });
