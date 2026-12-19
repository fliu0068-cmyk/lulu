const {contextBridge,ipcRenderer}=require("electron");
contextBridge.exposeInMainWorld("access",key=>ipcRenderer.invoke("lulu:access",key));
