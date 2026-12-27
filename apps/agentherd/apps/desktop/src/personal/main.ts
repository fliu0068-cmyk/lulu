import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { personalClient } from "../../../../packages/personal-service/src/device-transport.ts";
import { type DeviceCall, dispatchDevice } from "./bridge.ts";
import { createOriginalPickup } from "./originals.ts";

// This entry has no Host, local listener, updater, shell bridge or coding-agent launcher.
// Provision a device session over a private pipe, never a URL, process argument or page.
async function connection() {
  if (process.stdin.isTTY) throw Error("Missing device connection");
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 4096) throw Error("Invalid device connection");
  }
  const value = JSON.parse(input);
  if (
    typeof value?.origin !== "string" ||
    typeof value.token !== "string" ||
    !/^[a-zA-Z0-9_-]{43}$/.test(value.token)
  )
    throw Error("Invalid device connection");
  return personalClient(value.origin, value.token);
}

async function start() {
  const client = await connection();
  await app.whenReady();
  const file = join(import.meta.dirname, "renderer/index.html");
  const url = pathToFileURL(file).href;
  const window = new BrowserWindow({
    title: "噜噜 · 个人对话",
    width: 440,
    height: 680,
    minWidth: 300,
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
  const pickup = createOriginalPickup(client, async (defaultPath) => {
    const result = await dialog.showSaveDialog(window, {
      title: "保存原件",
      defaultPath,
      buttonLabel: "保存",
    });
    return result.canceled ? undefined : result.filePath;
  });
  const bridge = { ...client, ...pickup };
  const contents = window.webContents;
  contents.on("render-process-gone", pickup.invalidate);
  contents.on("did-start-navigation", pickup.invalidate);
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  ipcMain.handle("personal:request", async (event, request: DeviceCall) => {
    if (
      event.sender !== contents ||
      event.senderFrame !== contents.mainFrame ||
      event.senderFrame.url !== url
    )
      return { ok: false, reason: "revoked" };
    const result = await dispatchDevice(bridge, request);
    if (!result.ok && result.reason === "revoked") pickup.invalidate();
    return result;
  });
  const off = client.subscribe((event) => {
    if (typeof event === "string") pickup.invalidate();
    if (!contents.isDestroyed() && contents.getURL() === url)
      contents.send("personal:event", event);
  });
  window.on("closed", () => {
    pickup.invalidate();
    off();
    ipcMain.removeHandler("personal:request");
    app.quit();
  });
  await window.loadFile(file);
  window.show();
}
start().catch(() => {
  console.error("无法连接个人服务，请检查设备连接。");
  app.exit(1);
});
