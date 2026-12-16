// The production pet receives an Electron-backed File, with no physical mouse or user files.
const { BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
module.exports = async ({ win, js, host, wait, send, goalCheck, notifications }) => {
  const file = join(process.env.HOME, "daily sample.pdf");
  const pdf = new BrowserWindow({ show: false });
  try {
    await pdf.loadURL(
      "data:text/html," +
        encodeURIComponent(
          '<p>First page: Amber</p><p style="break-before:page">Review code: CARNELIAN-748</p>',
        ),
    );
    writeFileSync(file, await pdf.webContents.printToPDF({}));
  } finally {
    pdf.destroy();
  }
  const debug = win.webContents.debugger;
  debug.attach("1.3");
  try {
    await js(
      "void document.body.appendChild(Object.assign(document.createElement('input'),{type:'file',id:'fixture',hidden:true}))",
    );
    const { root } = await debug.sendCommand("DOM.getDocument");
    const { nodeId } = await debug.sendCommand("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: "#fixture",
    });
    await debug.sendCommand("DOM.setFileInputFiles", { nodeId, files: [file] });
    await js(
      `(()=>{const d=new DataTransfer();const input=document.querySelector('#fixture');d.items.add(input.files[0]);document.querySelector('.pet-root').dispatchEvent(new DragEvent('drop',{dataTransfer:d,bubbles:true,cancelable:true}));input.remove()})()`,
    );
  } finally {
    debug.detach();
  }
  await wait("PDF attachment", () =>
    js("document.querySelector('.pet-drop')?.innerText.includes('daily sample.pdf')"),
  );
  await send("/查PDF Review code");
  await wait(
    "PDF quote and page",
    () =>
      js(
        `/第 2 页[^]*Review code: CARNELIAN-748/.test(document.querySelector('.pet-chat-list')?.innerText)`,
      ),
    8000,
  );
  assert.equal((await host("tasks")).tasks.length, 0);
  assert.ok(!(await host("pet")).history.some((line) => line.text.includes("CARNELIAN")));
  console.log("PDF drop and page 2 quote verified");
  await host("updateSettings", {
    pet: { on: true, notify: true, sound: false, quietHours: "", quietUntil: "" },
  });
  await goalCheck("提醒 00:00", "目标提醒 · 00:00");
  await js(
    "document.querySelector('.pet-stage').dispatchEvent(new MouseEvent('mouseover',{bubbles:true}))",
  );
  await wait("fold button", () => js("!!document.querySelector('.pet-fold')"));
  await js("document.querySelector('.pet-fold').click()");
  await wait("folded pet", () => js("!!document.querySelector('.pet-dot')"));
  for (const w of BrowserWindow.getAllWindows()) w.blur();
  await wait("unfocused pet", () => !BrowserWindow.getFocusedWindow());
  if (process.env.AGENTHERD_HOST_ENTRY) {
    const due = new Date(Date.now() + 70000);
    const at = new Date(due.getTime() - due.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16)
      .replace("T", " ");
    const box = await host("mailboxAdd", {
      kind: "timer",
      name: "合成短提醒",
      note: "只回复主人「青松练习时间到了」，无需调用工具，不要设置新提醒。",
      when: { kind: "once", at },
    });
    assert.ok(box.sources.some((s) => s.name === "合成短提醒"));
    await wait(
      "one-time reminder",
      async () =>
        (await host("pet")).history.some(
          (line) => line.kind === "say" && line.text.includes("青松练习时间到了"),
        ),
      150000,
    );
    assert.ok(!(await host("mailbox")).sources.some((s) => s.name === "合成短提醒"));
    assert.ok(await js("!!document.querySelector('.pet-dot')"));
    assert.equal((await host("tasks")).tasks.length, 0);
    console.log("One-time reminder reached the folded pet and was removed");
  }
  await wait(
    "daily reminder",
    () => notifications.some((n) => n.title.includes("今日计划")),
    80000,
  );
  const daily = notifications.filter((n) => n.title.includes("今日计划"));
  assert.equal(daily.length, 1);
  assert.match(daily[0].title, /今日计划/);
  assert.match(daily[0].body, /小林.*20 分钟/);
  assert.doesNotMatch(daily[0].body, /面试模拟/);
  assert.equal(await host("goalReminder"), undefined);
  assert.ok(await js("!!document.querySelector('.pet-dot')"));
  console.log("Folded pet reminder delivered once to notification boundary");
};
