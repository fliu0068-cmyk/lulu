// A local queue for explicitly authorized Codex turns. No startup or timeout replay.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AcpSessionError, runCodex } from "./codex.mjs";

const pending = job => ["queued", "running"].includes(job.state);
const followup = "请先检查项目现状和上一轮已经完成的工作。已完成就总结结果；只继续未完成且结果明确的部分。结果未知的操作不要重复执行，请先向我核实。";
const states = new Set(["queued", "running", "done", "cancelled", "failed", "interrupted"]);
const stamp = prior => Math.max(Date.now(), (prior?.updatedAt || 0) + 1);

function identity(cwd) {
  const stat = fs.statSync(cwd, { bigint: true });
  if (!stat.isDirectory()) throw Error("请选择项目目录");
  return stat.dev + ":" + stat.ino;
}

function matchesProject(job) {
  try {
    return identity(job.cwd) === job.folder && fs.realpathSync(job.cwd) === job.cwd;
  } catch {
    return false;
  }
}

// Canonical paths keep aliases together. An edit from the parent workspace
// could change files in a child workspace, so those two must also take turns.
function overlaps(a, b) {
  const prefix = cwd => cwd.endsWith(path.sep) ? cwd : cwd + path.sep;
  return a.folder === b.folder || a.cwd.startsWith(prefix(b.cwd)) || b.cwd.startsWith(prefix(a.cwd));
}

function taskText(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 16000)
    throw Error("请输入 1 到 16000 字的任务");
  return value.trim();
}

function readJobs(file) {
  const jobs = new Map();
  let contents;
  try {
    contents = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return jobs;
    throw error;
  }
  const rows = JSON.parse(contents);
  if (!Array.isArray(rows)) throw Error("任务记录无法读取");
  for (const row of rows) {
    if (!row || typeof row.id !== "string" || !row.id || jobs.has(row.id) ||
        !states.has(row.state) || !path.isAbsolute(row.cwd) || typeof row.folder !== "string" ||
        typeof row.task !== "string" || typeof row.prompt !== "string" ||
        !Number.isSafeInteger(row.updatedAt) || !Array.isArray(row.previous) ||
        !Array.isArray(row.approvals) || (row.sessionId != null && typeof row.sessionId !== "string"))
      throw Error("任务记录不完整");
    jobs.set(row.id, row);
  }
  return jobs;
}

function save(file, records) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(Array.from(records.values())), { mode: 0o600, flush: true });
  fs.renameSync(tmp, file);
}

// Callers confirm the project and proposed task before start/resume. ACP permissions
// apply to just one request, independently of that delegation.
export function createJobs({ home, approve = async () => false, onChange = () => {}, run = runCodex, timeoutMs = 600000 }) {
  const file = path.join(home, "codex-jobs.json");
  let jobs;
  let unavailable = "";
  try {
    jobs = readJobs(file);
  } catch {
    // Never overwrite a damaged ledger with an empty queue. Chat stays usable.
    jobs = new Map();
    unavailable = "任务记录无法读取，已暂停委派。请检查 codex-jobs.json 并重启噜噜。";
  }
  const active = new Map();
  let closed = false;
  const get = id => jobs.has(id) ? structuredClone(jobs.get(id)) : undefined;
  function writable() {
    if (unavailable) throw Error(unavailable);
    if (closed) throw Error("任务队列已关闭");
  }
  function notify(id) {
    if (!closed) {
      try { onChange(get(id)); } catch { /* The window may already be gone. */ }
    }
  }
  function storageFailed() {
    // A failed save must not leave a queued record that pump immediately retries.
    unavailable = "任务记录无法保存，已暂停委派。请检查磁盘空间与目录权限并重启噜噜。";
    for (const { controller } of active.values()) controller.abort();
    for (const job of jobs.values()) if (pending(job)) {
      Object.assign(job, { state: "failed", status: unavailable + "请先核实操作结果。", updatedAt: stamp(job) });
      notify(job.id);
    }
  }
  function update(id, patch) {
    writable();
    const prior = jobs.get(id);
    const next = { ...prior, ...patch, id, updatedAt: stamp(prior) };
    jobs.set(id, next);
    try {
      save(file, jobs);
    } catch {
      if (prior) jobs.set(id, prior); else jobs.delete(id);
      storageFailed();
      throw Error(unavailable);
    }
    notify(id);
    return get(id);
  }

  function interruptPending(status) {
    let changed = false;
    for (const job of jobs.values()) if (pending(job)) {
      Object.assign(job, { state: "interrupted", status, updatedAt: stamp(job) });
      changed = true;
    }
    if (changed) {
      try { save(file, jobs); } catch { storageFailed(); }
    }
  }

  // The desktop is the only owner of this queue. Relaunch never starts a process.
  interruptPending("上次退出时尚未完成，请核实后继续");

  function enqueue(job) {
    const record = update(job.id, { ...job, turnId: randomUUID(), state: "queued", status: "等待空闲位置", result: "", approvals: [] });
    queueMicrotask(pump);
    return record;
  }
  function pump() {
    if (closed || unavailable) return;
    const queued = [...jobs.values()].filter(job => job.state === "queued").sort((a, b) => a.updatedAt - b.updatedAt);
    for (const job of queued) {
      if (active.size >= 2 || closed || unavailable) break;
      if (jobs.get(job.id).state !== "queued" || [...active.values()].some(x => overlaps(x.job, job))) continue;
      void execute(job);
    }
  }

  async function execute(job) {
    const { id, cwd, prompt, sessionId } = job;
    const controller = new AbortController();
    const { signal } = controller;
    const { promise, resolve } = Promise.withResolvers();
    active.set(id, { controller, job, done: promise });
    const deadline = performance.now() + timeoutMs;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const current = () => {
      // A synchronous write or a buffered ACP response may beat an overdue timer.
      if (performance.now() >= deadline) controller.abort();
      return !closed && !signal.aborted && active.get(id)?.controller === controller;
    };
    let status = sessionId ? "正在恢复 Codex 会话" : "正在连接 Codex";
    try {
      if (!matchesProject(job)) {
        update(id, { state: "failed", status: "项目目录已变化，请重新选择" });
        return;
      }
      update(id, { state: "running", status });
      if (!current()) throw Error("已停止");
      const result = await run(cwd, prompt, {
        sessionId,
        signal,
        onSession(value) {
          if (!current()) throw Error("已停止");
          if (typeof value !== "string" || !value || (sessionId && sessionId !== value))
            throw Error("会话不匹配");
          status = "Codex 正在处理项目";
          update(id, { sessionId: value, status });
          if (!current()) throw Error("已停止");
        },
        status(text) {
          if (!current() || !text || text === status) return;
          status = text.slice(0, 100);
          try { update(id, { status }); } catch { controller.abort(); }
        },
        async approve(detail) {
          if (!current()) return false;
          update(id, { status: "等待你确认本次操作" });
          let allowed = false;
          try { allowed = (await approve(get(id), detail, signal)) === true; }
          catch { /* A closed dialog must not grant permission. */ }
          if (!current()) return false;
          const approvals = jobs.get(id).approvals.concat([{ at: Date.now(), allowed }]);
          update(id, { approvals, status });
          return allowed && current();
        },
      });
      if (!current()) throw Error("已停止");
      update(id, { state: "done", status: "Codex 已回复，请查看结果", result });
    } catch (error) {
      if (!closed && !unavailable && pending(jobs.get(id))) {
        const reason = signal.aborted ? "已超时，操作结果请先核实" :
          error instanceof AcpSessionError ? error.message :
          "未取得完整结果，请先核实项目、Codex 登录和会话状态";
        try { update(id, { state: "failed", status: reason }); }
        catch { /* storageFailed already stopped the queue. */ }
      }
    } finally {
      clearTimeout(timer);
      // Close any outstanding permission dialog if the ACP peer disappeared.
      controller.abort();
      active.delete(id);
      resolve();
      queueMicrotask(pump);
    }
  }

  return {
    get unavailable() { return unavailable; },
    get,
    list: () => [...jobs.values()].sort((a, b) => b.updatedAt - a.updatedAt).map(job => get(job.id)),
    start({ cwd, task, conversation, question }) {
      writable();
      const project = fs.realpathSync(cwd);
      const prompt = taskText(task);
      return enqueue({ id: randomUUID(), cwd: project, folder: identity(project), task: prompt, prompt,
        conversation, question, autoResume: false, createdAt: Date.now(), previous: [] });
    },
    resume(id, text) {
      writable();
      const job = jobs.get(id);
      if (!job || pending(job) || active.has(id)) throw Error("任务不存在或仍在执行");
      if (!matchesProject(job)) throw Error("项目目录已变化，请重新选择");
      const autoResume = !text?.trim();
      const prompt = taskText(autoResume && job.sessionId ? followup : text);
      const { state, result, updatedAt, approvals } = job;
      const previous = job.previous.concat([{
        prompt: job.prompt, autoResume: Boolean(job.autoResume), state, result, updatedAt, approvals,
      }]).slice(-5);
      return enqueue({ ...job, prompt, autoResume, previous });
    },
    cancel(id) {
      writable();
      const job = jobs.get(id);
      if (job && pending(job)) {
        active.get(id)?.controller.abort();
        update(id, { state: "cancelled", status: job.state === "running" ? "已取消，已执行的操作不会撤销" : "已取消排队" });
      }
      return get(id);
    },
    close() {
      closed = true;
      for (const { controller } of active.values()) controller.abort();
      interruptPending("已退出，请核实后继续");
      return Promise.all([...active.values()].map(x => x.done));
    },
  };
}
