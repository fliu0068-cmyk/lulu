// Offline check for the animated pet. Uses the real preload and renderer with
// mocked IPC, so it never touches the user's database or the DeepSeek API.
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
  await win.loadFile(PAGE);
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
  const { win, wc, run, wait } = await openWindow();
  const mood = () => run("document.getElementById('pet').dataset.mood");
  const submit = text =>
    run(`draft.value=${JSON.stringify(text)}; composer.requestSubmit(); true`);
  const waitMood = (name, ms) =>
    wait(`document.getElementById('pet').dataset.mood === ${JSON.stringify(name)}`, ms);
  const waitSrc = async (name, ms = 2500) => {
    await wait(
      `document.getElementById('pet').querySelector('img').src.endsWith(${JSON.stringify(name)})`,
      ms,
    );
    await wait(
      "document.getElementById('pet').querySelector('img').naturalWidth === 192",
      ms,
    );
  };

  await wait(
    "!draft.disabled && document.getElementById('pet').querySelector('img').src.endsWith('/poses/resting.webp') && document.getElementById('pet').querySelector('img').naturalWidth === 192",
    8000,
  );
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
  await run(
    "document.getElementById('pet').setPointerCapture = () => {}; true",
  );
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

  // Clicking greets with a jump and toggles the conversation (kept on request).
  await run("document.getElementById('pet').click(); true");
  await wait("document.body.classList.contains('collapsed')");
  await waitMood("celebrate");
  await waitSrc("/poses/celebrate.webp");
  await waitMood("resting", 4000);
  await waitSrc("/poses/resting.webp");
  await run("document.getElementById('pet').click(); true");
  await wait("!document.body.classList.contains('collapsed')");
  await waitMood("celebrate");
  await waitMood("resting", 4000);

  // A pending approval dialog shows waiting and clears when it closes.
  wc.send("waiting", true);
  await waitMood("waiting");
  await waitSrc("/poses/waiting.webp");
  wc.send("waiting", false);
  await waitMood("resting", 1500);
  await waitSrc("/poses/resting.webp");

  // A turn in flight plays the working clip.
  await submit("帮我看看笔记");
  await waitMood("working");
  await waitSrc("/poses/working.webp");
  sendResolve({ content: "好的，已看完。", stopped: false });
  await waitMood("celebrate");
  await waitMood("resting", 4000);

  // Stopping keeps the error animation (kept on request).
  await submit("再来一次");
  await waitMood("working");
  await run("document.getElementById('stop').click(); true");
  await waitMood("error");
  await waitSrc("/poses/error.webp");
  assert.equal(stopCalls, 1);
  await waitMood("resting", 4000);

  // A failed turn shows error as well.
  await submit("这次会失败");
  await waitMood("working");
  sendReject(new Error("模拟失败"));
  await waitMood("error");
  await waitSrc("/poses/error.webp");
  await waitMood("resting", 4000);

  // Ten idle minutes make the pet doze off; any interaction wakes it.
  await run(
    "window.__realNow = Date.now; Date.now = () => window.__realNow() + 11*60*1000; true",
  );
  await waitMood("sleeping", 5000);
  await waitSrc("/poses/sleeping.webp");
  await run("Date.now = window.__realNow; true");
  await run(
    "document.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true})); true",
  );
  await wait("document.getElementById('pet').dataset.mood !== 'sleeping'", 2000);

  // Reminders flash waiting, and a folded pet shows the unread dot.
  wc.send("reminder", "该喝水了");
  await waitMood("waiting");
  await waitSrc("/poses/waiting.webp");
  wc.send("fold");
  await wait("document.body.classList.contains('collapsed')");
  wc.send("reminder", "折叠时的提醒");
  await waitMood("waiting");
  await wait("document.body.classList.contains('unread')");

  console.log(
    "Passed pet moods with state clips: folded launch, click jump, waiting, working, celebrate, error, sleeping and reminder.",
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
