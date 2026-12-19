import {app,Menu} from "electron";
import {homedir} from "node:os";
import {join} from "node:path";
import {fork} from "node:child_process";
import {writeFileSync} from "node:fs";
import access from "./access.cjs";
import startupModule from "./startup.cjs";

process.umask(0o077);
const state=startupModule.startup(homedir());
const selected=state.read();
const {root,prior,filesHome}=state;
const runtime=join(process.resourcesPath,"trial");
app.setPath("userData",join(root,"welcome"));
if (!app.requestSingleInstanceLock()) app.quit();
else if(!selected) {
  await import("./main.cjs");
} else {
  // Load the desktop before Electron ready, in this same app. Only Node polls Weixin.
  process.env.HOME=root;
  process.env.AGENTHERD_HOME=selected.home;
  process.env.PATH=runtime+":/usr/bin:/bin:/usr/sbin:/sbin";
  await import("../out/main/index.js");
  let proc,quitting=false;
  function status(label) {
    if(quitting) return;
    writeFileSync(join(root,"wechat-status.json"),JSON.stringify({label,at:Date.now(),pid:process.pid}),{mode:0o600});
    app.dock?.setMenu(Menu.buildFromTemplate([
      {label,enabled:false},
      {label:"检查远程权限…",click:()=>access.openAccess(state)},
      ...(selected.binding&&!proc?[{label:"重新连接微信",click:connect}]:[]),
      {label:"重新设置噜噜…",click:()=>{
        state.clear();
        // The wizard must resolve the real home, even when relaunch inherits the desktop environment.
        process.env.HOME=filesHome;
        delete process.env.AGENTHERD_HOME;
        app.relaunch({args:[]});
        app.quit();
      }}
    ]));
  }
  function connect() {
    if(proc || quitting) return;
    if(!selected.binding) return status("仅使用桌面");
    const child=fork(join(runtime,"scripts/lulu-v2/setup/worker.mjs"),[],{
      execPath:join(runtime,"node"),execArgv:[],cwd:runtime,
      env:{HOME:root,LANG:"zh_CN.UTF-8",PATH:process.env.PATH,TMPDIR:app.getPath("temp"),
        LULU_PRIOR_DB:prior,LULU_USE_PRIOR:selected.reuse?"1":"0",LULU_FILES_HOME:filesHome,
        LULU_HELPERS:join(process.resourcesPath,"Helpers")},
      stdio:["ignore","ignore","ignore","ipc"]
    });
    proc=child;
    status("微信连接中");
    child.on("message",m=>{
      if(proc!==child) return;
      if(m.type==="online") status("微信已连接");
      if(m.type==="offline") status("微信正在重连");
    });
    child.on("error",()=>{if(proc===child)status("微信连接异常");});
    child.once("close",()=>{
      if(proc!==child)return;
      proc=undefined;
      status("微信未连接，请重试或重新设置");
    });
    child.send({action:"listen",value:selected.binding,home:selected.home});
  }
  app.on("before-quit",()=>{
    if(quitting)return;
    quitting=true;
    proc?.kill("SIGTERM");
  });
  app.whenReady().then(connect);
}
