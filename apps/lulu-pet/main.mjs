import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, screen } from "electron";
import { isPaired, openProfile } from "./profile.mjs";
import { openChat } from "./chat.mjs";
import { grantFolder, openPdfNode } from "./pdf.mjs";

app.setName("Lulu OpenClaw");
const entry = pathToFileURL(join(import.meta.dirname, "index.html")).href;

async function start() {
  const profile = openProfile();
  if (!isPaired(profile, "operator")) throw Error("Pair first.");
  const runtime = join(profile.dir, "runtime");
  mkdirSync(runtime, { mode: 0o700, recursive: true });
  app.setPath("userData", runtime);
  app.setPath("sessionData", runtime);
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  await app.whenReady();

  const area = screen.getPrimaryDisplay().workArea;
  const full = { width: Math.min(area.width, 410), height: Math.min(area.height, 646) };
  const small = { width: 132, height: 130 };
  const window = new BrowserWindow({
    ...full, x: area.x + area.width - full.width - 12, y: area.y + area.height - full.height - 12,
    title: "噜噜", show: false, frame: false, transparent: true, hasShadow: false,
    resizable: false, alwaysOnTop: true, fullscreenable: false,
    webPreferences: {
      partition: "lulu-openclaw-pet", preload: join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      devTools: false, webSecurity: true, webviewTag: false,
    },
  });
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", event => event.preventDefault());
  contents.on("will-attach-webview", event => event.preventDefault());
  contents.session.setPermissionRequestHandler((_origin, _permission, reply) => reply(false));
  contents.session.setPermissionCheckHandler(() => false);
  contents.session.on("will-download", event => event.preventDefault());

  let closed = false;
  let node;
  let nodeState = "disabled";
  let selecting = false;
  let grantEpoch = 0;
  const snapshot = () => ({ ...chat.snapshot(), nodeState, hasGrant: !!node, selecting });
  const publish = () => {
    if (!closed && !contents.isDestroyed() && contents.getURL() === entry) {
      contents.send("pet:state", snapshot());
    }
  };
  const chat = openChat(profile, publish);
  const approve = async (folder, query, signal) => {
    if (closed || signal.aborted) return false;
    const { response } = await dialog.showMessageBox(window, {
      type: "question", title: "仅本次查找", message: "允许在已选文件夹中查找 PDF 吗？",
      detail: "文件夹「" + basename(folder.root) + "」\n检索词「" + query +
        "」\n仅把匹配的文件名发回已配对的主机，不上传内容或路径。",
      buttons: ["取消", "允许本次查找"], defaultId: 0, cancelId: 0, signal,
    });
    return !closed && !signal.aborted && response === 1;
  };
  async function revoke() {
    grantEpoch++;
    const prior = node;
    node = undefined;
    nodeState = "disabled";
    publish();
    await prior?.revoke();
  }
  async function grant() {
    if (closed || selecting || node) return;
    const epoch = ++grantEpoch;
    selecting = true;
    try {
      if (!isPaired(profile, "node")) {
        nodeState = "unpaired";
        return;
      }
      const chosen = await dialog.showOpenDialog(window, {
        title: "选择一个论文文件夹", buttonLabel: "仅允许查找文件名",
        message: "只查这一层的 PDF 文件名。每次查找都要确认，退出即撤销。",
        properties: ["openDirectory", "dontAddToRecent", "noResolveAliases"],
      });
      if (closed || epoch !== grantEpoch || chosen.canceled || chosen.filePaths.length !== 1) return;
      const folder = await grantFolder(chosen.filePaths[0]);
      if (closed || epoch !== grantEpoch) return;
      nodeState = "connecting";
      node = openPdfNode(profile, folder, (query, signal) => approve(folder, query, signal), (status) => {
        if (closed || epoch !== grantEpoch) return;
        if (status === "unavailable") {
          grantEpoch++;
          node = undefined;
        }
        nodeState = status;
        publish();
      });
      node.start();
    } catch {
      if (epoch === grantEpoch) {
        await revoke();
        nodeState = "unavailable";
      }
    } finally {
      selecting = false;
      publish();
    }
  }
  function resize(compact) {
    const before = window.getBounds();
    const work = screen.getDisplayMatching(before).workArea;
    const { width, height } = compact ? small : full;
    const x = Math.max(work.x, Math.min(before.x + before.width, work.x + work.width) - width);
    const y = Math.max(work.y, Math.min(before.y + before.height, work.y + work.height) - height);
    window.setBounds({ x, y, width, height });
  }

  const handlers = {
    read: snapshot, send: (text) => chat.send(text), cancel: () => chat.cancel(),
    refresh: () => chat.refresh(), grant, revoke, compact: (value) => resize(value === true),
    quit: () => window.close(),
  };
  for (const [method, action] of Object.entries(handlers)) {
    ipcMain.handle("pet:" + method, async (event, arg) => {
      if (closed || event.sender !== contents || event.senderFrame !== contents.mainFrame ||
          event.senderFrame.url !== entry) return;
      try { return await action(arg); } catch { return; }
    });
  }
  const quit = async () => {
    if (closed) return;
    closed = true;
    await Promise.allSettled([revoke(), chat.close()]);
    app.quit();
  };
  contents.on("render-process-gone", () => void quit());
  contents.on("did-start-navigation", (_event, url) => {
    if (url !== entry) void quit();
    else if (node) void revoke();
  });
  window.on("closed", () => void quit());
  app.on("window-all-closed", () => void quit());
  app.on("second-instance", () => {
    if (!closed) { window.show(); window.focus(); }
  });
  await window.loadURL(entry);
  window.show();
  chat.start();
}

start().catch(() => {
  console.error("桌宠未启动。请先用配对工具检查设备与连接配置。");
  app.exit(1);
});
