const {contextBridge,ipcRenderer} = require("electron");
contextBridge.exposeInMainWorld("setup",{
  request:(action,value)=>ipcRenderer.invoke("setup:request",action,value),
  observe:fn=>ipcRenderer.on("setup:state",(_,msg)=>fn(msg))
});
