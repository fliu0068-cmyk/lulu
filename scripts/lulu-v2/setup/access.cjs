const { BrowserWindow, ipcMain, shell } = require("electron");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

// The signed panel lives in Resources/app/setup and the helper in Resources/trial.
const runtime = join(__dirname, "../../trial");
const view = join(__dirname, "access.html");
let panel;

function openAccess({ filesHome }, parent) {
  if (panel) { panel.show(); panel.focus(); return; }
  const current = new BrowserWindow({
    title: "噜噜 · 检查 Mac 权限", width: 660, height: 722,
    show: false, resizable: false, fullscreenable: false, parent, modal: !!parent,
    titleBarStyle: "hiddenInset", backgroundColor: "#181818",
    webPreferences: {
      preload: join(__dirname, "access-preload.cjs"),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  panel = current;
  const lifetime = new AbortController();
  let checking = false;
  current.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  current.webContents.on("will-navigate", (event) => event.preventDefault());
  ipcMain.handle("lulu:access", async (event, key) => {
    if (panel !== current || event.sender !== current.webContents ||
        !event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== pathToFileURL(view).href) return "error";
    if (key === "close") { current.close(); return; }
    if (checking) return "error";
    checking = true;
    try {
      if (key === "title-settings") {
        await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility");
        return "opened";
      }
      if (key === "settings") {
        await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders");
        return "opened";
      }
      // The renderer may select a capability, never a path, program or argument.
      const { probe, checkTitles } = await import(pathToFileURL(join(runtime, "scripts/lulu-v2/setup/access.mjs")).href);
      if (panel !== current) return "error";
      if (key === "titles") return await checkTitles(join(runtime, "LuluTitles"));
      return await probe(key, filesHome, join(runtime, "LuluFiles"), lifetime.signal);
    } catch {
      return "error";
    } finally {
      checking = false;
    }
  });
  current.once("closed", () => {
    lifetime.abort();
    ipcMain.removeHandler("lulu:access");
    panel = undefined;
  });
  current.once("ready-to-show", () => { if (panel === current) current.show(); });
  current.loadFile(view);
}
module.exports = { openAccess };
