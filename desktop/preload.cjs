const { contextBridge, ipcRenderer: ipc } = require("electron");
function listen(event, callback) {
  const fn = (_, value) => callback(value);
  ipc.on(event, fn);
  return () => ipc.removeListener(event, fn);
}
contextBridge.exposeInMainWorld("lulu", {
  history: (before) => ipc.invoke("history", before),
  sessions: () => ipc.invoke("sessions"),
  switchSession: (id) => ipc.invoke("switchSession", id),
  deleteSession: (id) => ipc.invoke("deleteSession", id),
  search: (query) => ipc.invoke("search", query),
  overview: () => ipc.invoke("overview"),
  forget: (id) => ipc.invoke("forget", id),
  cancelReminder: (id) => ipc.invoke("cancelReminder", id),
  pauseReminder: (id) => ipc.invoke("pauseReminder", id),
  resumeReminder: (id) => ipc.invoke("resumeReminder", id),
  stop: () => ipc.invoke("stop"),
  onDelta: (cb) => listen("delta", cb),
  onRecovered: (cb) => listen("recovered", cb),
  onExpand: (cb) => listen("expand", cb),
  folder: () => ipc.invoke("folder"),
  pickFolder: () => ipc.invoke("pickFolder"),
  send: (text) => ipc.invoke("send", text),
  collapse: (small) => ipc.send("collapse", small),
  dragBy: (dx, dy) => ipc.send("drag", dx, dy),
  quit: () => ipc.send("quit"),
  onStatus: (cb) => listen("status", cb),
  onReminder: (cb) => listen("reminder", cb),
});
