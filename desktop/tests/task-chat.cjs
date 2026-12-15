const test = require("node:test");
const assert = require("node:assert/strict");
const {taskChat} = require("../task-chat.cjs");

function setup() {
  const job = {id:"1234abcd-1", conversation:1, task:"运行测试", cwd:"private-path", prompt:"private-followup",
    updatedAt:1, sessionId:"private-session", state:"done", turnId:"t", status:"private-command", result:"private-result"};
  const calls = [];
  const jobs = {
    list: () => [structuredClone(job), {...job,id:"55554444-2",conversation:2,task:"private-other"}],
    get: () => structuredClone(job),
    resume: (...args) => calls.push(["resume", ...args]),
    cancel: id => calls.push(["cancel",id]),
  };
  const ctrl = new AbortController();
  const invoke = (action, ask=async()=>true, options={}) => taskChat(jobs,
    {conversation:1, action, id:"1234abcd", ...options}, ask, ctrl.signal);
  return {job,calls,invoke,ctrl};
}

test("list exposes only current conversation metadata; excerpts require approval", async () => {
  const {job,invoke} = setup();
  assert.doesNotMatch(await invoke("list"), /private/);
  assert.doesNotMatch(await invoke("result", async()=>false), /private/);
  assert.doesNotMatch(await invoke("result", async()=>true, {id:"55554444"}), /private/);
  job.result = "do-not-show" + "🍊".repeat(4000);
  const output = JSON.parse(await invoke("result",async (_,body) => {
    assert.doesNotMatch(body, /do-not-show/);
    return true;
  }));
  assert.equal(output.excerpt,"🍊".repeat(4000));
  assert.ok(output.truncated);
});

test("late decisions cannot affect a newer turn", async () => {
  const {job,calls,invoke,ctrl} = setup();
  const change = async () => {job.updatedAt++; job.turnId += "a"; return true};
  assert.doesNotMatch(await invoke("result", change), /private-result/);
  await invoke("followup",change,{text:"继续"});
  job.state = "running";
  await invoke("cancel",change);
  assert.deepEqual(calls,[]);
  assert.equal(JSON.parse(await invoke("list")).recent[0].canResume,false);
  await invoke("cancel",async()=>{job.updatedAt++;return true});
  assert.deepEqual(calls,[["cancel",job.id]]);
  job.state = "done";
  await invoke("followup",async()=>{ctrl.abort();return true},{text:"继续"});
  assert.equal(calls.length,1);
});

test("followup is sent only to the existing session", async () => {
  const {job,calls,invoke} = setup();
  await invoke("followup",async()=>true,{text:"检查边界"});
  assert.deepEqual(calls,[["resume",job.id,"检查边界"]]);
  job.sessionId = null;
  await invoke("followup",async()=>true,{text:"勿重开"});
  assert.equal(calls.length,1);
});
