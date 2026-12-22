const {join,basename}=require("node:path");
const fs=require("node:fs");
const {randomUUID}=require("node:crypto");

function startup(filesHome) {
  const root=join(filesHome,".lulu-trial");
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  function check(dir) {
    const info=fs.lstatSync(dir);
    if(!info.isDirectory() || (info.mode&0o077) || info.uid!==process.getuid()) throw Error("unsafe profile");
  }
  check(root);
  const file=join(root,"startup.json");
  const prior=join(filesHome,"Library/Application Support/MiniHarness-Lulu-Weixin/channel.sqlite");
  function validate({profile,binding,reuse}) {
    if(typeof profile!=="string" || typeof reuse!=="boolean") throw Error("profile");
    if(profile==="desktop") {
      if(binding!==null || reuse) throw Error("desktop");
    } else if(!/^\.lulu-wx-[a-f0-9]{24}$/.test(profile) ||
      typeof binding!=="string" || !/^[a-f0-9]{64}$/.test(binding) || fs.existsSync(prior)!==reuse) throw Error("binding");
    const home=join(root,profile);
    check(home);
    if(!fs.lstatSync(join(home,"config.json")).isFile()) throw Error("config");
    return {home,binding,reuse};
  }
  return {root,prior,filesHome,
    save(home,binding,reuse) {
      const record={profile:basename(home),binding,reuse};
      if(validate(record).home!==home) throw Error("path");
      const tmp=file+"."+randomUUID();
      fs.writeFileSync(tmp,JSON.stringify(record),{mode:0o600,flag:"wx"});
      fs.renameSync(tmp,file);
    },
    read(args = []) {
      // A single wizard launch must not erase the original app's startup choice.
      if (args.includes("--lulu-setup")) return;
      try {
        const st=fs.lstatSync(file);
        if(!st.isFile() || st.uid!==process.getuid() || st.mode&0o077) return;
        return validate(JSON.parse(fs.readFileSync(file,"utf8")));
      } catch {return;}
    },
    clear(){fs.rmSync(file,{force:true});}
  };
}
// Only a fresh response from this launch proves that polling is online.
// Terminal states do not emit periodic heartbeats.
function weixinLabel(heartbeat, session, started, now) {
  const unknown = "微信连接未确认";
  if (!heartbeat || heartbeat.session !== session)
    return now - started > 65000 ? unknown : "微信连接中";
  const { at, state } = heartbeat;
  if (!Number.isSafeInteger(at) || at < started || at > now) return unknown;
  if (state === "expired") return "微信登录已失效，桌宠仍可使用";
  if (state === "invalid-link") return "微信档案不匹配，请重新设置";
  if (state === "stopped") return "微信已停止";
  if (now - at > 65000) return unknown;
  switch (state) {
    case "online": return "微信已连接";
    case "offline": return "微信正在重连";
    case "send-error": return "微信发送未确认";
    default: return unknown;
  }
}
function canReconnect(heartbeat, session) {
  // Restarting cannot repair an expired login or a broken local link.
  return heartbeat?.session !== session || !["expired", "invalid-link"].includes(heartbeat.state);
}
module.exports={startup, weixinLabel, canReconnect};
