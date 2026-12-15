import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { runCodex } from "../codex.mjs";
import { createJobs } from "../jobs.mjs";

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lulu-test-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const dir of ["a", "b", "c"]) fs.mkdirSync(path.join(home, dir));
  fs.symlinkSync(path.join(home, "a"), path.join(home, "alias"));
  const runs = [];
  const run = (cwd, task, opts) => new Promise((resolve, reject) => {
    runs.push({cwd, task, opts, resolve});
    opts.signal.addEventListener("abort", () => reject(Error("aborted")));
    opts.onSession(opts.sessionId || "session-" + task);
  });
  const start = (q, dir) => q.start({cwd:path.join(home, dir), task:dir});
  return {home, runs, run, start};
}

test("two slots, project aliases stay serial, cancellation releases slot", async t => {
  const {home, runs, run, start} = fixture(t);
  const q = createJobs({home, run});
  const a = start(q,"a");
  const alias = start(q,"alias");
  const b = start(q,"b");
  const c = start(q,"c");
  await tick();
  assert.deepEqual(runs.map(r=>r.task), ["a","b"]);
  q.cancel(c.id);
  q.cancel(a.id);
  await tick();
  assert.equal(q.get(alias.id).state,"running");
  assert.equal(q.get(c.id).state,"cancelled");
  runs[1].resolve("ok");
  runs[2].resolve("ok");
  await tick();
  assert.equal(q.get(b.id).result,"ok");
  assert.equal(runs.length,3);
  q.close();
});

test("restart never replays, explicit followup uses the saved session", async t => {
  const {home, runs, run, start} = fixture(t);
  let q = createJobs({home, run, approve: async (job, detail) => job.task==="a" && detail==="once"});
  const a = start(q,"a");
  await tick();
  assert.equal(await runs[0].opts.approve("once"),true);
  q.close();
  q = createJobs({home, run});
  await tick();
  assert.equal(runs.length,1);
  assert.equal(q.get(a.id).state,"interrupted");
  q.resume(a.id,"check only");
  await tick();
  assert.equal(runs[1].opts.sessionId,"session-a");
  assert.equal(await runs[1].opts.approve("once"),false);
  runs[1].resolve("done");
  await tick();
  assert.equal(q.get(a.id).previous[0].approvals[0].allowed,true);
  q.close();
});

test("nested workspaces serialize without blocking siblings or names sharing a prefix", async t => {
  const { home, runs, run, start } = fixture(t);
  fs.mkdirSync(path.join(home, "a", "sub"));
  fs.mkdirSync(path.join(home, "ab"));
  const q = createJobs({ home, run });
  const parent = start(q, "a");
  const child = start(q, "a/sub");
  const separate = start(q, "ab");
  await tick();
  assert.deepEqual(runs.map(x => x.task), ["a", "ab"]);
  runs[0].resolve("ok");
  await tick();
  assert.equal(q.get(child.id).state, "running");
  assert.equal(q.get(separate.id).state, "running");
  const next = q.resume(parent.id, "a");
  assert.notEqual(next.turnId, parent.turnId);
  runs[1].resolve("ok");
  await tick();
  assert.equal(q.get(parent.id).state, "queued");
  await q.close();
});

test("corrupt task history never gets overwritten or replayed", async t => {
  const { home, runs, run, start } = fixture(t);
  const file = path.join(home, "codex-jobs.json");
  for (const data of ["[{", "{}", '[{"id":"oops"}]']) {
    fs.writeFileSync(file, data);
    const q = createJobs({ home, run });
    assert.match(q.unavailable, /无法读取/);
    assert.deepEqual(q.list(), []);
    assert.throws(() => start(q, "a"), /无法读取/);
    await q.close();
    assert.equal(fs.readFileSync(file, "utf8"), data);
  }
  assert.equal(runs.length, 0);
});

test("failed checkpoint stops the queue instead of auto-retrying or losing an active task", async t => {
  const { home, runs, run, start } = fixture(t);
  const q = createJobs({ home, run });
  const a = start(q, "a");
  const b = start(q, "b");
  const c = start(q, "c");
  await tick();
  const tmp = path.join(home, "codex-jobs.json.tmp");
  fs.mkdirSync(tmp);
  runs[0].resolve("done");
  await tick();
  assert.match(q.unavailable, /无法保存/);
  assert.ok(runs[1].opts.signal.aborted);
  assert.deepEqual([a,b,c].map(job => q.get(job.id).state), ["failed", "failed", "failed"]);
  assert.throws(() => q.resume(c.id, "resume"), /无法保存/);
  assert.equal(runs.length, 2);
  await q.close();
  fs.rmdirSync(tmp);
  const reopened = createJobs({ home, run });
  assert.equal(reopened.unavailable, "");
  assert.ok(reopened.list().every(row => row.state === "interrupted"));
  assert.equal(runs.length, 2);
  await reopened.close();
});

test("exit waits for cleanup, ignores stale approval and leaves an interrupted record", async t => {
  const { home, start } = fixture(t);
  const decision = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  let opts;
  const q = createJobs({
    home,
    run: (_, __, options) => { opts = options; return cleanup.promise; },
    approve: () => decision.promise,
  });
  const a = start(q, "a");
  await tick();
  const approval = opts.approve("change");
  let drained = false;
  const stopping = q.close().then(() => { drained = true; });
  decision.resolve(true);
  assert.equal(await approval, false);
  assert.equal(drained, false);
  cleanup.resolve("stale result");
  await stopping;
  assert.equal(q.get(a.id).state, "interrupted");
  assert.equal(q.get(a.id).result, "");
});

test("a timed-out turn cannot overwrite a later user-confirmed continuation", async t => {
  const { home, runs, run, start } = fixture(t);
  const failed = Promise.withResolvers();
  const q = createJobs({ home, run, timeoutMs: 120, onChange: row => {
    if (row.state === "failed") failed.resolve(row);
  } });
  const a = start(q, "a");
  const row = await failed.promise;
  assert.match(row.status, /超时/);
  assert.equal(runs.length, 1);
  q.resume(a.id, "check state");
  await tick();
  runs[0].opts.status("late");
  assert.equal(await runs[0].opts.approve("late"), false);
  assert.notEqual(q.get(a.id).status, "late");
  runs[1].resolve("verified");
  await tick();
  assert.equal(q.get(a.id).result, "verified");
  await q.close();
});

test("a changed project is refused before the prompt is sent", async t => {
  const { home, runs, run, start } = fixture(t);
  const q = createJobs({ home, run });
  const a = start(q, "a");
  fs.renameSync(path.join(home, "a"), path.join(home, "old"));
  fs.mkdirSync(path.join(home, "a"));
  await tick();
  assert.match(q.get(a.id).status, /项目目录已变化/);
  assert.throws(() => q.resume(a.id, "retry"), /项目目录已变化/);
  assert.equal(runs.length, 0);
  await q.close();
});

// Drive the real ACP transport over in-memory stdio. No API or project access.
function peer({ failLoad = false, hang = false } = {}) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
  });
  const sent = [];
  const prompted = Promise.withResolvers();
  const emit = message => child.stdout.write(JSON.stringify({jsonrpc:"2.0", ...message}) + "\n");
  const update = (sessionId, text) => emit({
    method: "session/update", params: {
      sessionId, update: {sessionUpdate:"agent_message_chunk", content:{type:"text", text}},
    },
  });
  let lines = "";
  child.stdin.setEncoding("utf8").on("data", chunk => {
    lines += chunk;
    const messages = lines.split("\n");
    lines = messages.pop();
    for (const message of messages) {
      const {id, method, params} = JSON.parse(message);
      const reply = result => emit({id, result});
      sent.push(method);
      if (method === "initialize")
        reply({protocolVersion:params.protocolVersion, agentCapabilities:{loadSession:true}});
      if (method === "session/load") {
        if (failLoad) emit({id,error:{code:-32603, message:"private upstream error"}});
        else {
          update(params.sessionId,"old result");
          reply({modes:{currentModeId:"read-only", availableModes:[{id:"read-only",name:"Read only"}]}});
        }
      }
      if (method === "session/set_config_option") reply({configOptions:[]});
      if (method === "session/prompt") {
        prompted.resolve();
        update("different","unrelated");
        update(params.sessionId,"new result");
        if (!hang) reply({stopReason:"end_turn"});
      }
    }
  });
  child.stdin.on("end", () => {
    child.stdout.end();
    child.emit("exit", 0);
  });
  return {
    sent,
    prompted: prompted.promise,
    run: signal => runCodex(process.cwd(),"test",{
      signal, sessionId:"saved", launch: () => child,
      status:() => {}, approve:async () => false,
    }),
  };
}

test("ACP load ignores historical messages and updates meant for a different session", async () => {
  const acp = peer();
  const answer = await acp.run(AbortSignal.timeout(2000));
  assert.equal(answer, "new result");
  assert.deepEqual(acp.sent, ["initialize","session/load","session/set_config_option","session/prompt"]);
});

test("ACP load error never starts a replacement session or discloses server errors", async () => {
  const acp = peer({failLoad:true});
  await assert.rejects(acp.run(AbortSignal.timeout(2000)), /原 Codex 会话无法加载/);
  assert.deepEqual(acp.sent, ["initialize","session/load"]);
});

test("ACP cancellation does not return partial text as a completed result", async () => {
  const acp = peer({hang:true});
  const controller = new AbortController();
  const result = acp.run(controller.signal);
  await acp.prompted;
  controller.abort();
  await assert.rejects(result, {name:"AbortError"});
  assert.equal(acp.sent.at(-1), "session/cancel");
});

test("expiry wins even if a response arrives before the event loop services its timer", async t => {
  const { home, start } = fixture(t);
  const q = createJobs({
    home,
    timeoutMs: 15,
    run: async () => {
      // Simulate a synchronous operation blocking the timer callback.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      return "late answer";
    },
  });
  const a = start(q, "a");
  await tick();
  assert.equal(q.get(a.id).state, "failed");
  assert.match(q.get(a.id).status, /超时/);
  assert.equal(q.get(a.id).result, "");
  await q.close();
});

test("close waits for a real detached stdio process to exit during ACP startup", {
  skip: process.platform === "win32",
  timeout: 5000,
}, async t => {
  const { home, start } = fixture(t);
  const launched = Promise.withResolvers();
  const q = createJobs({
    home,
    run: (cwd, prompt, opts) => runCodex(cwd, prompt, {
      ...opts,
      launch(exec, args, options) {
        const child = spawn(exec, ["-e", "setTimeout(()=>{},3000)"], options);
        child.once("spawn", () => launched.resolve(child));
        return child;
      },
    }),
  });
  const a = start(q, "a");
  const child = await launched.promise;
  await q.close();
  assert.ok(["SIGTERM", "SIGKILL"].includes(child.signalCode));
  assert.equal(q.get(a.id).state, "interrupted");
});

test("empty continuation labels do not leak the generated instruction into task titles", async t => {
  const { home, run, runs, start } = fixture(t);
  const q = createJobs({ home, run });
  const a = start(q, "a");
  await tick();
  q.cancel(a.id);
  await tick();
  const resumed = q.resume(a.id, "  ");
  assert.equal(resumed.autoResume, true);
  assert.equal(resumed.previous[0].autoResume, false);
  await tick();
  assert.equal(runs[1].opts.sessionId, "session-a");
  runs[1].resolve("checked");
  await tick();
  const next = q.resume(a.id, "more");
  assert.equal(next.previous[1].autoResume, true);
  assert.equal(next.autoResume, false);
  assert.equal(next.prompt, "more");
  await q.close();
});
