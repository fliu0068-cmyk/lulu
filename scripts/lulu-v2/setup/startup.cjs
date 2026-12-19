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
    read() {
      try {
        const st=fs.lstatSync(file);
        if(!st.isFile() || st.uid!==process.getuid() || st.mode&0o077) return;
        return validate(JSON.parse(fs.readFileSync(file,"utf8")));
      } catch {return;}
    },
    clear(){fs.rmSync(file,{force:true});}
  };
}
module.exports={startup};
