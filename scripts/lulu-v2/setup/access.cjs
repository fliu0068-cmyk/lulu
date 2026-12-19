const {app,BrowserWindow,ipcMain}=require("electron");
const {fork}=require("node:child_process");
const {join}=require("node:path");
const runtime=join(process.resourcesPath,"trial");
let panel,child;
function openAccess({root,filesHome},parent) {
  if(panel){panel.show();panel.focus();return;}
  panel=new BrowserWindow({
    title:"噜噜 · 离开 Mac 前",width:660,height:640,resizable:false,fullscreenable:false,
    parent,modal:!!parent,titleBarStyle:"hiddenInset",vibrancy:"under-window",backgroundColor:"#00000000",
    webPreferences:{preload:join(__dirname,"access-preload.cjs"),sandbox:true,contextIsolation:true,nodeIntegration:false}
  });
  panel.webContents.setWindowOpenHandler(()=>({action:"deny"}));
  panel.webContents.on("will-navigate",e=>e.preventDefault());
  ipcMain.handle("lulu:access",async(event,key)=>{
    if(!panel || event.sender!==panel.webContents || event.senderFrame!==event.sender.mainFrame || child) return "error";
    if(key==="close"){panel.close();return;}
    if(!["Documents","Desktop","Downloads","computer","ui","web"].includes(key)) return "error";
    return new Promise(resolve=>{
      const proc=fork(join(runtime,"scripts/lulu-v2/setup/access.mjs"),[],{
        execPath:join(runtime,"node"),execArgv:[],cwd:runtime,
        env:{HOME:root,LANG:"zh_CN.UTF-8",PATH:runtime+":/usr/bin:/bin:/usr/sbin:/sbin",TMPDIR:app.getPath("temp"),
          LULU_FILES_HOME:filesHome,LULU_HELPERS:join(process.resourcesPath,"Helpers")},
        stdio:["ignore","ignore","ignore","ipc"]
      });
      child=proc;
      let result="error";
      const timer=setTimeout(()=>proc.kill(),120000);
      proc.on("error",()=>{result="error";});
      proc.once("message",value=>{result=value;});
      proc.once("close",code=>{
        clearTimeout(timer);
        if(child===proc)child=undefined;
        resolve(code===0?result:"error");
      });
      proc.send(key);
    });
  });
  panel.once("closed",()=>{
    ipcMain.removeHandler("lulu:access");
    child?.kill();
    panel=undefined;
  });
  panel.loadFile(join(__dirname,"access.html"));
}
module.exports={openAccess};
