// A local queue for explicitly authorized Codex turns. No startup or timeout replay.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { runCodex } from "./codex.mjs";

const pending = job => ["queued","running"].includes(job.state);
const followup = "请先检查项目现状和上一轮已经完成的工作。已完成就总结结果；只继续未完成且结果明确的部分。结果未知的操作不要重复执行，请先向我核实。";

function identity(cwd) {
  const stat = fs.statSync(cwd, {bigint:true});
  if (!stat.isDirectory()) throw Error("请选择项目目录");
  return stat.dev + ":" + stat.ino;
}

function taskText(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 16000)
    throw Error("请输入 1 到 16000 字的任务");
  return value.trim();
}

function readJobs(file) {
  if (!fs.existsSync(file)) return new Map();
  const jobs = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(jobs)) throw Error("任务记录无法读取");
  return new Map(jobs.map(row => [row.id,row]));
}

function save(file, records) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(Array.from(records.values())), {mode:0o600,flush:true});
  fs.renameSync(tmp,file);
}

// Callers confirm the project and proposed task before start/resume. ACP permissions
// apply to just one request, independently of that delegation.
export function createJobs({home, approve=async()=>false, onChange=()=>{}, run=runCodex, timeoutMs=600000}) {
  const file = path.join(home,"codex-jobs.json");
  const jobs = readJobs(file);
  const active = new Map();
  let closed=false;
  const get = id => jobs.has(id) ? structuredClone(jobs.get(id)) : undefined;
  function update(id, patch) {
    const prior = jobs.get(id);
    const next = {...prior, ...patch, id, updatedAt:Math.max(Date.now(), (prior?.updatedAt || 0) + 1)};
    jobs.set(id,next);
    try { save(file,jobs); }
    catch {
      if (prior) jobs.set(id,prior); else jobs.delete(id);
      throw Error("无法保存任务记录，请检查磁盘空间及目录权限");
    }
    if (!closed) {
      try {onChange(get(id));} catch { /* The window may already be gone. */ }
    }
    return get(id);
  }

  // The desktop is the only owner of this queue. Relaunch never starts a process.
  let interrupted=false;
  for(const job of jobs.values()) if(pending(job)) {
    job.state="interrupted";
    job.status="上次退出时尚未完成，请核实后继续";
    job.updatedAt=Date.now();
    interrupted=true;
  }
  if(interrupted) save(file,jobs);

  function enqueue(job) {
    if(closed) throw Error("任务队列已关闭");
    const record=update(job.id, {...job,state:"queued",status:"等待空闲位置",result:"", approvals:[]});
    queueMicrotask(pump);
    return record;
  }
  function pump(){
    if(closed) return;
    const queued = [...jobs.values()].filter(job=>job.state==="queued").sort((a,b)=>a.updatedAt-b.updatedAt);
    for(const job of queued) {
      if(active.size>=2 || closed) break;
      if(jobs.get(job.id).state!=="queued" || [...active.values()].some(x=>x.folder===job.folder)) continue;
      void execute(job);
    }
  }

  async function execute(job){
    const {id, cwd, folder, prompt,sessionId}=job;
    const controller = new AbortController();
    const {signal}=controller;
    active.set(id,{controller,folder});
    const timer=setTimeout(()=>controller.abort(),timeoutMs);
    const current=()=>!closed && !signal.aborted && active.get(id)?.controller===controller;
    let status=sessionId?"正在恢复 Codex 会话":"正在连接 Codex";
    try {
      if(identity(cwd)!==folder || fs.realpathSync(cwd)!==cwd)
        throw Error("项目目录已变化");
      update(id,{state:"running",status});
      const result=await run(cwd,prompt,{
        sessionId,
        signal,
        onSession(value){
          signal.throwIfAborted();
          if(!value || (sessionId && sessionId!==value)) throw Error("会话不匹配");
          status="Codex 正在处理项目";
          update(id,{sessionId:value,status});
        },
        status(text){
          if(!current() || !text || text===status) return;
          status=text.slice(0,100);
          update(id,{status});
        },
        async approve(detail){
          if(!current()) return false;
          update(id,{status:"等待你确认本次操作"});
          const allowed=(await approve(get(id),detail,signal))===true;
          if(!current()) return false;
          // Keep the decision, not command arguments or file contents.
          const approvals=jobs.get(id).approvals.concat([{at:Date.now(),allowed}]);
          update(id,{approvals,status});
          return allowed && current();
        },
      });
      if(!current()) throw Error("已停止");
      update(id,{state:"done",status:"Codex 已回复，请查看结果",result});
    }catch{
      if(!closed && pending(jobs.get(id))) {
        const status=signal.aborted?"已超时，操作结果请先核实":
          "未取得完整结果，请先核实项目、Codex 登录和会话状态";
        update(id,{state:"failed",status});
      }
    }finally{
      clearTimeout(timer);
      active.delete(id);
      queueMicrotask(pump);
    }
  }

  return {
    get,
    list:()=>[...jobs.values()].sort((a,b)=>b.updatedAt-a.updatedAt).map(job=>get(job.id)),
    start({cwd, task, conversation}){
      const project=fs.realpathSync(cwd);
      const prompt=taskText(task);
      return enqueue({id:randomUUID(),cwd:project,folder:identity(project),task:prompt,prompt,
        conversation,createdAt:Date.now(),previous:[]});
    },
    resume(id,text){
      const job=jobs.get(id);
      if(!job || pending(job) || active.has(id)) throw Error("任务不存在或仍在执行");
      if(identity(job.cwd)!==job.folder) throw Error("项目目录已变化，请重新选择");
      const prompt=taskText(text?.trim() || (job.sessionId ? followup : ""));
      const {state,result,updatedAt,approvals}=job;
      const previous=job.previous.concat([{prompt:job.prompt,state,result,updatedAt,approvals}]).slice(-5);
      return enqueue({...job,prompt,previous});
    },
    cancel(id){
      const job=jobs.get(id);
      if(job && pending(job)){
        active.get(id)?.controller.abort();
        update(id,{state:"cancelled",status:job.state==="running"?"已取消，已执行的操作不会撤销":"已取消排队"});
      }
      return get(id);
    },
    close(){
      closed=true;
      for(const {controller} of active.values()) controller.abort();
      for(const job of jobs.values()) if(pending(job))
        update(job.id,{state:"interrupted",status:"已退出，请核实后继续"});
    }
  };
}
