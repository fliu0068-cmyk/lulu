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
  if(!["computer","web","ui"].includes(key)) throw Error("unknown permission");
  const result=key==="computer"
    ? await (await import("../weixin-supervisor/computer-use.mjs")).computerStatus(undefined,true)
    : await (await import("../weixin-supervisor/ui-bridge.mjs")).bridge({probe:"yes"},AbortSignal.timeout(15000),key==="web");
  if(result.unavailable || result.installed===false) return "error";
  return result.trusted===true?"ready":"denied";
}
if(process.send) process.once("message",async key=>{
  let result="error";
  try {result=await probe(key,process.env.LULU_FILES_HOME);} catch {}
  process.send(result,()=>process.disconnect());
});
