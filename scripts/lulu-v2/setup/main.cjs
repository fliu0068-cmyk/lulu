const { app, BrowserWindow, ipcMain } = require("electron");
const { fork } = require("node:child_process");
const { join } = require("node:path");
const { homedir } = require("node:os");
const { existsSync } = require("node:fs");
const state = require("./startup.cjs").startup(homedir());
const {root,prior}=state;
setup();

function setup() {
  const runtime = join(process.resourcesPath, "trial");
  const env = { HOME: root, PATH: join(runtime) + ":/usr/bin:/bin:/usr/sbin:/sbin", LANG: "zh_CN.UTF-8", TMPDIR: app.getPath("temp") };

  const oldBinding = () => existsSync(prior);
  let reuse=false, catalog, model, win, pending, binding, configured = false, busy = false, exiting = false;
  const send = (type, data) => {
    if (!win?.isDestroyed()) win.webContents.send("setup:state", {type,data});
  };
  function child() {
    return fork(join(runtime,"scripts/lulu-v2/setup/worker.mjs"), [], {
      cwd: runtime, env: {...env,LULU_PRIOR_DB:prior,LULU_USE_PRIOR:reuse?"1":"0",LULU_FILES_HOME:homedir(),LULU_HELPERS:join(process.resourcesPath,"Helpers")}, execPath: join(runtime,"node"), execArgv: [],
      stdio: ["ignore","ignore","ignore","ipc"]
    });
  }
  function run(action,value) {
    return new Promise((resolve,reject) => {
      const proc = child();
      pending = {proc,action};
      const timer = setTimeout(() => proc.kill(), action === "qr" ? 170000 : 100000);
      let result;
      proc.on("message",msg => {
        if (pending?.proc !== proc || pending.cancelled) return;
        if (msg.type === "qr" && action === "qr") send("qr",msg.data);
        if (msg.type === "done") result = msg.data;
      });
      proc.once("error", reject);
      proc.once("close", () => {
        clearTimeout(timer);
        const cancelled = pending?.cancelled;
        if (pending?.proc === proc) pending = undefined;
        if (result === undefined || cancelled) reject(Error("not completed"));
        else resolve(result);
      });
      proc.send({action,value});
    });
  }
  ipcMain.handle("setup:request", async (event, action, value) => {
    if (event.senderFrame !== win.webContents.mainFrame || event.sender !== win.webContents || exiting) return {error:"closed"};

    if (action === "cancel" && pending?.action === "qr") {
      pending.cancelled = true;
      pending.proc.kill();
      return {};
    }
    if (busy) return {error:"busy"};
    busy = true;
    try {
      if(action==="access" && configured) {
        require("./access.cjs").openAccess(state,win);
        return {};
      }
      if (action === "status") {
        reuse=false;
        ({binding,configured,catalog,model} = await run("status"));
        return {configured,catalog,model,paired:!!binding,blocked:oldBinding()};
      }
      if (action === "model" && !configured) {
        configured = await run("model",value);
        if(configured) model=value.model;
        return {configured};
      }
      if (action === "reuse" && configured && oldBinding()) {
        reuse=true;
        try {
          binding=await run("reuse");
          if(!binding) throw Error();
          return {paired:true};
        } catch {
          reuse=false; binding=undefined;
          return {error:"occupied"};
        }
      }
      if (action === "qr" && configured && !binding && !oldBinding()) {
        binding = await run("qr");
        return {paired:!!binding};
      }
      if (action === "start" && configured && typeof value === "boolean") {
        if (value && (!binding || oldBinding()!==reuse)) return {error:"blocked"};

        const home = await run("activate",value ? binding : null);
        if (exiting || win.isDestroyed()) return {error:"closed"};
        if (value && oldBinding()!==reuse) return {error:"blocked"};
        state.save(home,value ? binding : null,value && reuse);
        app.relaunch({args:[]});
        setImmediate(()=>app.quit());
        return {started:true};
      }
      return {error:"blocked"};
    } catch { return {error:action}; }
    finally { busy = false; }
  });
  app.on("second-instance",()=>{win?.show();win?.focus();});
  app.on("before-quit",()=>{
    exiting = true;
    pending?.proc.kill();

  });
  app.on("window-all-closed",()=>app.quit());
  require("electron").nativeTheme.themeSource = "dark";
  app.whenReady().then(()=>{
    app.dock?.setIcon(join(__dirname,"lulu.png"));
    win = new BrowserWindow({
      title:"噜噜 · 开始使用",width:920,height:640,minWidth:760,minHeight:570,
      vibrancy:"under-window",visualEffectState:"active",backgroundColor:"#00000000",titleBarStyle:"hiddenInset",show:false,
      webPreferences:{preload:join(__dirname,"preload.cjs"),sandbox:true,contextIsolation:true,nodeIntegration:false}
    });
    win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
    win.webContents.on("will-navigate", e=>e.preventDefault());
    win.once("ready-to-show",()=>win.show());
    win.loadFile(join(__dirname,"index.html"));
  });
}
