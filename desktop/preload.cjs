const { contextBridge, ipcRenderer: ipc } = require("electron");
function listen(event, callback) {
  const fn = (_, value) => callback(value);
  ipc.on(event, fn);
  return () => ipc.removeListener(event, fn);
}
contextBridge.exposeInMainWorld("lulu", {
  history: () => ipc.invoke("history"),
  folder: () => ipc.invoke("folder"),
  pickFolder: () => ipc.invoke("pickFolder"),
  send: (text) => ipc.invoke("send", text),
  collapse: (small) => ipc.send("collapse", small),
  dragBy: (dx, dy) => ipc.send("drag", dx, dy),
  quit: () => ipc.send("quit"),
  onStatus: (cb) => listen("status", cb),
  onReminder: (cb) => listen("reminder", cb),
});
