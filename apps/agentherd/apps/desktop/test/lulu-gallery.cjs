// Real Chromium images and React UI with the existing offline host fixture.
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");

const temp = fs.mkdtempSync(path.join(app.getPath("temp"), "lulu-gallery-"));
app.setPath("userData", temp);
app.dock?.hide();
const root = path.join(__dirname, "../out/renderer");
const expected = [
  ["慢慢仰头", "resting-slow-look-up-local.webp", "7.1"],
  ["背手发呆", "resting-hands-back-local.webp", "5.2"],
].filter(([, file]) => fs.existsSync(path.join(root, "assets", file)));

async function run() {
  assert.equal(
    expected.length,
    Number(process.argv.find((arg) => arg.startsWith("--expect="))?.split("=")[1] ?? 0),
    "unexpected local preview count",
  );
  const win = new BrowserWindow({
    width: 475,
    height: 640,
    frame: false,
    show: false,
    transparent: true,
    webPreferences: {
      preload: path.join(__dirname, "lulu-window-preload.cjs"),
      partition: "lulu-gallery-test",
      backgroundThrottling: false,
    },
  });
  const wc = win.webContents;
  const js = (source) => wc.executeJavaScript(source);
  async function wait(source) {
    const end = Date.now() + 5000;
    while (!(await js(source))) {
      if (Date.now() > end)
        throw Error(
          "Gallery timeout: " +
            source +
            " " +
            (await js(
              "[Math.random(), ...[...document.querySelectorAll('.lulu-motion img')].map(img=>img.src.split('/').pop())]",
            )),
        );
      await sleep(40);
    }
  }
  const active =
    "Array.from(document.querySelectorAll('.lulu-motion img')).find(i=>i.complete && i.naturalWidth && getComputedStyle(i).opacity==='1')?.src";
  const open = async () => {
    await wait("!!document.querySelector('.pet-figure')");
    await js(`(()=>{const p=document.querySelector('.pet-figure');
      for(const event of ['pointerdown','pointerup'])p.dispatchEvent(new PointerEvent(event,
      {pointerId:7,button:0,screenX:100,screenY:40,bubbles:true}));})()`);
    await wait("!!document.querySelector('.lulu-library')");
    await js("document.querySelector('.lulu-library').click()");
    await wait("!!document.querySelector('.lulu-grid button')");
  };
  const click = async (name) => {
    const btn = `Array.from(document.querySelectorAll('.lulu-grid button')).find(b=>b.firstChild.textContent===${JSON.stringify(name)})`;
    await wait(`!!${btn}`);
    await js(`${btn}.click()`);
    await wait(
      `document.querySelector('.lulu-preview strong')?.textContent===${JSON.stringify(name)}`,
    );
  };
  const load = () => win.loadFile(path.join(root, "pet.html"));
  await load();
  await wait("!!document.querySelector('.lulu-motion')");
  const reduced = await js("matchMedia('(prefers-reduced-motion: reduce)').matches");
  // Force each additional pose at startup, then remove the override before normal UI tests.
  if (!reduced && expected.length) {
    wc.debugger.attach();
    await wc.debugger.sendCommand("Page.enable");
    for (const [i, [, file]] of expected.entries()) {
      const random = (4 + i + 0.5) / (4 + expected.length);
      const { identifier } = await wc.debugger.sendCommand(
        "Page.addScriptToEvaluateOnNewDocument",
        {
          source: `Math.random = () => ${random}`,
        },
      );
      await load();
      await wait(`${active}?.endsWith('/${file}')`);
      await wc.debugger.sendCommand("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      console.log("Automatic initial rest", file);
    }
    wc.debugger.detach();
  }
  const prefs = JSON.stringify({ pace: "quiet", muted: ["wave", "snack"] });
  await js(`localStorage.setItem('lulu.idle.v1',${JSON.stringify(prefs)})`);
  await load();
  await open();
  assert.equal(await js("document.querySelector('.lulu-tuning select').value"), "quiet");
  const count = () => js("document.querySelectorAll('.lulu-grid button').length");
  assert.equal(await count(), expected.length || 15);
  if (reduced) {
    await click(expected[0]?.[0] ?? "坐着等候");
    await wait(`${active}?.includes('/lulu-')`);
    assert.equal(await js("!!document.querySelector('.lulu-preview img')"), false);
    console.log("Reduced motion keeps the gallery and portrait still");
    return;
  }
  for (const [name, file, seconds] of expected) {
    await click(name);
    await wait(`${active}?.endsWith('/${file}')`);
    await wait(`document.querySelector('.lulu-preview img')?.naturalWidth===192`);
    assert.equal(
      await js("document.querySelector('.lulu-preview small').textContent"),
      `待机 · ${seconds} 秒`,
    );
    assert.equal(await js("!!document.querySelector('.lulu-tuning input')"), false);
    await sleep(240);
    console.log("Loaded both gallery and pet", name, file);
  }
  await js("document.querySelectorAll('.lulu-filters button')[1].click()");
  await wait(`document.querySelectorAll('.lulu-grid button').length===${38 + expected.length}`);
  for (const [name, id] of [
    ["坐着等候", "12024"],
    ["抬头眨眼", "11994"],
  ]) {
    await click(name);
    await wait(`${active}?.includes('/resting-${id}-')`);
  }
  await click("挥手");
  await wait("document.querySelector('.lulu-tuning input')?.checked===false");
  const event = (topic, data) => wc.send("event", { topic, data });
  event("tasks", {
    tasks: [
      {
        id: "a",
        stage: "working",
        agent: "pi",
        title: "Test",
        lastReport: "",
        startedAt: new Date().toISOString(),
      },
    ],
    items: [],
  });
  await wait(`${active}?.includes('/working-')`);
  await click(expected[0]?.[0] ?? "坐着等候");
  await wait("document.querySelector('.lulu-preview')?.textContent.includes('忙碌')");
  const pet = (pending) => event("pet", { connected: true, pending, history: [], cards: [] });
  pet([{ target: "a", title: "需要确认", body: "", options: [] }]);
  await wait(`${active}?.includes('/waiting-')`);
  await click(expected.at(-1)?.[0] ?? "抬头眨眼");
  await sleep(300);
  assert.ok((await js(active)).includes("/waiting-"));
  pet([]);
  await wait(`${active}?.includes('/working-')`);
  event("tasks", { tasks: [], items: [] });
  await wait(`${active}?.includes('/resting-')`);
  assert.equal(await js("localStorage.getItem('lulu.idle.v1')"), prefs);
  console.log(
    "Gallery totals, names, preferences, work and approval priority passed",
    await count(),
  );

  // Fail a real image request in this isolated test window. The incoming layer must reset.
  await click("挥手");
  await wait(`${active}?.includes('/resting-11938-')`);
  await wc.session.clearCache();
  const target = expected[0]?.[1] ?? "resting-12024-";
  wc.session.webRequest.onBeforeRequest((details, done) => {
    done({ cancel: details.url.includes(target) });
  });
  await click(expected[0]?.[0] ?? "坐着等候");
  await wait(`${active}?.includes('/lulu-')`);
  assert.equal(
    await js(
      "Array.from(document.querySelectorAll('.lulu-motion img')).find(i=>getComputedStyle(i).opacity==='1').style.transform",
    ),
    "none",
  );
  wc.session.webRequest.onBeforeRequest(null);
  console.log("Broken image fell back to the portrait");
}
app
  .whenReady()
  .then(run)
  .then(() => app.quit())
  .catch((err) => {
    console.error(err);
    app.exit(1);
  });
app.on("quit", () => fs.rmSync(temp, { recursive: true, force: true }));
