// Run from apps/desktop after pnpm build: pnpm exec electron test/lulu-window.cjs
// Real Electron renderer, synthetic host. No personal data, model calls or account access.
const { app, BrowserWindow, ipcMain } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { setTimeout: sleep } = require("node:timers/promises");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lulu-v2-window-"));
app.setPath("userData", temp);
app.dock?.hide();

const run = async () => {
  let regions;
  ipcMain.on("resize", (_, mask) => {
    regions = mask;
  });
  const w = new BrowserWindow({
    width: 475,
    height: 640,
    frame: false,
    show: false,
    transparent: true,
    webPreferences: {
      preload: path.join(__dirname, "lulu-window-preload.cjs"),
      backgroundThrottling: false,
    },
  });
  const wc = w.webContents;
  const check = (code) => wc.executeJavaScript(code);
  async function wait(code) {
    const end = Date.now() + 5000;
    while (!(await check(code))) {
      if (Date.now() > end) throw Error(`Timeout: ${code}`);
      await sleep(30);
    }
  }
  const capture = async (name) => {
    const image = await wc.capturePage();
    fs.writeFileSync(path.join(temp, `${name}.png`), image.toPNG());
  };
  await w.loadFile(path.join(__dirname, "../out/renderer/pet.html"));
  await wait("document.querySelector('.lulu-motion') !== null");
  const active =
    "Array.from(document.querySelectorAll('.lulu-motion img')).find(i=>i.complete && i.naturalWidth && getComputedStyle(i).opacity==='1')?.src";
  const mood = async (value) => {
    // Two additional celebration clips keep their activity filenames.
    const prefix = value === "celebrate" ? "(?:celebrate-|activity-(?:jump|rose)-)" : value + "-";
    await wait(
      `document.querySelector('.mood-${value}') && new RegExp('/'+ '${prefix}').test(${active})`,
    );
    return check(active);
  };
  if (await check("matchMedia('(prefers-reduced-motion: reduce)').matches")) {
    await wait(`${active}?.includes('lulu-')`);
    await sleep(300);
    assert.equal(await check("document.querySelectorAll('.lulu-motion img[src]').length"), 1);
    console.log("Reduced motion shows portrait only");
    return;
  }
  const resting = await mood("resting");
  assert.equal(await check("!!document.querySelector('.pet-bubble')"), false);
  await capture("rest");
  const click = async (dx = 0) =>
    check(`(()=>{
    const node=document.querySelector('.pet-figure');
    const fire=(name,x)=>node.dispatchEvent(new PointerEvent(name,{pointerId:7,button:0,screenX:x,screenY:40,bubbles:true}));
    fire('pointerdown',100);
    if(${dx})fire('pointermove',100+${dx});
    fire('pointerup',100+${dx});
    return true;
  })()`);
  await click(30);
  await sleep(380);
  assert.equal(await check("!!document.querySelector('.pet-bubble')"), false);
  await click();
  await wait("!!document.querySelector('.pet-bubble')");
  assert.equal(await check(active), resting);
  await wait("document.querySelector('.pet-who b')?.textContent==='噜噜'");
  await sleep(180);
  await capture("chat");
  const button = (text) =>
    "Array.from(document.querySelectorAll('button')).find(b=>b.textContent===" +
    JSON.stringify(text) +
    ")";
  const press = async (text) => {
    await wait("!!" + button(text));
    await check(button(text) + ".click()");
  };
  await check(
    `Object.defineProperty(window,"speechSynthesis",{configurable:true,value:{getVoices:()=>[],cancel:()=>{}}});true`,
  );
  await press("语音");
  await press("听写");
  await wait("document.querySelector('.lulu-voice')?.innerText.includes('转写中')");
  await wait("document.querySelector('.pet-input').value==='语音草稿'");
  assert.equal(
    await check("document.querySelector('.pet-chat-list').innerText.includes('语音草稿')"),
    false,
  );
  await check(`(()=>{const n=document.querySelector('.pet-input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(n,"");
    n.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await press("语音");
  await press("开启语聊");
  await wait("document.querySelector('.pet-chat-list').innerText.includes('语音测试成功')");
  await check("document.querySelector('.lulu-voice button:last-child')?.click()");
  console.log("Mock speech partial, draft and wake phrase passed");
  await press("助手");
  await press("查看目标简报");
  await wait("document.querySelector('.pet-input')?.value==='/简报'");
  await check("document.querySelector('.pet-send').click()");
  await wait("document.querySelector('.pet-chat-list')?.innerText.includes('今日简报测试')");
  await check(`(()=>{
    const n=document.querySelector('.pet-input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(n,"我有点累");
    n.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  await wait("!document.querySelector('.pet-send').disabled");
  await check("document.querySelector('.pet-send').click()");
  await wait("document.querySelector('.pet-react-bubble')?.textContent==='歇一会儿吧'");
  await wait(`${active}?.includes('resting-24430')`);
  await press("助手");
  await press("恢复日常互动");
  await press("安静陪伴 30 分钟");
  await press("恢复日常互动");
  await press("助手");
  console.log("Brief draft, emotional cue and reversible quiet mode passed");
  const tasks = (count) =>
    wc.send("event", {
      topic: "tasks",
      data: {
        tasks: Array.from({ length: count }, (_, i) => ({
          id: String(i),
          stage: "working",
          agent: "pi",
          title: `检查项目 ${i + 1}`,
          lastReport: "",
          startedAt: new Date().toISOString(),
        })),
        items: [],
      },
    });
  const pet = (pending, last) =>
    wc.send("event", {
      topic: "pet",
      data: {
        connected: true,
        pending,
        history: [],
        cards: [],
        last,
      },
    });
  tasks(2);
  const working = await mood("working");
  await capture("working");
  pet([{ target: "a", title: "需要确认", body: "", options: [] }]);
  await mood("waiting");
  await capture("waiting");
  pet([]);
  assert.equal(await mood("working"), working);
  const report = {
    id: 1,
    kind: "report",
    result: "done",
    at: new Date().toISOString(),
    text: "已检查",
  };
  tasks(1);
  pet([], report);
  await sleep(360);
  assert.equal(await check(active), working);
  pet([], { ...report, id: 2 });
  tasks(0);
  console.log("Celebration clip", path.basename(await mood("celebrate")));
  await capture("celebrate");
  await click();
  await wait("!document.querySelector('.pet-bubble')");
  wc.send("pose", { pose: "grip", side: "right", animate: false });
  await wait("document.querySelector('.pet-grip-frame img')?.naturalWidth > 0");
  await sleep(150);
  assert.ok(regions?.length > 4, "The edge grip should use opaque-pixel hit regions");
  await capture("edge");
  console.log("Desktop toggles, drag, two tasks, approval, and edge grip passed", temp);
};
app
  .whenReady()
  .then(run)
  .then(() => app.quit())
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
