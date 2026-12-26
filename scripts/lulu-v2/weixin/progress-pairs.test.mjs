// The real channel on a temporary paired profile. No tool or network runs.
import assert from "node:assert/strict";
import test from "node:test";
import { parseBatchAnswer } from "../../../apps/agentherd/packages/core/src/inbox.ts";
import { openState } from "./bridge.mjs";
import { pairedFixture } from "./fixtures/paired.mjs";
import { WeixinChannel } from "./native-channel.mjs";

async function setup(t, noIds = false) {
  const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer }, noIds);
  await f.init();
  const event = (scope, id, phase, status) =>
    f.channel.progress({ scope, id: "private-id-" + id, phase, name: "read", status });
  const start = (scope, i) => event(scope, i, "start");
  const end = (scope, i, status = "completed") => event(scope, i, "end", status);
  const settle = (scope) => event(scope, "", "settle");
  const pair = (scope, i, status) => { start(scope, i); end(scope, i, status); };
  const check = async (count) => {
    await f.channel.queue;
    const active = new Map(), results = new Map();
    for (const { item, msg } of f.sent) {
      const begin = item.tool_call_start_item;
      const result = item.tool_call_result_item;
      if (begin) {
        assert.ok(!active.has(begin.tool_call_id) && !results.has(begin.tool_call_id));
        active.set(begin.tool_call_id, msg.run_id);
      }
      if (result) {
        assert.equal(active.get(result.tool_call_id), msg.run_id);
        active.delete(result.tool_call_id);
        results.set(result.tool_call_id, result.status);
      }
    }
    assert.equal(active.size, 0);
    assert.equal(results.size, count);
    assert.equal(f.received.length, 0);
    return [...results.values()];
  };
  const notices = () => f.sent.filter((m) => m.text?.includes("部分工具提示"));
  return { ...f, start, end, pair, settle, check, notices };
}

for (const size of [511, 512, 513, 600]) {
  for (const interleaved of [false, true]) {
    test(size + (interleaved ? " sequential" : " concurrent") + " pairs reject a delayed first call", async (t) => {
      const f = await setup(t);
      for (let i = 0; i < size; i++) {
        f.start("a", i);
        if (interleaved) f.end("a", i, i ? "completed" : "blocked");
      }
      if (!interleaved)
        for (let i = 0; i < size; i++) f.end("a", i, i ? "completed" : "blocked");
      await f.channel.queue;
      const original = f.sent.length;
      f.pair("a", 0, "completed");
      f.settle("a");
      await f.channel.queue;
      t.diagnostic(JSON.stringify({ size, original, replayed: f.sent.length - original }));
      assert.equal(original, size * 2);
      const outcomes = await f.check(size);
      assert.equal(outcomes[0], "blocked");
      assert.equal(f.sent.length, size * 2);
      assert.equal(f.notices().length, 0);
    });
  }
}

test("a busy task cannot evict another turn's decision, with or without message IDs", async (t) => {
  for (const noIds of [true, false]) {
    const f = await setup(t, noIds);
    f.pair("a", 0, "blocked");
    for (let i = 0; i < 600; i++) f.pair("b", i);
    f.pair("a", 0);
    f.start("b", 777);
    f.settle("b");
    f.pair("a", 0);
    f.settle("a");
    f.pair("a", 0, "failed");
    f.settle("a");
    const outcomes = await f.check(603);
    assert.deepEqual([outcomes[0], ...outcomes.slice(-2)], ["blocked", "unknown", "failed"]);
    assert.equal(f.sent.length, 1206);
  }
});

test("a full turn keeps all admitted terminals and warns once without exposing identifiers", async (t) => {
  const f = await setup(t);
  for (let i = 0; i < 1300; i++) f.start("private-task", i);
  for (let i = 0; i < 1300; i += 2) f.end("private-task", i, "failed");
  f.pair("private-task", 0);
  f.pair("other", 0, "blocked");
  f.settle("private-task");
  f.settle("other");
  const outcomes = await f.check(1025);
  assert.equal(outcomes.filter((s) => s === "unknown").length, 512);
  assert.equal(outcomes.filter((s) => s === "failed").length, 512);
  assert.equal(outcomes.filter((s) => s === "blocked").length, 1);
  assert.equal(f.notices().length, 1);
  assert.doesNotMatch(JSON.stringify(f.sent), /private-task|private-id/);
  f.pair("private-task", 0);
  f.settle("private-task");
  await f.check(1026);
});

test("a blocked writer cannot accumulate unlimited progress across settled turns", async (t) => {
  const f = await setup(t);
  const send = f.channel.api.sendMessage;
  const blocked = Promise.withResolvers();
  t.after(blocked.resolve);
  f.channel.api.sendMessage = async (params) => { await blocked.promise; return send(params); };
  for (let task = 0; task < 6; task++) {
    for (let i = 0; i < 600; i++) f.pair("busy", i);
    f.settle("busy");
  }
  await f.channel.send({ kind: "ask", text: "选哪项", options: [] });
  blocked.resolve();
  await f.check(2048);
  assert.equal(f.notices().length, 1);
  assert.equal(f.sent[0].text, "选哪项");
  f.pair("busy", 0);
  f.settle("busy");
  await f.check(2049);
});

test("the scope limit keeps existing calls intact and releases slots on settle", async (t) => {
  const f = await setup(t);
  for (let i = 0; i < 36; i++) f.start("task-" + i, 0);
  for (let i = 0; i < 36; i++) f.settle("task-" + i);
  assert.ok((await f.check(32)).every((outcome) => outcome === "unknown"));
  assert.equal(f.notices().length, 1);
  f.pair("next", 0);
  f.settle("next");
  await f.check(33);
});

test("malformed optional hints cannot abort a task or leak into the next valid pair", async (t) => {
  const f = await setup(t);
  for (const invalid of [{}, { scope: "a" }, { scope: 2, id: "bad" }, { scope: "a", id: {} }])
    f.channel.progress({ ...invalid, phase: "start", name: "read" });
  f.pair("a", 0);
  f.settle("a");
  await f.check(1);
  assert.equal(f.sent.length, 2);
});
