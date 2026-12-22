import {lstat,opendir,realpath} from "node:fs/promises";
import {join} from "node:path";

export async function probe(key,home) {
  if (["Documents","Desktop","Downloads"].includes(key)) {
    const path=join(home,key);
    try {
      if (!(await lstat(path)).isDirectory() || await realpath(path)!==path) return "unsupported";
      // Exercise directory enumeration like the listener. Never return or persist names.
      const dir=await opendir(path,{bufferSize:1});
      try { await dir.read(); } finally { await dir.close(); }
      return "ready";
    } catch(e) {
      if(e.code==="ENOENT") return "missing";
      return ["EACCES","EPERM"].includes(e.code)?"denied":"error";
    }
  }
  throw Error("unknown permission");
}
if(process.send) process.once("message",async key=>{
  let result="error";
  try {result=await probe(key,process.env.LULU_FILES_HOME);} catch {}
  process.send(result,()=>process.disconnect());
});
