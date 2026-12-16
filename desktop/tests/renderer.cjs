// Offline UI smoke test: cd desktop && ./node_modules/.bin/electron tests/renderer.cjs
// Uses the real Electron preload and local HTML. IPC fixtures never touch the user's database.
const { app, BrowserWindow, ipcMain } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const temp = fs.mkdtempSync(path.join(app.getPath("temp"), "lulu-ui-"));
app.setPath("userData", temp);
const sessions = new Map([
  [1, []],
  [2, Array.from({ length: 235 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user", content: "复习笔记第 " + (i + 1) + " 条", seq: i + 1,
  }))],
]);
const data = {
  memories: [{ id: 11, text: "喜欢简短的回答" }],
  reminders: [
    { id: 12, text: "休息，出去散步", repeat: "daily", label: "每天 19:30" },
    { id: 13, text: "带上快递", repeat: "none", label: "明天 12:00" },
  ],
};
let active = 1;
let stop;
let collapsed = false;
let linked;
const attachments = new Map();
let dropped;
const first = {conversation:1, question:10, id:"a1234567-0000", cwd:"/tmp/project", task:"检查加法", state:"running", sessionId:"a", updatedAt:1};
const second = {id:"b1234567-0000", cwd:"/tmp/project2", task:"整理说明文档", state:"running", updatedAt:3};
const attempts = [];

function history(before) {
  return sessions.get(active).filter(row => !before || row.seq < before).slice(-100);
}
function records() {
  return [...sessions].map(([id, rows]) => ({id, title: rows[0]?.content || "新对话", active: id === active}));
}
const handlers = {
  history,
  folder: () => null,
  sessions: records,
  documentInfo: () => attachments.get(active) || null,
  pickDocument() {
    if (attachments.has(active)) return null;
    const file = { name: "Java 后端工程师面试必备知识与常见问题（笔记整理版）.pdf", pages: 404 };
    attachments.set(active, file);
    return file;
  },
  dropDocument(file) {
    dropped = file;
    const info = { name: path.basename(file), pages: 1 };
    attachments.set(active, info);
    return info;
  },
  removeDocument() { attachments.delete(active); return null; },
  openGitHub(url) { linked = url; return true; },
  tasks: () => [first], // A stale snapshot should not replace more recent IPC events.
  cancelTask: id => ({...second, id, state:"cancelled", updatedAt:5}),
  resumeTask(id, text) {
    attempts.push({id, text});
    if (attempts.length === 1) return null;
    return {...first, state:"queued", prompt:text, updatedAt:6};
  },
  decidePreference: () => { data.candidates = []; },
  overview: () => data,
  switchSession(id) {
    if (id == null) {
      id = 3;
      sessions.set(id, []);
    }
    active = id;
    return history();
  },
  deleteSession(id) { sessions.delete(id); return history(); },
  search: () => [{id:2,title:"复习笔记",excerpt:"复习笔记第 8 条",seq:8}],
  pauseReminder: () => { data.reminders[0].paused = true; },
  resumeReminder: () => { data.reminders[0].paused = false; },
  cancelReminder: id => { data.reminders = data.reminders.filter(item => item.id !== id); },
  forget: () => { data.memories = []; },
  send: () => new Promise(resolve => {
    stop = () => resolve({content:"已停止",stopped:true,question:10});
  }),
  stop: () => { stop(); },
};
for (const [method, fn] of Object.entries(handlers)) ipcMain.handle(method, (_, ...args) => fn(...args));
ipcMain.on("collapse", (_, state) => { collapsed = state; });

async function check() {
  const win = new BrowserWindow({
    width:402,height:620,frame:false,show:false,transparent:true,
    webPreferences:{preload:path.join(__dirname, "../preload.cjs"),backgroundThrottling:false},
  });
  const wc = win.webContents;
  const run = code => wc.executeJavaScript(code);
  const click = selector => run("document.querySelector(" + JSON.stringify(selector) + ").click()");
  const wait = async code => {
    const deadline = Date.now() + 3000;
    while (!(await run(code))) {
      if (Date.now() > deadline) throw Error("Timed out waiting for " + code);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const capture = async name => {
    if (!process.env.LULU_TEST_PREVIEWS) return;
    await new Promise(resolve => setTimeout(resolve, 70));
    fs.writeFileSync(path.join(temp,name+".png"), (await wc.capturePage()).toPNG());
  };
  await win.loadFile(path.join(__dirname, "../renderer/index.html"));
  await wait("!draft.disabled && !welcome.hidden");
  await capture("welcome");
  await run("draft.value='输入中文'; draft.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', isComposing:true, bubbles:true})); true");
  assert.equal(await run("draft.value"),"输入中文");
  await click("#attach");
  await wait("!attached.hidden && !draft.disabled");
  await capture("document");
  await click("#attach");
  await wait("!draft.disabled");
  assert.equal(await run("attached.hidden"), false);
  await click("#detach");
  await wait("attached.hidden && !draft.disabled");
  await click("#attach");
  await wait("!attached.hidden && !draft.disabled");
  await run("draft.value='帮我复习今天的笔记'; composer.requestSubmit()");
  await wait("!document.querySelector('#stop').hidden");
  wc.send("delta","草稿");
  await wait("document.querySelector('.stream')?.textContent === '草稿'");
  wc.send("delta","");
  wc.send("delta","我们今天先看 **Java**");
  wc.send("delta"," 和并发。");
  await wait("document.querySelector('.stream')?.textContent === '我们今天先看 **Java** 和并发。'");
  await capture("stream");
  await click("#stop");
  await wait("!document.querySelector('.stream') && document.querySelector('.notice')?.textContent === '已停止'");
  await wait("document.querySelector('.chat-job')?.textContent.includes('进行中')");
  await click(".chat-job");
  await wait("items.textContent.includes('检查加法')");
  await click("#back");
  await run("draft.value='下次继续'");
  await click("#library");
  await click("[data-tab=reminders]");
  await wait("document.querySelector('.toggle')?.textContent==='暂停'");
  await capture("reminders");
  await click(".toggle");
  await wait("document.querySelector('.toggle')?.textContent==='恢复'");
  await click(".toggle");
  await wait("document.querySelector('.toggle')?.textContent==='暂停'");
  await click(".danger");
  assert.equal(data.reminders.length,2);
  await click(".danger.confirm");
  await wait("document.querySelectorAll('.record').length===1");
  assert.equal(data.reminders[0].id,13);
  await click("[data-tab=tasks]");
  await wait("items.textContent.includes('检查加法')");
  assert.equal(await run("document.querySelector('.job-id').textContent"),"a1234567");
  await click("#back");
  await run("draft.focus()");
  wc.send("task", {...first, state:"done", result:"运行成功", updatedAt:2});
  await wait("document.querySelector('#library').classList.contains('task-unread')");
  assert.equal(await run("document.activeElement===draft && draft.value==='下次继续'"),true);
  await click("#library");
  await click("[data-tab=tasks]");
  await wait("document.querySelector('.job-text')?.textContent==='运行成功'");
  await wait("!document.querySelector('#library').classList.contains('task-unread')");
  await click(".job .toggle");
  await wait("document.activeElement.tagName==='TEXTAREA'");
  await run(`document.activeElement.value='检查边界情况'; document.activeElement.dispatchEvent(new Event('input')); true`);
  wc.send("task", second);
  await wait("document.querySelectorAll('.job').length===2");
  assert.equal(await run("document.activeElement.value"),"检查边界情况");
  assert.equal(await run("document.querySelector('.job-editor .keep').getBoundingClientRect().bottom <= items.getBoundingClientRect().bottom"), true);
  await capture("tasks");
  await click(".job .danger");
  wc.send("task", {...second, status:"正在检查项目", updatedAt:4});
  await wait("items.textContent.includes('正在检查项目')");
  await click(".job .danger.confirm");
  await wait("items.textContent.includes('已取消')");
  await click("[data-tab=reminders]");
  await wait("items.textContent.includes('带上快递')");
  await click("[data-tab=tasks]");
  const edit = "[data-id='a1234567-0000'] .job-editor";
  await wait(`document.querySelector("${edit} textarea")?.value==='检查边界情况'`);
  assert.equal(await run(`document.querySelector("${edit}").hidden`), false);
  await run(`document.querySelector("${edit} textarea").dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', ctrlKey:true, isComposing:true})); true`);
  assert.equal(attempts.length,0);
  await click(edit + " .keep");
  await wait(`!document.querySelector("${edit}").closest(".job").inert`);
  assert.equal(await run(`document.querySelector("${edit} textarea").value`), "检查边界情况");
  await run(`document.querySelector("${edit} textarea").dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', metaKey:true})); true`);
  await wait("items.textContent.includes('排队中')");
  assert.deepEqual(attempts, Array(2).fill({id:first.id, text:"检查边界情况"}));
  wc.send("task", {...first, state:"done", prompt:"检查边界情况", previous:[{prompt:first.task, result:"运行成功"}],
    result:"执行中…\n".repeat(30) + "边界检查已通过", updatedAt:7});
  await wait("document.querySelector('.job-preview')?.textContent==='边界检查已通过'");
  wc.send("expand");
  wc.send("showTasks", first.id);
  await wait("document.querySelector('details.job-reply')?.open");
  assert.equal(await run("document.querySelector('.job-history').open"),false);
  assert.equal(await run(`document.querySelector("${edit} textarea").value`), "");
  assert.equal(await run("items.scrollWidth <= items.clientWidth"), true);
  wc.send("task", {...second, state:"queued", updatedAt:8, autoResume:true, prompt:"internal prompt", previous:[{autoResume:true, prompt:"old internal prompt", state:"interrupted"}]});
  await wait("items.textContent.includes('核实进度后继续')");
  assert.equal(await run("items.textContent.includes('internal prompt')"),false);
  await click("#pet");
  await wait("document.body.classList.contains('collapsed')");
  wc.send("task", {...second, state:"done", result:"说明已经更新", updatedAt:9, previous:[{prompt:second.task, state:"interrupted"}]});
  await wait("document.querySelector('#library').classList.contains('task-unread')");
  wc.send("expand");
  wc.send("showTasks", second.id);
  await wait("!document.querySelector('#library').classList.contains('task-unread') && !shelf.hidden");
  assert.equal(await run("document.querySelector('[data-id=b1234567-0000] .job-history').open"),false);
  data.candidates = [{id:1, text:"优先举例", count:2}];
  await click("[data-tab=memories]");
  await wait("items.textContent.includes('优先举例')");
  await click(".preference .toggle");
  await wait("!items.textContent.includes('优先举例')");
  await wait("items.textContent.includes('喜欢简短')");
  await click(".danger");
  await click(".danger.confirm");
  await wait("items.textContent.includes('还没有记忆')");
  await click("[data-tab=sessions]");
  await wait("document.querySelectorAll('.record').length===2");
  await run("search.value='复习';search.dispatchEvent(new Event('input'))");
  await wait("items.textContent.includes('复习笔记第 8 条')");
  await capture("search");
  await click(".details");
  await wait("document.querySelector('.match')?.dataset.seq==='8'");
  assert.equal(await run("attached.hidden"), true);
  await click(".gap");
  await wait("document.querySelectorAll('.message').length===208");
  await click(".gap");
  await wait("!document.querySelector('.gap')");
  assert.equal(await run("[...document.querySelectorAll('.message')].every((el,i)=>Number(el.dataset.seq)===i+1)"),true);
  await click("#library");
  await wait("document.querySelectorAll('.record').length===2");
  await click(".details");
  await wait("draft.value==='下次继续' && !draft.disabled");
  assert.equal(await run("attached.hidden"), false);
  await click("#new");
  await wait("!draft.disabled && draft.value===''");
  await click("#library");
  await wait("document.querySelectorAll('.record').length===3");
  await click(".record:nth-child(2) .details");
  await wait("!older.hidden");
  await click("#older");
  await wait("document.querySelectorAll('.message').length===200");
  await click("#older");
  await wait("document.querySelectorAll('.message').length===235 && older.hidden");
  assert.equal(await run("document.querySelectorAll('.chat-job').length"),0);
  await click("#pet");
  await wait("document.body.classList.contains('collapsed')");
  wc.send("reminder","起来走走");
  await wait("document.body.classList.contains('unread')");
  assert.equal(collapsed,true);
  wc.send("expand");
  await wait("!document.body.classList.contains('collapsed') && document.activeElement===draft");
  assert.equal(await run("document.querySelector('.notice').textContent"),"起来走走");
  await run("draft.value='未发出的消息'");
  const reply = "这里有一个项目，值得看看。\n[AgentHerd](https://github.com/zszz3/AgentHerd)\n发布记录 https://github.com/zszz3/AgentHerd/releases。\n其他页面 https://github.com/zszz3/AgentHerd/issues。\n示例代码 `https://github.com/zszz3/AgentHerd`";
  sessions.get(active).push({role:"assistant",seq:236,content:reply});
  wc.send("recovered");
  await wait("document.querySelectorAll('.github').length === 2 && !draft.disabled");
  assert.equal(await run("draft.value"), "未发出的消息");
  await capture("links");
  await click(".github");
  await wait("document.activeElement===draft");
  assert.equal(linked,"https://github.com/zszz3/AgentHerd");
  // A file constructed in JS has no on-disk path. Attach a real local fixture to a
  // test-only input to check that Electron webUtils sees the actual dropped File.
  const file = path.join(temp,"今日学习.md");
  fs.writeFileSync(file,"只用于离线桌宠测试");
  await click("#pet");
  await wait("document.body.classList.contains('collapsed')");
  await run("const local = document.createElement('input'); local.type='file'; local.hidden=true; document.body.append(local); true");
  wc.debugger.attach();
  try {
    const {root} = await wc.debugger.sendCommand("DOM.getDocument");
    const {nodeId} = await wc.debugger.sendCommand("DOM.querySelector",{nodeId:root.nodeId,selector:"input[type=file]"});
    await wc.debugger.sendCommand("DOM.setFileInputFiles",{nodeId,files:[file]});
    await run("const transfer=new DataTransfer();transfer.items.add(local.files[0]); pet.dispatchEvent(new DragEvent('drop',{dataTransfer:transfer,bubbles:true})); true");
    await wait("!document.body.classList.contains('collapsed') && filename.textContent==='今日学习.md'");
    assert.equal(dropped,file);
  } finally { wc.debugger.detach(); }
  await click("#library");
  await wait("document.querySelectorAll('.record').length===3");
  await click(".record:nth-child(3) .danger");
  await wait("shelf.hidden && !draft.disabled");
  assert.equal(sessions.has(3),false);
  assert.equal(await run("draft.value"), "未发出的消息");
  if (process.env.LULU_TEST_PREVIEWS) console.log("Screenshots:", temp);
  console.log("Passed streaming, stop, reminder controls, memory, task updates, follow-ups, search, drafts, pagination, pet restore, document picker, file drop and GitHub links.");
}

app.whenReady().then(check).then(()=>app.quit()).catch(error=>{console.error(error);app.exit(1)});
