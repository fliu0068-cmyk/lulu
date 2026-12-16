// Driven by scripts/lulu-v2/desktop-test.mjs. No mocked IPC or renderer.
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");
const { HOME, AGENTHERD_HOME, LULU_ROUND, AGENTHERD_HOST_ENTRY } = process.env;
assert.match(HOME, /^\/tmp\/lu-gui-\w+$/);
assert.equal(AGENTHERD_HOME, path.join(HOME, "profile"));
app.setAppPath(path.resolve(__dirname, ".."));
async function wait(label, fn, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(150);
  }
  throw Error(label);
}
async function run() {
  const notifications = [];
  if (process.env.LULU_DAILY || process.env.LULU_SWITCH) {
    const { Notification } = require("electron");
    Notification.prototype.show = function () {
      notifications.push({ title: this.title, body: this.body });
    };
  }
  await import("../out/main/index.js");
  const win = await wait("pet window", () =>
    BrowserWindow.getAllWindows().find(
      (w) => w.webContents.getURL().endsWith("/pet.html") && w.isVisible(),
    ),
  );
  const js = (code) => win.webContents.executeJavaScript(code);
  const host = (method, ...params) =>
    js(`window.agentherd.host.${method}(...${JSON.stringify(params)})`);
  await wait("Lulu image", () =>
    js("Array.from(document.querySelectorAll('.lulu-motion img')).some(i=>i.naturalWidth>0)"),
  );
  assert.equal(await js("document.title"), "噜噜");
  const status = await host("status");
  assert.equal(status.home, AGENTHERD_HOME);
  assert.equal(status.channel.local, true);
  assert.equal(status.channel.connected, true);
  assert.equal(status.mode, "observe");
  console.log("Connected to local host, observe mode");
  if (process.env.LULU_MOTION) {
    await host("updateSettings", { pet: { roam: false, suggest: false } });
    return require("./lulu-motion.cjs")(js);
  }
  const toggle = () =>
    js(
      `(()=>{const n=document.querySelector('.pet-figure');for(const t of ['pointerdown','pointerup'])n.dispatchEvent(new PointerEvent(t,{pointerId:7,button:0,screenX:100,screenY:40,bubbles:true}));})()`,
    );
  assert.equal(await js("!!document.querySelector('.pet-bubble')"), false);
  await toggle();
  await wait("chat open", () => js("!!document.querySelector('.pet-input:not(:disabled)')"));
  assert.equal(await js("document.querySelector('.pet-who b').textContent"), "噜噜");
  const type = (text) =>
    js(
      `(()=>{const n=document.querySelector('.pet-input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(n,${JSON.stringify(text)});n.dispatchEvent(new Event('input',{bubbles:true}));})()`,
    );
  const send = async (text) => {
    await type(text);
    await wait("send enabled", () => js("!!document.querySelector('.pet-send:not(:disabled)')"));
    await js("document.querySelector('.pet-send').click()");
  };
  const goalCheck = async (cmd, needle, natural = false) => {
    await send(natural ? cmd : "/目标 " + cmd);
    await wait(
      "goal " + needle,
      () =>
        js(
          `document.querySelector('.pet-chat-list')?.innerText.includes(${JSON.stringify(needle)})`,
        ),
      45000,
    );
  };
  if (LULU_ROUND === "0") {
    await goalCheck("以后叫我小林", "称呼 · 小林", true);
    await goalCheck("用鼓励的语气提醒我", "语气 · 鼓励", true);
    await goalCheck("新增目标 面试模拟，2099-01-01，共六份，每份二十分钟", "目标草稿", true);
    await goalCheck("确认目标", "0/6", true);
    await goalCheck("面试模拟今天完成了两份", "记录「面试模拟」", true);
    await goalCheck("确认目标", "2/6", true);
    assert.ok(!(await host("pet")).history.some((h) => h.text.includes("面试模拟")));
  } else {
    await goalCheck("查看我的目标", "2/6", true);
    await goalCheck("给我打打气", "已经有进展了", true);
  }
  if (process.env.LULU_DAILY) {
    await require("./lulu-daily.cjs")({ win, js, host, wait, send, goalCheck, notifications });
    return;
  }
  if (process.env.LULU_SWITCH) {
    if (LULU_ROUND === "0") {
      await host("petSay", "/目标 提醒 00:00", []);
      assert.ok(await host("goalReminder"));
    }
    assert.equal(await host("goalReminder"), undefined);
  }
  if (process.env.LULU_GOAL_LIVE) {
    if (LULU_ROUND === "0") {
      await goalCheck("拆解 1", "验收建议");
      await goalCheck("复盘 1", "下一步 ·");
    } else {
      await goalCheck("阶段 1", "验收建议");
      await goalCheck("复盘 1", "下一步 ·");
    }
    assert.equal((await host("tasks")).tasks.length, 0);
    console.log("Goal analysis passed");
    return;
  }
  const greeting = "你叫什么名字？请只用中文回答你的名字。";
  if (LULU_ROUND === "0") {
    await host("updateSettings", { pet: { suggest: false } });
    await host("createDoc", "", "联调记录");
    await send(greeting);
    await wait(
      "reply",
      async () => {
        const p = await host("pet");
        return (
          p.last &&
          p.last.kind !== "owner" &&
          (!AGENTHERD_HOST_ENTRY ||
            (p.last.text.includes("噜噜") && !/agent\s*herd/i.test(p.last.text)))
        );
      },
      45000,
    );
    assert.equal(await js("/agent\\s*herd/i.test(document.body.innerText)"), false);
    if (AGENTHERD_HOST_ENTRY) {
      await wait("visible self-introduction", () =>
        js("document.querySelector('.pet-chat-list')?.innerText.includes('噜噜')"),
      );
      if (process.env.LULU_CHAT_CAPTURE) {
        await sleep(400);
        fs.writeFileSync(
          process.env.LULU_CHAT_CAPTURE,
          (await win.webContents.capturePage()).toPNG(),
        );
      }
    }
    console.log("Message round trip passed");
    if (AGENTHERD_HOST_ENTRY) await deny(host, js, send, type);
  } else {
    if (AGENTHERD_HOST_ENTRY)
      assert.ok((await host("pet")).history.some((h) => h.kind === "owner" && h.text === greeting));
    assert.ok((await host("docs")).docs.some((d) => d.title === "联调记录"));
    const pending = (await host("pet")).pending;
    if (AGENTHERD_HOST_ENTRY) {
      const prior = fs.readFileSync(path.join(HOME, "decision"), "utf8");
      await assert.rejects(host("petPress", prior, "allow"), /已经处理过/);
      assert.equal((await host("tasks")).tasks.length, 1);
      // A blocked task may get a fresh continuation question, never another edit approval.
      if (pending.length) {
        assert.equal(LULU_ROUND, "1");
        assert.equal(pending.length, 1);
        assert.notEqual(pending[0].target, prior);
        assert.match(pending[0].title, /^噜噜重启前.*任务[\s\S]*要接着做吗/);
        assert.deepEqual(
          pending[0].options.map((o) => o.action),
          ["0", "1", "2"],
        );
        console.log("New continuation question only, no approval replay");
      }
    } else assert.equal(pending.length, 0);
    assert.ok(
      (await host("tasks")).tasks.every((t) => ["done", "failed", "stuck"].includes(t.stage)),
    );
    console.log("Documents restored, no active tasks");
  }
  await toggle();
  await wait("chat closed", () => js("!document.querySelector('.pet-bubble')"));
  if (process.env.LULU_SWITCH) {
    const { execFile } = require("node:child_process");
    const { promisify } = require("node:util");
    const { execPath } = process;
    const count = () =>
      BrowserWindow.getAllWindows().filter((w) => w.webContents.getURL().endsWith("/pet.html"))
        .length;
    assert.equal(count(), 1);
    if (LULU_ROUND === "0") {
      await promisify(execFile)(execPath, ["."], {
        cwd: path.resolve(__dirname, ".."),
        timeout: 12000,
      });
      assert.equal(count(), 1);
      assert.equal((await host("status")).home, AGENTHERD_HOME);
      console.log("Duplicate launch exited, original pet and host still connected");
    }
  }
}
async function deny(host, js, send, type) {
  await send(
    `请委派 Pi 在 ${HOME}/addition 直接用 edit 工具把 add.js 里的减号改成加号。只改这一处，不运行命令，拒绝即停止，不要重试。`,
  );
  await type("未发送的草稿");
  const q = await wait("approval", async () => (await host("pet")).pending[0], 70000);
  const deny = q.options.find((o) => o.action === "deny");
  assert.ok(deny);
  assert.equal(await js("document.querySelector('.pet-input').value"), "未发送的草稿");
  await wait("deny button", () =>
    js(
      `(()=>{const b=Array.from(document.querySelectorAll('.pet-actions button,.pet-answers button')).find(b=>b.textContent===${JSON.stringify(deny.label)}&&!b.disabled);if(!b)return false;b.click();return true})()`,
    ),
  );
  await wait("decision delivered", async () => !(await host("pet")).pending.length);
  await assert.rejects(host("petPress", q.target, "allow"), /已经处理过/);
  fs.writeFileSync(path.join(HOME, "decision"), q.target);
  await wait(
    "Pi ends",
    async () => {
      const tasks = (await host("tasks")).tasks;
      return (
        tasks.length === 1 &&
        tasks[0].agent.startsWith("Pi") &&
        ["done", "failed", "stuck"].includes(tasks[0].stage)
      );
    },
    45000,
  );
  assert.equal((await host("pet")).pending.length, 0);
  console.log("Pi denial, draft and stale approval verified");
}
run()
  .then(() => {
    fs.writeFileSync(path.join(HOME, `passed-${LULU_ROUND}`), "ok");
    app.quit();
  })
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
    app.quit();
  });
