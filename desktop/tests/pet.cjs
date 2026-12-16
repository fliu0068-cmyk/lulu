// Offline check for state clips, variants and idle activities. Uses the real
// preload and renderer with mocked IPC; no database or network is touched.
// Run from desktop:
//   ./node_modules/.bin/electron tests/pet.cjs
const { app, BrowserWindow, ipcMain } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

const temp = fs.mkdtempSync(path.join(app.getPath("temp"), "lulu-pet-"));
app.setPath("userData", temp);

const PAGE = path.join(__dirname, "../renderer/index.html");
const PRELOAD = path.join(__dirname, "../preload.cjs");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let sendResolve, sendReject;
let stopCalls = 0;
let dragCalls = 0;
let collapsed = false;
const handlers = {
  history: () => [],
  folder: () => null,
  sessions: () => [{ id: 1, title: "动画检查", active: true }],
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
  send: () =>
    new Promise((resolve, reject) => {
      sendResolve = resolve;
      sendReject = reject;
    }),
  stop: () => {
    stopCalls++;
    sendResolve?.({ content: "已停止", stopped: true });
    return true;
  },
};
for (const [method, fn] of Object.entries(handlers))
  ipcMain.handle(method, (_, value) => fn(value));
ipcMain.on("collapse", (_, state) => {
  collapsed = state;
});
ipcMain.on("drag", () => {
  dragCalls++;
});

async function openWindow() {
  const win = new BrowserWindow({
    width: 402,
    height: 620,
    frame: false,
    show: false,
    transparent: true,
    webPreferences: {
      preload: PRELOAD,
      backgroundThrottling: false,
      sandbox: true,
      contextIsolation: true,
    },
  });
  const wc = win.webContents;
  // Enables the test-only hooks on window.__luluPetTest in poses.js.
  await win.loadFile(PAGE, { query: { "lulu-test": "1" } });
  const run = code => wc.executeJavaScript(code);
  const wait = async (code, ms = 4000) => {
    const deadline = Date.now() + ms;
    while (!(await run(code))) {
      if (Date.now() > deadline) throw Error("Timed out waiting for " + code);
      await sleep(25);
    }
  };
  return { win, wc, run, wait };
}

async function main() {
  const { wc, run, wait } = await openWindow();
  const mood = () => run("document.getElementById('pet').dataset.mood");
  const getManifest = () => run("window.__luluPetTest.getAnimations()");
  const getState = () => run("window.__luluPetTest.getState()");
  const submit = text =>
    run(`draft.value=${JSON.stringify(text)}; composer.requestSubmit(); true`);
  const waitMood = (name, ms) =>
    wait(`document.getElementById('pet').dataset.mood === ${JSON.stringify(name)}`, ms);
  const sourcesFor = async name => {
    const animations = await getManifest();
    const list = [];
    for (const view of animations[name] || []) list.push(view.src);
    if (name === "celebrate")
      for (const view of animations.greet || []) list.push(view.src);
    return [...new Set(list)];
  };
  const waitState = async (name, ms = 6000) => {
    await waitMood(name, ms);
    const sources = await sourcesFor(name);
    if (!sources.length) throw Error("no animation variants for " + name);
    await wait(
      `(() => {
        const img = document.getElementById('pet').querySelector('img');
        return ${JSON.stringify(sources)}.includes(img.getAttribute('src')) &&
          img.naturalWidth === 192;
      })()`,
      ms,
    );
  };

  await wait("!!window.__luluPetTest && !draft.disabled", 8000);
  assert.deepEqual(await run("window.__luluPetTest.getActivityRange()"), [20000, 60000]);
  const initial = await getManifest();
  for (const name of ["resting", "working", "waiting", "celebrate", "error", "sleeping"])
    assert.ok(Array.isArray(initial[name]) && initial[name].length > 0, name + " needs a clip");
  assert.ok(Array.isArray(initial.activities));
  // Keep scheduled activities out of the state tests; the runtime default was
  // checked above, and the activity section below restores a short delay.
  await run("window.__luluPetTest.setActivityRange(600000, 600000); true");
  await waitState("resting", 8000);
  assert.equal(await mood(), "resting");

  // Launch folded, then expand through the reveal event.
  wc.send("fold");
  await wait("document.body.classList.contains('collapsed')");
  assert.equal(collapsed, true);
  wc.send("expand");
  await wait("!document.body.classList.contains('collapsed')");
  assert.equal(collapsed, false);

  // Dragging moves the pet. The click emitted when the drag ends must not
  // greet or toggle the conversation.
  await run("document.getElementById('pet').setPointerCapture = () => {}; true");
  await run(`(() => {
    const pet = document.getElementById('pet');
    const at = (type, x, y, extra = {}) => pet.dispatchEvent(new PointerEvent(type, {bubbles: true, pointerId: 7, screenX: x, screenY: y, ...extra}));
    at('pointerdown', 10, 10, {button: 0, buttons: 1});
    at('pointermove', 40, 20, {buttons: 1});
    at('pointerup', 40, 20, {button: 0});
    pet.dispatchEvent(new MouseEvent('click', {bubbles: true, detail: 1}));
    return true;
  })()`);
  assert.ok(dragCalls > 0);
  await sleep(120);
  assert.equal(await mood(), "resting");
  assert.equal(collapsed, false);

  const initialPose = (await getState()).src;
  // Clicking greets with a jump and toggles the conversation (kept on request).
  await run("document.getElementById('pet').click(); true");
  await wait("document.body.classList.contains('collapsed')");
  assert.equal((await getState()).src, initialPose);
  assert.ok(await run("document.querySelector('#pet img').getAnimations().length > 0"));
  await run("document.getElementById('pet').click(); true");
  await wait("!document.body.classList.contains('collapsed')");
  assert.equal((await getState()).src, initialPose);

  // Observe the transition itself. A hidden Electron window may deliver its
  // animation completion after a fixed sleep or skip a whole frame under load.
  await run(`window.__sawFade = false;
    window.__fadeObserver = new MutationObserver(records => {
      if (records.some(r => [...r.addedNodes].some(n => n.classList?.contains('leaving'))))
        window.__sawFade = true;
    });
    window.__fadeObserver.observe(document.getElementById('pet'), {childList:true}); true`);
  wc.send("waiting", true);
  await waitState("waiting");
  await wait("window.__sawFade && !document.querySelector('#pet .leaving')", 2000);
  await run("window.__fadeObserver.disconnect(); true");
  assert.equal(await mood(), "waiting");
  wc.send("waiting", false);
  await waitState("resting", 4000);

  // A turn in flight plays the working clip.
  await submit("帮我看看笔记");
  await waitState("working");
  sendResolve({ content: "好的，已看完。", stopped: false });
  await waitState("celebrate");
  await waitState("resting", 8000);

  // One chat and two ACP jobs form one busy period, even across approvals.
  let stamp = 0;
  const task = (id, state, updatedAt = ++stamp) =>
    wc.send("task", {id, state, task:id, updatedAt});
  await submit("交给 Codex 跑两项检查");
  await waitState("working");
  const working = (await getState()).src;
  task("first", "queued");
  task("first", "running");
  task("second", "running");
  wc.send("waiting", true);
  await waitState("waiting");
  wc.send("waiting", false);
  await waitState("working");
  assert.equal((await getState()).src, working);
  sendResolve({ content: "已经排队。", stopped: false });
  await wait("document.getElementById('stop').hidden");
  assert.equal((await getState()).mood, "working");
  task("first", "done");
  await sleep(80);
  assert.equal((await getState()).src, working);
  task("second", "done");
  await waitState("celebrate");
  const celebration = (await getState()).key;
  task("first", "running", 1); // stale startup snapshot
  task("second", "done"); // duplicate terminal event
  await sleep(80);
  assert.equal((await getState()).key, celebration);

  // A new task interrupts the celebration. No delayed success after cancel.
  task("third", "running");
  await waitState("working");
  task("third", "cancelled");
  await waitState("resting");
  await submit("取消刚才的任务");
  await waitState("working");
  task("fourth", "running");
  await wait("document.querySelector('[data-tab=tasks]').textContent === '任务 1'");
  task("fourth", "cancelled");
  await wait("document.querySelector('[data-tab=tasks]').textContent === '任务'");
  sendResolve({ content: "取消了。", stopped: false });
  await wait("document.getElementById('stop').hidden");
  await waitState("resting", 1000);

  // Pending approval owns the pose even when the final job ends.
  task("fifth", "running");
  await waitState("working");
  wc.send("waiting", true);
  await waitState("waiting");
  const waiting = (await getState()).src;
  task("fifth", "done");
  await sleep(100);
  assert.equal((await getState()).src, waiting);
  wc.send("waiting", false);
  await waitState("resting", 1000);

  // Stopping keeps the error animation (kept on request).
  await submit("再来一次");
  await waitState("working");
  await run("document.getElementById('stop').click(); true");
  await waitState("error");
  assert.equal(stopCalls, 1);
  await waitState("resting", 8000);

  // A failed turn shows error as well.
  await submit("这次会失败");
  await waitState("working");
  sendReject(new Error("模拟失败"));
  await waitState("error");
  await waitState("resting", 8000);

  // Ten idle minutes make the pet doze off; any interaction wakes it.
  await run(
    "window.__realNow = Date.now; Date.now = () => window.__realNow() + 11*60*1000; true",
  );
  await waitState("sleeping", 6000);
  await run("Date.now = window.__realNow; true");
  await run("document.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true})); true");
  await wait("document.getElementById('pet').dataset.mood !== 'sleeping'", 2000);
  await waitState("resting", 3000);

  // Reminder flashes waiting and returns to resting after the clip hold.
  wc.send("reminder", "该喝水了");
  await waitState("waiting");
  await waitState("resting", 8000);

  // ---- variants: avoid repeating the same source twice in a row ----
  const current = await getManifest();
  const sources = [];
  for (const key of ["resting", "working", "waiting", "celebrate", "error", "sleeping", "greet", "activities"])
    for (const view of current[key] || [])
      if (!sources.includes(view.src)) sources.push(view.src);
  assert.ok(sources.length >= 4, "need at least four distinct clips for the tests");
  const varied = JSON.parse(JSON.stringify(current));
  varied.waiting = [
    { src: sources[0], hold: 1200 },
    { src: sources[1], hold: 1200 },
  ];
  varied.activities = [];
  await run(`window.__luluPetTest.setAnimations(${JSON.stringify(varied)}); true`);
  await waitState("resting", 4000);
  let previousWaiting = null;
  for (let i = 0; i < 4; i++) {
    wc.send("waiting", true);
    await waitState("waiting");
    const src = await run("document.getElementById('pet').querySelector('img').getAttribute('src')");
    assert.ok(varied.waiting.some(view => view.src === src));
    if (previousWaiting !== null) assert.notEqual(src, previousWaiting);
    previousWaiting = src;
    wc.send("waiting", false);
    await waitState("resting", 4000);
  }

  // ---- idle activities while folded and resting ----
  const activityManifest = JSON.parse(JSON.stringify(current));
  activityManifest.activities = [
    { src: sources[2], hold: 1200, label: "test-a" },
    { src: sources[3], hold: 1200, label: "test-b" },
  ];
  await run(`window.__luluPetTest.setAnimations(${JSON.stringify(activityManifest)}); true`);
  await waitState("resting", 4000);
  const activitySources = activityManifest.activities.map(view => view.src);
  const waitActivity = async (ms = 5000) => {
    await wait(
      `(() => {
        const state = window.__luluPetTest.getState();
        return state.mood === 'resting' && !!state.activity &&
          ${JSON.stringify(activitySources)}.includes(state.src);
      })()`,
      ms,
    );
  };
  wc.send("fold");
  await wait("document.body.classList.contains('collapsed')");
  await run("window.__luluPetTest.setActivityRange(150, 250); true");
  await waitActivity();
  assert.equal((await getState()).mood, "resting");

  // After its hold the activity ends and the resting clip returns.
  await run("window.__luluPetTest.setActivityRange(600000, 600000); true");
  await wait("!window.__luluPetTest.getState().activity", 3000);
  await waitState("resting", 4000);

  // Activities stop while the conversation is expanded.
  assert.equal(await run("window.__luluPetTest.triggerActivity()"), true);
  await waitActivity(2000);
  wc.send("expand");
  await wait("!document.body.classList.contains('collapsed')");
  await wait("!window.__luluPetTest.getState().activity", 2500);
  await waitState("resting", 4000);
  assert.equal((await getState()).activity, null);
  await sleep(500);
  assert.equal((await getState()).activity, null);

  // Use the trigger hook for deterministic overrides below, with no automatic
  // activity for the rest of this run.
  await run("window.__luluPetTest.setActivityRange(600000, 600000); true");
  wc.send("fold");
  await wait("document.body.classList.contains('collapsed')");
  await waitState("resting", 4000);
  const startActivity = async () => {
    assert.equal(await run("window.__luluPetTest.triggerActivity()"), true);
    await waitActivity(2000);
    assert.equal((await getState()).activity !== null, true);
  };

  // Pending waiting must win over an activity.
  await startActivity();
  wc.send("waiting", true);
  await waitState("waiting");
  assert.equal((await getState()).activity, null);
  wc.send("waiting", false);
  await waitState("resting", 4000);

  // Flash (digest) must win over an activity.
  await startActivity();
  wc.send("digest", "推荐");
  await waitState("celebrate");
  assert.equal((await getState()).activity, null);
  await waitState("resting", 8000);

  // Working must win over an activity.
  await startActivity();
  await submit("检查一下");
  await waitState("working");
  assert.equal((await getState()).activity, null);
  sendResolve({ content: "好的。", stopped: false });
  await waitState("celebrate");
  await waitState("resting", 8000);

  // Sleep must win over an activity as well.
  await startActivity();
  await run(
    "window.__realNow = Date.now; Date.now = () => window.__realNow() + 11*60*1000; true",
  );
  await waitState("sleeping", 6000);
  assert.equal((await getState()).activity, null);
  await run("Date.now = window.__realNow; true");
  await run("document.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true})); true");
  await wait("document.getElementById('pet').dataset.mood !== 'sleeping'", 2000);
  await waitState("resting", 3000);

  // Reminders still flash waiting, and a folded pet shows the unread dot.
  const finalManifest = JSON.parse(JSON.stringify(activityManifest));
  finalManifest.activities = [];
  await run(`window.__luluPetTest.setAnimations(${JSON.stringify(finalManifest)}); true`);
  await waitState("resting", 4000);
  wc.send("reminder", "折叠时的提醒");
  await waitState("waiting");
  await wait("document.body.classList.contains('unread')");

  console.log(
    "Passed pet states, click/drag, waiting, parallel work, cancellation, celebrate, error, sleep, variants and folded idle activities.",
  );
}

app
  .whenReady()
  .then(main)
  .then(() => app.quit())
  .catch(error => {
    console.error(error);
    app.exit(1);
  });
