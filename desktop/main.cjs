const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  screen,
  Notification,
  globalShortcut,
  Menu,
  shell,
} = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { createWaiting } = require("./waiting.cjs");
const root = path.resolve(__dirname, "..");
const smoke = process.argv.includes("--smoke");
app.setName("噜噜");
const home = smoke
  ? fs.mkdtempSync(path.join(app.getPath("temp"), "lulu-test-"))
  : path.join(app.getPath("appData"), "MiniHarness-Lulu");
fs.mkdirSync(home, { recursive: true, mode: 0o700 });
app.setPath("userData", home);
let win,
  child,
  sequence = 0,
  quitting = false;
const pending = new Map();
let activeTurn, stoppingTurn,
  approval,
  retries = 0;
const layoutFile = path.join(home, "position.json");
const waitingForUser = createWaiting(flag => {
  if (win && !win.isDestroyed()) win.webContents.send("waiting", flag);
});
function reveal() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  win.webContents.send("expand");
}
function savePosition() {
  if (!win || win.isDestroyed() || smoke) return;
  const b = win.getBounds();
  try {
    fs.writeFileSync(
      layoutFile,
      JSON.stringify({ right: b.x + b.width, bottom: b.y + b.height }),
    );
  } catch {
    /* Window state is best-effort. */
  }
}
function rpc(method, value) {
  return new Promise((resolve, reject) => {
    if (!child?.stdin.writable)
      return reject(new Error("噜噜已离线，请重新启动。"));
    const id = ++sequence;
    if (method === "send") {
      if (activeTurn) return reject(new Error("请先停止当前回复。"));
      activeTurn = id;
    }
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, method, value }) + "\n");
  });
}
const { taskChat } = require("./task-chat.cjs");
let delegation, jobs;
async function delegateCodex(request) {
  const { nonce, task, conversation } = request;
  const owner = child;
  const ctrl = new AbortController();
  delegation = ctrl;
  const timer = setTimeout(() => ctrl.abort(), 600000);
  let state = "declined",
    value = "用户未同意委派，请勿重复请求。";
  const ask = async (message, detail) => {
    const result = await waitingForUser.whileWaiting(() =>
      dialog.showMessageBox(win, {
        message,
        detail,
        buttons: ["拒绝", "允许这一次"],
        defaultId: 0,
        cancelId: 0,
        signal: ctrl.signal,
      }),
    );
    return !ctrl.signal.aborted && result.response === 1;
  };
  try {
    if (jobs.unavailable) {
      value = jobs.unavailable;
      return;
    }
    if (request.action) {
      state = "unknown";
      value = await taskChat(jobs, request, ask, ctrl.signal);
      state = "done";
      return;
    }
    const choice = await waitingForUser.whileWaiting(() =>
      dialog.showOpenDialog(win, {
        title: "选择交给 Codex 的项目",
        properties: ["openDirectory"],
      }),
    );
    const cwd = choice.filePaths[0];
    if (
      !cwd ||
      ctrl.signal.aborted ||
      !(await ask(
        "把任务交给本机 Codex？",
        cwd +
          "\n\n" +
          task +
          "\n\nCodex 将读取项目并使用其账户额度，结果保存在本机「记录 → 任务」。操作授权另行确认。",
      ))
    )
      return;
    state = "unknown";
    if (ctrl.signal.aborted || owner !== child || quitting) return;
    const job = jobs.start({ cwd, task, conversation, question: request.question });
    state = "done";
    value = "已加入后台队列，尚未完成。任务编号 " + job.id.slice(0, 8);
  } catch {
    value = "Codex 未返回完整结果。请核实项目状态、登录及模型配置，不要重试。";
  } finally {
    clearTimeout(timer);
    if (delegation === ctrl) delegation = null;
    if (owner.stdin.writable)
      owner.stdin.write(
        JSON.stringify({ method: "decision", nonce, state, value }) + "\n",
      );
  }
}
async function incoming(line, owner) {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (quitting || owner !== child || !win || win.isDestroyed()) return;
  if (["codex", "confirm"].includes(m.event) &&
      (!activeTurn || m.turn !== activeTurn || m.turn === stoppingTurn)) return;
  if (m.event === "codex") return delegateCodex(m.value);
  if (m.event === "confirm") {
    const { name, detail, nonce } = m.value;
    const controller = new AbortController();
    approval = controller;
    const timer = setTimeout(() => controller.abort(), 89000);
    let allowed = false;
    try {
      const res = await waitingForUser.whileWaiting(() =>
        dialog.showMessageBox(win, {
          signal: controller.signal,
          type: "question",
          message: "允许调用外部工具 " + name + "？",
          detail,
          buttons: ["拒绝", "允许这一次"],
          defaultId: 0,
          cancelId: 0,
        }),
      );
      allowed = res.response === 1;
    } catch {
      // A closed or unavailable window cannot grant permission.
    } finally {
      clearTimeout(timer);
      if (approval === controller) approval = null;
      if (owner === child && owner.stdin.writable && !quitting)
        owner.stdin.write(JSON.stringify({
          method: "decision", nonce,
          value: allowed && !controller.signal.aborted && m.turn === activeTurn && m.turn !== stoppingTurn,
        }) + "\n");
    }
  } else if (["status", "delta", "reminder", "digest"].includes(m.event)) {
    win.webContents.send(m.event, m.value);
    if (["reminder", "digest"].includes(m.event) && !smoke) {
      if (Notification.isSupported()) {
        const note = new Notification({
          title: m.event === "digest" ? "噜噜 · GitHub 新项目" : "噜噜提醒你",
          body: m.value.split("\n")[0],
        });
        note.on("click", reveal);
        note.show();
      }
      if (win.getBounds().width < 100) win.flashFrame(true);
    }
  } else {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (activeTurn === m.id) activeTurn = null;
    if (m.error) p?.reject(new Error(m.error));
    else p?.resolve(m.value);
  }
}
function boot() {
  const venv = path.join(
    root,
    ".venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );
  const python =
    process.env.LULU_PYTHON || (fs.existsSync(venv) ? venv : "python3");
  child = spawn(python, ["-u", "-m", "mini_harness.lulu.service", home], {
    cwd: root,
    stdio: ["pipe", "pipe", "inherit"],
    env: {
      ...process.env,
      PYTHONPATH: path.join(root, "src"),
      PYTHONUTF8: "1",
      ...(smoke ? { LULU_MCP_CONFIG: "" } : {}),
    },
  });
  const owner = child;
  readline.createInterface({ input: owner.stdout }).on("line", line => incoming(line, owner));
  child.stdin.on("error", () => {});
  child.on("error", () => {});
  child.on("close", () => {
    for (const p of pending.values())
      p.reject(new Error("噜噜连接中断，请重新启动。"));
    pending.clear();
    activeTurn = null;
    approval?.abort();
    delegation?.abort();
    if (!quitting && !smoke && retries++ < 2) {
      boot();
      rpc("history")
        .then(() => win.webContents.send("recovered"))
        .catch(() => {});
      return;
    }
    if (!quitting) {
      if (!smoke)
        dialog.showErrorBox(
          "噜噜服务已停止",
          "请检查 Python 3.11+ 和依赖，或在终端查看启动信息。",
        );
      process.exitCode = 1;
      app.quit();
    }
  });
}
function position(x, y, width, height) {
  const a = screen.getDisplayNearestPoint({
    x: x + width - 48,
    y: y + height - 48,
  }).workArea;
  win.setBounds({
    x: Math.max(a.x, Math.min(a.x + a.width - width, x)),
    y: Math.max(a.y, Math.min(a.y + a.height - height, y)),
    width,
    height,
  });
}
async function start() {
  const a = screen.getPrimaryDisplay().workArea;
  win = new BrowserWindow({
    width: 402,
    height: 620,
    x: a.x + a.width - 426,
    y: a.y + a.height - 644,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: !smoke,
      nodeIntegration: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  if (!smoke) {
    try {
      const { right, bottom } = JSON.parse(fs.readFileSync(layoutFile, "utf8"));
      if (Number.isFinite(right) && Number.isFinite(bottom))
        position(right - 402, bottom - 620, 402, 620);
    } catch {
      /* First launch */
    }
    win.on("close", savePosition);
    const hotkey = "Alt+Space";
    const registered = globalShortcut.register(hotkey, reveal);
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        {
          label: "噜噜",
          submenu: [
            {
              label: registered ? "唤起噜噜  ⌥Space" : "唤起噜噜",
              click: reveal,
            },
            { role: "hide", label: "隐藏噜噜" },
            { role: "quit", label: "退出噜噜" },
          ],
        },
        {
          label: "编辑",
          submenu: ["undo", "redo", "cut", "copy", "paste", "selectAll"].map(
            (role) => ({ role }),
          ),
        },
      ]),
    );
    app.on("activate", reveal);
  }
  const { createJobs } = await import("./jobs.mjs");
  async function confirmTask(message, detail, signal) {
    if (signal?.aborted || quitting) return false;
    const answer = await waitingForUser.whileWaiting(() =>
      dialog.showMessageBox(win, {
        message, detail, signal, buttons: ["取消", "允许这一次"],
        defaultId: 0, cancelId: 0,
      }),
    );
    return answer.response === 1 && !signal?.aborted;
  }
  jobs = createJobs({
    home,
    approve: (job, detail, signal) =>
      confirmTask("允许 Codex 执行这一步？", [job.cwd, job.prompt, detail].join("\n\n"), signal),
    onChange(job) {
      if (quitting || win.isDestroyed()) return;
      win.webContents.send("task", job);
      if (!smoke && (!win.isFocused() || win.getBounds().width < 100) && ["done", "failed"].includes(job.state) && Notification.isSupported()) {
        const note = new Notification({title: "Codex · " + job.status, body: "打开噜噜，在记录中查看任务"});
        note.on("click", () => {
          reveal();
          win.webContents.send("showTasks", job.id);
        });
        note.show();
      }
    },
  });
  ipcMain.handle("tasks", () => {
    if (jobs.unavailable) throw Error(jobs.unavailable);
    return jobs.list();
  });
  ipcMain.handle("cancelTask", (_, id) => jobs.cancel(id));
  ipcMain.handle("resumeTask", async (_, id, text) => {
    const job = jobs.get(id);
    if (!job) throw Error("任务不存在");
    const detail = [job.cwd, job.task, text || "先核实执行结果，再继续未完成的部分。"].join("\n\n");
    if (!await confirmTask(job.sessionId ? "继续这个 Codex 会话？" : "新建 Codex 会话？", detail))
      return null;
    if (job.updatedAt !== jobs.get(id)?.updatedAt) throw Error("任务已更新，请重新确认");
    return jobs.resume(id, text);
  });
  ipcMain.handle("decidePreference", (_, id, accept) => rpc("decidePreference", { id, accept }));
  boot();
  for (const method of [
    "history",
    "sessions",
    "switchSession",
    "search",
    "overview",
    "forget",
    "cancelReminder",
    "pauseReminder",
    "resumeReminder",
  ]) {
    ipcMain.handle(method, (_, value) => rpc(method, value));
  }
  ipcMain.handle("stop", () => {
    if (!activeTurn) return false;
    stoppingTurn = activeTurn;
    approval?.abort();
    delegation?.abort();
    return rpc("stop", activeTurn);
  });
  ipcMain.handle("deleteSession", async (_, id) => {
    const result = await waitingForUser.whileWaiting(() =>
      dialog.showMessageBox(win, {
        message: "删除这段对话？",
        detail: "删除后无法恢复。单独保存的记忆和提醒会保留。",
        buttons: ["保留", "删除"],
        cancelId: 0,
        defaultId: 0,
      }),
    );
    return result.response === 1 ? rpc("deleteSession", id) : null;
  });
  async function grantDocument(file) {
    if (!file || typeof file !== "string" || !path.isAbsolute(file))
      return null;
    const answer = await waitingForUser.whileWaiting(() =>
      dialog.showMessageBox(win, {
        message: "把这份文件交给噜噜？",
        detail:
          path.basename(file) +
          "\n\n文件会在本机解析。提问时，文件名和相关片段会发送给 DeepSeek。附件仅在当前对话可用，退出即移除；聊天内容会保留。",
        buttons: ["添加附件", "取消"],
        defaultId: 0,
        cancelId: 1,
      }),
    );
    return answer.response === 0 ? rpc("setDocument", file) : null;
  }
  ipcMain.handle("pickDocument", async () => {
    const res = await waitingForUser.whileWaiting(() =>
      dialog.showOpenDialog(win, {
        properties: ["openFile"],
        filters: [{ name: "PDF 和文本笔记", extensions: ["pdf", "md", "txt"] }],
      }),
    );
    return grantDocument(res.filePaths[0]);
  });
  ipcMain.handle("dropDocument", (_, file) => grantDocument(file));
  ipcMain.handle("documentInfo", () => rpc("documentInfo"));
  ipcMain.handle("removeDocument", () => rpc("removeDocument"));
  ipcMain.handle("openGitHub", async (_, url) => {
    if (
      typeof url !== "string" ||
      url.length > 512 ||
      !/^https:\/\/github\.com\/[a-zA-Z\d-]+\/[\w.-]+(?:\/releases(?:\/(?:latest|tag\/[\w.%+~-]+))?)?\/?$/.test(
        url,
      ) ||
      url.split("/").some((part) => part === "." || part === "..")
    )
      return false;
    await shell.openExternal(url);
    return true;
  });
  ipcMain.handle("folder", () => rpc("folder"));
  ipcMain.handle("send", (_, text) => rpc("send", text));
  ipcMain.handle("pickFolder", async () => {
    const current = await rpc("folder");
    const res = await waitingForUser.whileWaiting(() =>
      dialog.showMessageBox(win, {
        message: "允许噜噜读取笔记？",
        detail:
          "所选目录下的 Markdown 和文本笔记可供搜索，相关片段会发给 DeepSeek。移除授权不会清除以往聊天。",
        buttons: current
          ? ["选择目录", "移除授权", "取消"]
          : ["选择目录", "取消"],
        cancelId: current ? 2 : 1,
      }),
    );
    if (current && res.response === 1) return rpc("setFolder", null);
    if (res.response !== 0) return current;
    const { filePaths } = await waitingForUser.whileWaiting(() =>
      dialog.showOpenDialog(win, {
        properties: ["openDirectory"],
      }),
    );
    return filePaths.length ? rpc("setFolder", filePaths[0]) : current;
  });
  ipcMain.on("collapse", (_, small) => {
    const b = win.getBounds(),
      w = small ? 96 : 402,
      h = small ? 96 : 620;
    position(b.x + b.width - w, b.y + b.height - h, w, h);
    if (!small) win.flashFrame(false);
  });
  ipcMain.on("drag", (_, dx, dy) => {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    const b = win.getBounds();
    position(b.x + Math.round(dx), b.y + Math.round(dy), b.width, b.height);
  });
  ipcMain.on("quit", () => app.quit());
  await win.loadFile(path.join(__dirname, "renderer", "index.html"));
  if (!smoke) { win.webContents.send("fold"); return win.showInactive(); }
  await rpc("history");
  const run = (code) => win.webContents.executeJavaScript(code);
  await new Promise((r) => setTimeout(r, 450));
  if (
    !(await run("!!window.lulu && !document.querySelector('#draft').disabled"))
  )
    throw Error("not ready");
  fs.writeFileSync(
    path.join(home, "preview.png"),
    (await win.webContents.capturePage()).toPNG(),
  );
  for (const small of [true, false]) {
    await run("document.querySelector('#pet').click()");
    await new Promise((r) => setTimeout(r, 250));
    if (small) {
      if (!(await run("document.querySelector('#pet img').naturalWidth > 0")))
        throw Error("missing pet image");
      fs.writeFileSync(
        path.join(home, "pet.png"),
        (await win.webContents.capturePage()).toPNG(),
      );
    }
    if (win.getBounds().width !== (small ? 96 : 402))
      throw Error("toggle failed");
  }
  if (process.argv.includes("--live-document")) {
    const selected = path.join(home, "学习计划.md");
    fs.writeFileSync(
      selected,
      "周三复习 Redis，周四复习 Java 内存模型（JMM），周五复习网络。",
    );
    await rpc("setDocument", selected);
    win.webContents.send("recovered");
    async function waitFor(condition) {
      const deadline = Date.now() + 90000;
      while (!(await run(condition))) {
        if (Date.now() > deadline) throw Error("Document check timed out");
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    await waitFor(
      "!document.querySelector('#attached').hidden && !document.querySelector('#draft').disabled",
    );
    await run(
      "document.querySelector('#draft').value='我周四要复习什么？请查一下学习计划。';document.querySelector('#composer').requestSubmit()",
    );
    await waitFor("!!document.querySelector('.source')");
    await run("document.querySelector('.source summary').click()");
    await waitFor(
      "document.querySelector('.source[open] blockquote')?.textContent.includes('JMM')",
    );
    await new Promise((r) => setTimeout(r, 1100));
    fs.writeFileSync(
      path.join(home, "source.png"),
      (await win.webContents.capturePage()).toPNG(),
    );
    await run("document.querySelector('#detach').click()");
    await waitFor(
      "document.querySelector('#attached').hidden && !document.querySelector('.source')",
    );
    console.log("Document checked and detached");
  }
  if (process.argv.includes("--live")) {
    await run(
      "document.querySelector('#draft').value='请在5秒后提醒我喝水'; document.querySelector('#composer').requestSubmit()",
    );
    const limit = Date.now() + 90000;
    while (
      Date.now() < limit &&
      !(await run(
        "!!document.querySelector('.notice') && !!document.querySelector('.assistant')",
      ))
    ) {
      await new Promise((r) => setTimeout(r, 500));
    }
    if (
      !(await run(
        "document.querySelector('.notice')?.textContent.includes('喝水')",
      ))
    )
      throw Error("live reminder failed");
    console.log("Live reminder delivered to desktop");
  }
  console.log("Desktop ready, collapsed and reopened", home);
  app.quit();
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", reveal);
  app.on("before-quit", (event) => {
    if (quitting) return;
    quitting = true;
    if (jobs) {
      event.preventDefault();
      const timeout = new Promise(resolve => setTimeout(resolve, 2000));
      Promise.race([Promise.resolve().then(() => jobs.close()), timeout])
        .then(() => app.quit(), () => app.quit());
    }
    globalShortcut.unregisterAll();
    approval?.abort();
    delegation?.abort();
    child?.kill();
  });
  app.on("window-all-closed", () => app.quit());
  app
    .whenReady()
    .then(start)
    .catch((e) => {
      console.error(e.message);
      child?.kill();
      process.exitCode = 1;
      app.quit();
    });
}
