// Run with Node after building the desktop. Only the real pet renderer and
// preload run in Electron. The app entry point, transports and model are absent.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const workspace = join(import.meta.dirname, "../../apps/agentherd");
const desktop = join(workspace, "apps/desktop");
const load = createRequire(join(desktop, "package.json"));
const pet = join(desktop, "out/renderer/pet.html");
const preload = join(desktop, "out/preload/index.cjs");
const question = "哪个岗位？";

if (!process.versions.electron) {
  // Avoid Electron's automatic downloader. Only use an existing Mac runtime.
  const dist = process.env.ELECTRON_OVERRIDE_DIST_PATH ??
    join(dirname(load.resolve("electron/package.json")), "dist");
  const binary = join(dist, "Electron.app/Contents/MacOS/Electron");
  if (![binary, pet, preload].every(existsSync))
    throw Error("Prepare Electron and build the desktop before running this replay.");
  const out = mkdtempSync(join(tmpdir(), "lulu-job-evidence-"));
  const home = mkdtempSync(join(tmpdir(), "lulu-job-fixture-"));
  try {
    execFileSync(binary, [import.meta.filename], {
      timeout: 35000, stdio: "inherit",
      env: { HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin", LULU_JOB_OUTPUT: out },
    });
    console.log("Offline replay evidence", out);
  } finally {
    // Only this invocation's internally created fixture, never a supplied profile.
    rmSync(home, { recursive: true, force: true });
  }
} else {
  const out = process.env.LULU_JOB_OUTPUT;
  if (!out || !process.env.HOME || process.env.HOME !== process.env.TMPDIR)
    throw Error("Start this replay with Node.");
  const { app, BrowserWindow, ipcMain, session } = load("electron");
  app.setPath("userData", process.env.HOME);
  app.setPath("sessionData", process.env.HOME);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("disable-background-networking");
  app.dock?.hide();
  app.whenReady().then(async () => {
    const { tsImport } = load("tsx/esm/api");
    const { jobDemo } = await tsImport(join(workspace, "packages/host/test/job-demo.ts"), import.meta.url);
    session.defaultSession.webRequest.onBeforeRequest(
      { urls: ["https://*/*", "http://*/*", "ws://*/*", "wss://*/*"] },
      (_, done) => done({ cancel: true }),
    );
    const win = new BrowserWindow({
      width: 456, height: 710, show: false, frame: false,
      webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false, offscreen: true },
    });
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-navigate", (event) => event.preventDefault());
    const js = (code) => wc.executeJavaScript(code);
    const visible = () => js("document.body.innerText");
    const capture = async (name) => {
      await delay(450);
      const image = await wc.capturePage();
      assert(!image.isEmpty());
      writeFileSync(join(out, name + ".png"), image.toPNG());
    };
    let host, loaded;
    ipcMain.handle("host:connected", (event) => event.sender === wc && !!host);
    ipcMain.handle("host:call", (event, method, args) => {
      assert.equal(event.sender, wc);
      if (method === "pet") {
        loaded = true;
        return host.pet();
      }
      if (method === "status" || method === "tasks") return host[method]();
      if (method === "petSay" && args[0] === question && !args[1]?.length) return host.petSay(question);
      throw Error("No command access in this replay.");
    });

    const records = [];
    mock.timers.enable({ apis: ["Date"] });
    for (const [name, city] of [["A", "武汉也可以"], ["B", "只看南京"]]) {
      mock.timers.setTime(new Date(2026, 10, 29, 10).getTime());
      const demo = jobDemo(city);
      host = demo.host;
      await host.start();
      mock.timers.setTime(new Date(2026, 11, 1, 8).getTime());
      demo.enable();
      const seen = new Set();
      const off = host.onEvent((event) => {
        if (event.topic !== "pet") return;
        if (event.data.last?.discoveryCodes?.length) seen.add(event.data.last.id);
        wc.send("host:event", event);
      });
      try {
        loaded = false;
        await win.loadFile(pet);
        await until(() => loaded, "pet connected");
        await delay(300);
        assert(!host.discovery().paired && !host.pet().last);
        assert(!(await visible()).includes("引用发现"));
        if (name === "A") await capture("before");
        // On reconnect the normal scheduler sees that six hours elapsed.
        mock.timers.setTime(new Date(2026, 11, 1, 14).getTime());
        await host.reconnect();
        await until(() => host.discovery().last?.trigger === "due" && !host.discovery().running, "scheduled check");
        const { last, items } = host.discovery();
        const posts = () => host.pet().history.filter((p) => p.discoveryCodes);
        assert.equal(demo.comparisons.length, 1);
        const comparison = demo.comparisons[0];
        const record = { name, city, comparison, last, requests: demo.replay.requests,
          replies: demo.replay.replies, invitations: posts().length };
        if (name === "A") {
          assert.equal(last.outcome, "verified");
          assert.equal(comparison.kind, "match");
          assert.equal(comparison.requested, "武汉");
          assert.equal(seen.size, 1);
          assert.equal(posts().length, 1);
          const [item] = items;
          assert.equal(item.version, comparison.version);
          assert.equal(item.id, comparison.id);
          assert.equal(item.decision, "digest");
          assert(item.messageId);
          await until(async () => (await visible()).includes("引用发现 " + item.messageId), "automatic invitation");
          assert((await visible()).includes(posts()[0].text));
          await capture("invitation");
          await js(`(() => {
            const el = document.querySelector(".pet-input");
            Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, ${JSON.stringify(question)});
            el.dispatchEvent(new Event("input", { bubbles: true }));
          })()`);
          const send = 'document.querySelector(\'[aria-label="发送"]:not(:disabled)\')';
          await until(() => js("!!" + send), "send button");
          await js(send + ".click()");
          await until(async () => (await visible()).includes(item.opportunity.title), "job reply");
          record.history = posts();
          assert.equal(record.history.length, 3);
          const rendered = await js("Array.from(document.querySelectorAll('.pet-reply')).at(-1).innerText");
          for (const part of [item.messageId, item.fact, item.opportunity.requirement, "模拟原文"])
            assert(rendered.includes(part));
          await capture("answer");
        } else {
          assert.equal(last.outcome, "empty");
          assert.equal(comparison.kind, "conflict");
          assert.equal(comparison.requested, "南京");
          assert.equal(comparison.location, "武汉");
          assert.equal(comparison.id, records[0].comparison.id);
          assert.equal(comparison.version, records[0].comparison.version);
          assert.deepEqual(record.replies, records[0].replies);
          assert.deepEqual(record.requests, records[0].requests);
          assert.equal(items.length, 0);
          await capture("silent");
          assert.equal(seen.size, 0);
          assert.equal(posts().length, 0);
          assert(!(await visible()).includes("引用发现"));
        }
        records.push(record);
      } finally {
        off();
        await host.stop();
      }
    }
    writeFileSync(join(out, "observations.json"), JSON.stringify(records, null, 2));
    win.destroy();
  }).then(() => app.exit(0)).catch((error) => {
    console.error(error.message);
    app.exit(1);
  });
}

async function until(predicate, label) {
  for (let n = 0; n < 120; n++) {
    if (await predicate()) return;
    await delay(40);
  }
  throw Error("Not observed: " + label);
}
