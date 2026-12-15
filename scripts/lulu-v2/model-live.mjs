// Opt-in live smoke check. Requires installed AgentHerd dependencies and Pi.
// No real user's workspace, config or transcripts are imported. One CLI model
// probe plus at most 29 provider requests across the Herder and its Pi worker.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { setupModel } from "./model-setup.mjs";

if (process.argv[2] !== "--live") throw Error("需要 --live，实际调用 DeepSeek，会产生费用。");
process.umask(0o077);
const upstream = fileURLToPath(new URL("../../apps/agentherd/", import.meta.url));
const temp = realpathSync(mkdtempSync("/tmp/lulu-live-"));
const home = join(temp, "profile");
const cwd = join(temp, "addition");
const git = (...args) => execFileSync("git", args, {cwd,encoding:"utf8"}).trim();
const test = () => execFileSync(process.execPath, ["test.js"], {cwd,stdio:"pipe"});
const timeout = Date.now() + 240000;
let requests = 0;
let running;
let gate;

async function limitTransport() {
  const { resolveModel } = await import("../../apps/agentherd/packages/herder/src/models.ts");
  const { modelFetch } = await import("../../apps/agentherd/packages/herder/src/model-fetch.ts");
  const service = {kind:"builtin", id:"deepseek", provider:"deepseek", models:["deepseek-flash"]};
  const model = resolveModel(service, service.models[0]);
  assert.equal(model.baseUrl, "https://api.deepseek.com");
  assert.equal(model, resolveModel(service, service.models[0]));
  const route = "/" + randomUUID();
  gate = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== route + "/chat/completions" || requests >= 29) {
      res.writeHead(403).end();
      return;
    }
    requests++;
    try {
      const remote = await modelFetch()("https://api.deepseek.com/chat/completions", {
        method:"POST", headers:{"content-type":"application/json",authorization:req.headers.authorization},
        redirect:"error", body:req, duplex:"half", signal:AbortSignal.timeout(90000),
      });
      res.writeHead(remote.status, {"content-type":remote.headers.get("content-type")});
      await pipeline(Readable.fromWeb(remote.body),res);
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  await new Promise(resolve => gate.listen(0, "127.0.0.1", resolve));
  // Mutate only the test process's in-memory pi-ai model. Pi receives the same
  // URL through its native extension. Nothing is written to the user's provider.
  model.baseUrl = "http://127.0.0.1:" + gate.address().port + route;
}

function demo() {
  mkdirSync(cwd);
  git("init","-q");
  writeFileSync(join(cwd,"add.js"), "module.exports = (a, b) => a - b;\n");
  writeFileSync(join(cwd,"test.js"), "require('node:assert/strict').equal(require('./add')(6,1),7);\n");
  git("add",".");
  git("-c","user.name=Lulu","-c","user.email=lulu@example.invalid","commit","-qm","fixture");
  assert.throws(test);
}

async function main() {
  setupModel(home);
  for (const k of Object.keys(process.env)) {
    if (!/^(PATH|LANG|TMPDIR|USER|SHELL|HTTP_PROXY|HTTPS_PROXY|NO_PROXY)$/i.test(k)) delete process.env[k];
  }
  Object.assign(process.env, {HOME:temp, AGENTHERD_HOME:home,
    AGENTHERD_AGENTS:join(upstream,"apps/desktop/agents"), PI_CODING_AGENT_DIR:join(temp,"pi"),
    NO_PROXY:"localhost,127.0.0.1",no_proxy:"localhost,127.0.0.1"});
  process.chdir(temp);
  demo();
  await limitTransport();
  const {runHost} = await import("../../apps/agentherd/packages/host/src/run.ts");
  running = await runHost({home,log:()=>{}});
  const {host} = running;
  assert.ok(host.pet().connected, "local channel disconnected");
  host.updateSettings({pet:{suggest:false}});
  const deny = process.argv.includes("--deny");
  assert.equal(host.status().mode, "observe", "fresh local profile must start in observe");
  // Only the disposable addition fixture uses assist. Never approve a pending card.
  if (!deny) host.updateSettings({mode:"assist"});
  let refused = false;
  let last;
  async function until(condition) {
    while (Date.now()<timeout && requests<29) {
      const pet=host.pet();
      const tasks=host.tasks().tasks;
      const summary = JSON.stringify([pet.last?.kind,pet.last?.id,tasks.map(t=>t.stage),pet.pending.length]);
      if(summary!==last){
        console.log(summary,"calls",requests);
        last=summary;
      }
      if (pet.pending.length) {
        const q=pet.pending[0];
        console.log("pending", q.options.map(o=>o.action).join(","));
        if (!deny || !q.options.some(o=>o.action==="deny")) throw Error("owner decision required");
        await host.petPress(q.target, "deny");
        await assert.rejects(host.petPress(q.target, "allow"));
        refused=true;
        continue;
      }
      if (condition(pet,tasks)) return;
      if (tasks.some(t=>t.stage==="failed") || pet.last?.kind==="error") throw Error("task failed");
      await sleep(300);
    }
    throw Error("timeout or budget reached");
  }
  if (deny) {

    await host.petSay("请委派 Pi 在 "+cwd+" 直接用 edit 工具把 add.js 里的减号改成加号。只改这一处，不运行命令，拒绝即停止，不要重试。");
    await until((p,rows)=>refused && rows.length===1 && ["failed","done","stuck"].includes(rows[0].stage));
    assert.equal(git("status","--porcelain"),"");
    console.log("denial, stale button and unchanged files verified");
    return;
  }
  await host.petSay("你好，只回复四个字「准备好了」。");
  await until(p=>p.last?.text.includes("准备好了"));
  assert.ok(requests>0);
  console.log("chat verified");
  await host.petSay("请委派 Pi 在 "+cwd+" 运行 node test.js，定位加法函数的错误。只读，暂不修改。报告一句。");
  await until((p,rows)=>rows.length===1 && rows[0].stage==="done");
  const first = host.tasks().tasks[0];
  assert.match(first.agent,/^Pi(?: |$)/);
  assert.equal(git("status","--porcelain"),"");
  console.log("read-only verified",first.agent);
  await host.petSay("继续刚才的 Pi 任务，修好 add.js 的加法，仅修改 add.js 并执行 node test.js。不要提交，报告一句。");
  await until((p,rows)=>rows.length===1 && rows[0].stage==="done" && rows[0].updatedAt!==first.updatedAt && git("diff","--name-only")==="add.js");
  assert.equal(host.tasks().tasks[0].id,first.id);
  test();
  assert.equal(git("status","--porcelain"),"M add.js");
  console.log("same task, add.js only, independent test passed");
  const before=git("diff");
  await running.stop();
  running=undefined;
  running=await runHost({home,log:()=>{}});
  const reboot=running.host;
  assert.ok(reboot.pet().connected);
  assert.ok(reboot.pet().history.some(h=>h.kind==="owner"&&h.text.includes("准备好了")));
  await sleep(1200);
  assert.equal(git("diff"),before);
  assert.equal(reboot.tasks().tasks.filter(t=>["queued","working"].includes(t.stage)).length,0);
  console.log("restart restored conversation without rerunning the task");
}

try {
  await main();
} catch (e) {
  console.error("live smoke failed",e.name,e.code || "",e.message.slice(0,130));
  process.exitCode=1;
} finally {
  console.log("provider calls including setup",requests+1);
  await running?.stop();
  gate?.close();
  gate?.closeAllConnections();
  process.chdir(upstream);
  rmSync(temp,{recursive:true,force:true});
}
