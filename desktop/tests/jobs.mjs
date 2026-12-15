import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as tick } from "node:timers/promises";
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
