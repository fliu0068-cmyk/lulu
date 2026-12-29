const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("lulu", {
  read: () => ipcRenderer.invoke("pet:read"),
  send: (text) => ipcRenderer.invoke("pet:send", text),
  cancel: () => ipcRenderer.invoke("pet:cancel"),
  refresh: () => ipcRenderer.invoke("pet:refresh"),
  grant: () => ipcRenderer.invoke("pet:grant"),
  revoke: () => ipcRenderer.invoke("pet:revoke"),
  compact: (value) => ipcRenderer.invoke("pet:compact", value),
  quit: () => ipcRenderer.invoke("pet:quit"),
  onState: (callback) => {
    ipcRenderer.on("pet:state", (_event, value) => callback(value));
  },
});
