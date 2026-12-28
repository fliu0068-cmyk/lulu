import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import type { OwnerAction } from "../shared/personal-owner.ts";
import type { DeviceCall } from "./bridge.ts";
import { ownerProfile, privateInput } from "./owner-profile.ts";
import { ownerSession } from "./owner-session.ts";

// Set the independent product identity before Electron starts the first session.
app.setName("Lulu Personal");
const root = join(app.getPath("appData"), app.getName());
mkdirSync(root, { recursive: true, mode: 0o700 });
app.setPath("userData", root);
app.setPath("sessionData", root);

async function start() {
  const input = privateInput();
  // An invalid frame can arrive before Electron is ready. Handle it in the shell.
  void input.catch(() => {});
  await app.whenReady();
  const file = join(import.meta.dirname, "renderer/index.html");
  const url = pathToFileURL(file).href;
  const window = new BrowserWindow({
    title: "噜噜 · 个人对话",
    width: 460,
    height: 720,
    minWidth: 320,
    minHeight: 360,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      partition: "lulu-personal",
      preload: join(import.meta.dirname, "preload.cjs"),
    },
  });
  const contents = window.webContents;
  function emit(name: string, ...values: unknown[]) {
    if (!contents.isDestroyed() && contents.getURL() === url) contents.send(name, ...values);
  }
  const owner = ownerSession({
    profile: ownerProfile(root),
    choose: async () => {
      const result = await dialog.showOpenDialog(window, {
        title: "选择已核对的私人连接文件夹",
        buttonLabel: "使用此连接",
        properties: ["openDirectory", "dontAddToRecent"],
      });
      return result.canceled ? undefined : result.filePaths[0];
    },
    save: async (defaultPath) => {
      const result = await dialog.showSaveDialog(window, {
        title: "保存原件",
        message: "请选择新文件名。已有文件会保留，保存后不会自动打开。",
        properties: ["createDirectory", "dontAddToRecent"],
        defaultPath,
        buttonLabel: "保存",
      });
      return result.canceled ? undefined : result.filePath;
    },
    state: (state) => emit("personal:state", state),
    event: (scope, event) => emit("personal:event", scope, event),
  });
  const trusted = (event: Electron.IpcMainInvokeEvent) =>
    event.sender === contents &&
    event.senderFrame === contents.mainFrame &&
    event.senderFrame.url === url;
  contents.on("render-process-gone", owner.invalidate);
  contents.on("did-start-navigation", owner.invalidate);
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  ipcMain.handle("personal:read", (event) => (trusted(event) ? owner.read() : undefined));
  ipcMain.handle("personal:act", (event, scope: number, action: OwnerAction) =>
    trusted(event) ? owner.act(scope, action) : undefined,
  );
  ipcMain.handle("personal:request", (event, scope: number, request: DeviceCall) =>
    trusted(event) ? owner.request(scope, request) : { ok: false, reason: "revoked" },
  );
  app.on("second-instance", () => {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });
  window.on("closed", () => {
    owner.close();
    for (const channel of ["personal:read", "personal:act", "personal:request"])
      ipcMain.removeHandler(channel);
    app.quit();
  });
  void owner.start(input);
  await window.loadFile(file);
  window.show();
}
if (app.requestSingleInstanceLock()) {
  start().catch(() => {
    console.error("无法打开个人对话，请检查本机的存储权限。");
    app.exit(1);
  });
} else app.quit();
