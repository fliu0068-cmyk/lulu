// One real adapter, one simulated writer. Each successful write advances an
// injected clock. No sleep, network, real account or tool execution.
import assert from "node:assert/strict";
import test from "node:test";
import { parseBatchAnswer } from "../../../apps/agentherd/packages/core/src/inbox.ts";
import { decryptAesEcb } from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/cdn/aes-ecb.js";
import { captureUploads, pairedFixture } from "./fixtures/paired.mjs";
import { WeixinChannel } from "./native-channel.mjs";
import { openState } from "./bridge.mjs";

const card = (itemId, title = "审批 " + itemId) => ({
  kind: "item", risk: "high", itemId, title, body: "一次本地测试",
  options: [{ action: itemId.startsWith("grant:") ? "grant-step" : "allow", label: "同意" },
    { action: "deny", label: "拒绝" }],
});
const voice = (f, text) => {
  const m = f.packet("");
  m.item_list = [{ type: 3, voice_item: { text } }];
  return f.channel.receive(m);
};
async function paused(t, pauseAt = 1) {
  const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer });
  await f.init();
  const first = Promise.withResolvers(), resume = Promise.withResolvers();
  const original = f.channel.api.sendMessage;
  const calls = [];
  let active = 0, peak = 0, time = 0;
  f.channel.api.sendMessage = async (params) => {
    const item = params.body.msg.item_list[0];
    calls.push({ item, time, text: item.text_item?.text });
    peak = Math.max(peak, ++active);
    try {
      if (calls.length === pauseAt) { first.resolve(); await resume.promise; }
      f.later(100);
      time += 100;
      return await original(params);
    } finally { active--; }
  };
  t.after(() => resume.resolve());
  const drain = async () => {
    resume.resolve();
    // On the FIFO baseline each injection replaces the queue promise.
    // Follow those continuations too, so both versions see the full load.
    for (;;) {
      const idle = f.channel.queue;
      await idle;
      if (idle === f.channel.queue) break;
    }
    assert.equal(peak, 1);
    assert.equal(active, 0);
  };
  const burst = (count) => {
    for (let i = 0; i < count; i++) {
      const common = { scope: "fixture", id: "call-" + i, name: "read" };
      f.channel.progress({ ...common, phase: "start" });
      f.channel.progress({ ...common, phase: "end", status: "completed" });
    }
  };
  return { ...f, calls, started: first.promise, resume: resume.resolve, drain, burst };
}

for (const n of [0, 10, 100, 600]) {
  test("the next write is the new approval without losing any of " + n + " pairs", async (t) => {
    const f = await paused(t);
    const memory = process.memoryUsage().heapUsed;
    f.burst(n);
    if (n) await f.started;
    await f.channel.send(card("new"));
    const delta = process.memoryUsage().heapUsed - memory;
    await f.drain();
    const index = f.calls.findIndex((x) => x.text?.includes("审批 new"));
    const progress = f.calls.filter((x) => !x.text);
    t.diagnostic(JSON.stringify({ input: n, firstApproval: index + 1, waitMs: f.calls[index]?.time,
      writes: f.calls.length, endMs: f.calls.at(-1).time + 100, heapDelta: delta }));
    assert.equal(index, n ? 1 : 0);
    assert.equal(progress.length, 2 * n);
    const ids = new Set();
    for (let i = 0; i < progress.length; i += 2) {
      const id = progress[i].item.tool_call_start_item.tool_call_id;
      assert.equal(progress[i + 1].item.tool_call_result_item.tool_call_id, id);
      assert.equal(ids.has(id), false);
      ids.add(id);
    }
    f.later(20);
    await voice(f, "可以");
    assert.deepEqual(f.received.map((m) => [m.target, m.action]), [["new", "allow"]]);
  });
}
test("a split report stays together even when an approval arrives during its first write", async (t) => {
  const f = await paused(t);
  await f.channel.send({ kind: "report", taskId: "a", title: "进度报告", result: "done", body: "字".repeat(7200) });
  await f.started;
  f.burst(40);
  await f.channel.send(card("pending"));
  await f.drain();
  assert.equal(f.calls.filter((c) => c.text?.includes("字")).length, 3);
  assert.equal(f.calls.findIndex((c) => c.text?.includes("审批 pending")), 3);
  assert.equal(f.calls.slice(0, 3).filter((c) => c.text?.includes("字")).length, 3);
});
test("an overtaken old reply invalidates bare speech when actually displayed after a new card", async (t) => {
  const f = await paused(t);
  f.burst(10);
  await f.started;
  await f.channel.send({ kind: "text", text: "另一个问题的答复" });
  await f.channel.send(card("next"));
  await f.drain();
  assert.match(f.calls[1].text, /审批 next/);
  assert.match(f.calls[2].text, /另一个问题/);
  f.later(100);
  await voice(f, "可以");
  assert.equal(f.received.length, 0);
  const shown = f.sent.find((m) => m.text?.includes("审批 next"));
  await f.say("同意", shown.id);
  await f.say("同意", shown.id);
  assert.deepEqual(f.received.map((m) => m.target), ["next"]);
});
test("a burst of approvals gives an attachment, a report and progress bounded service", async (t) => {
  const f = await paused(t);
  f.burst(100);
  await f.started;
  const attachment = f.channel.enqueue({ type: 4, file_item: { file_name: "fixture.html" } });
  await f.channel.send({ kind: "report", taskId: "a", title: "完成报告", result: "done", body: "演练完成" });
  for (let i = 0; i < 60; i++) await f.channel.send(card("card-" + i));
  await f.drain();
  const file = f.calls.findIndex((m) => m.item.type === 4);
  const report = f.calls.findIndex((m) => m.text?.includes("完成报告"));
  const nextProgress = f.calls.findIndex((m, i) => i > 0 && m.item.tool_call_result_item);
  assert.equal(await attachment, f.sent[file].id);
  assert.ok(file > 1 && file < 12);
  assert.ok(report > file && report < 24);
  assert.ok(nextProgress > 1 && nextProgress < 36);
  assert.equal(f.calls.length, 262);
});
test("the worker sees cancellation before the old progress write finishes", async (t) => {
  const f = await paused(t);
  f.burst(30);
  await f.started;
  const ref = await f.channel.send(card("a"));
  await f.channel.update(ref, { ...card("a"), final: "撤销" });
  assert.equal(f.channel.pending.size, 0);
  assert.equal(f.calls.length, 1);
  await f.drain();
  assert.ok(!f.calls.some((m) => m.text?.includes("审批 a")));
});
for (const waitMs of [299999, 300000]) {
  test("recheck the grant lifetime at wire start after " + waitMs + " ms", async (t) => {
    const f = await paused(t);
    f.burst(20);
    await f.started;
    await f.channel.send(card("grant:folder"));
    f.later(waitMs - 100);
    await f.drain();
    assert.equal(f.calls.some((m) => m.text?.includes("审批 grant:folder")), waitMs < 300000);
  });
}

test("typed errors, choices, stopped work and questions pass a normal reply", async (t) => {
  const f = await paused(t);
  f.burst(3);
  await f.started;
  await f.channel.send({ kind: "text", text: "普通答复" });
  const urgent = [
    { kind: "text", tone: "alarm", text: "警告" },
    { kind: "text", tone: "error", text: "错误" },
    { kind: "ask", text: "请确认", options: [] },
    { kind: "text", target: "a", text: "请重试", options: [{ action: "retry", label: "重试" }] },
    ...["failed", "blocked", "stopped"].map((result) =>
      ({ kind: "report", title: result, body: "结束", taskId: "a", result })),
  ];
  for (const view of urgent) await f.channel.send(view);
  await f.drain();
  assert.deepEqual(f.calls.slice(1, 9).map((x) => x.text?.split("\n")[0]),
    [...urgent.map((v) => v.text ?? v.title), "普通答复"]);
  assert.equal(f.calls.length, 14);
});

test("only the revised operation can be answered after both cards waited for a write", async (t) => {
  const f = await paused(t);
  f.burst(10);
  await f.started;
  const ref = await f.channel.send(card("same", "旧范围"));
  await f.channel.update(ref, card("same", "新范围"));
  await f.drain();
  assert.ok(!f.sent.some((m) => m.text?.includes("旧范围")));
  const [shown] = f.sent.filter((m) => m.text?.includes("新范围"));
  assert.ok(shown);
  await voice(f, "同意");
  assert.equal(f.received.length, 0);
  await f.say("拒绝", shown.id);
  await f.say("同意", shown.id);
  assert.deepEqual(f.received.map((m) => [m.target, m.action]), [["same", "deny"]]);
});

test("a changed pairing retires every waiting lane and an in-flight receipt", async (t) => {
  const f = await paused(t);
  await f.channel.send(card("started"));
  await f.started;
  f.burst(3);
  await f.channel.send(card("waiting"));
  const file = f.channel.enqueue({ type: 4, file_item: { file_name: "one.html" } });
  f.invalid();
  await f.drain();
  assert.equal(await file, undefined);
  assert.equal(f.calls.length, 1);
  assert.equal(f.channel.messages.size, 0);
  assert.equal(f.channel.speech.focus, undefined);
});

test("one unknown write does not retry, stop progress or grant a spoken decision", async (t) => {
  const f = await paused(t);
  const send = f.channel.api.sendMessage;
  let attempts = 0;
  f.channel.api.sendMessage = async (params) => {
    if (params.body.msg.item_list[0].text_item?.text.includes("审批 timeout")) {
      attempts++;
      throw Error("transport");
    }
    return send(params);
  };
  f.burst(3);
  await f.started;
  await f.channel.send(card("timeout"));
  await f.channel.send({ kind: "text", text: "仍可发送" });
  await f.drain();
  assert.equal(f.sent.length, 7);
  assert.ok(f.sent.some((m) => m.text === "仍可发送"));
  await voice(f, "可以");
  assert.equal(attempts, 1);
  assert.equal(f.received.length, 0);
});

test("a decision can land before an older reply and cannot be consumed again afterwards", async (t) => {
  const f = await paused(t);
  const send = f.channel.api.sendMessage;
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(release.resolve);
  f.channel.api.sendMessage = async (params) => {
    if (params.body.msg.item_list[0].text_item?.text === "较早的答复") {
      waiting.resolve();
      await release.promise;
    }
    return send(params);
  };
  f.burst(4);
  await f.started;
  await f.channel.send({ kind: "text", text: "较早的答复" });
  await f.channel.send(card("first"));
  f.resume();
  await waiting.promise;
  const shown = f.sent.find((m) => m.text?.includes("审批 first"));
  assert.ok(shown);
  await f.say("同意", shown.id);
  assert.deepEqual(f.received.map((m) => m.target), ["first"]);
  const ref = await f.channel.send(card("second"));
  await f.channel.update(ref, { ...card("second"), final: "已撤销" });
  release.resolve();
  await f.drain();
  await voice(f, "同意");
  await f.say("同意", shown.id);
  assert.deepEqual(f.received.map((m) => m.target), ["first"]);
});

test("only a file's actual message write holds the sender, a pending upload does not", async (t) => {
  const f = await paused(t, 3);
  const uploads = captureUploads(f, decryptAesEcb);
  f.channel.pages = () => [{ taskId: "page", version: "one", name: "one.html",
    size: 3, title: "演练", read: () => Buffer.from("one") }];
  await f.say("取文件");
  const code = f.sent[0].text.match(/取件 [A-F0-9]{8}/)[0];
  const upload = f.channel.api.uploadFetch;
  const uploading = Promise.withResolvers(), done = Promise.withResolvers();
  t.after(done.resolve);
  f.channel.api.uploadFetch = async (...args) => {
    uploading.resolve();
    await done.promise;
    return upload(...args);
  };
  const pickup = f.say(code);
  await uploading.promise;
  await f.channel.send(card("upload"));
  await f.channel.queue;
  assert.match(f.sent[1].text, /审批 upload/);
  assert.equal(uploads.length, 0);
  done.resolve();
  await f.started;
  assert.equal(f.calls[2].item.type, 4);
  f.burst(3);
  await f.channel.send(card("file"));
  assert.equal(f.calls.length, 3);
  await f.say("拒绝", f.sent[1].id);
  assert.deepEqual(f.received.map((m) => [m.target, m.action]), [["upload", "deny"]]);
  await f.drain();
  await pickup;
  assert.deepEqual(uploads, [Buffer.from("one")]);
  assert.match(f.calls[3].text, /审批 file/);
  assert.equal(f.sent.filter((m) => m.item.type === 4).length, 1);
});

test("each caller receives its own receipt before a separate backlog finishes", async (t) => {
  const f = await paused(t, 2);
  const first = f.channel.note("本次回复");
  f.burst(5);
  await f.started;
  assert.equal(await first, f.sent[0].id);
  assert.equal(f.sent.length, 1);
  await f.drain();
  assert.equal(f.sent.length, 11);
});

for (const quote of [false, true]) {
  test("a delayed reply after a window question requires a full quote to choose a window: " + quote, async (t) => {
    const f = await paused(t);
    f.channel.windowCapture = { async list() {
      return { windows: [{ id: "a", label: "左侧" }, { id: "b", label: "右侧" }] };
    } };
    f.burst(3);
    await f.started;
    await f.channel.send({ kind: "text", text: "旧问题的回复" });
    const message = {};
    f.channel.windows.attach(message, "请截图演示应用给我", f.channel.now());
    const question = f.channel.windows.proposals.get(message).propose("演示应用");
    await new Promise((resolve) => setImmediate(resolve));
    await f.drain();
    await question;
    assert.match(f.sent[1].text, /多个窗口/);
    assert.equal(f.sent[2].text, "旧问题的回复");
    await f.say("第二个", quote ? f.sent[1].id : undefined);
    assert.equal(f.channel.pending.size, quote ? 1 : 0);
    if (quote) assert.match(f.sent.at(-1).text, /右侧/);
    else assert.match(f.sent.at(-1).text, /失效/);
  });
}

test("replenished decisions leave room for both replies and progress until the last receipt", async (t) => {
  const f = await paused(t);
  const heap = process.memoryUsage().heapUsed;
  const waiting = new Map(), waits = { decision: [], reply: [], progress: [] };
  let peak = 0, queued = 0, maxHeap = heap;
  const add = (id, kind) => {
    waiting.set(id, { kind, at: f.channel.now() });
    peak = Math.max(peak, waiting.size);
    queued++;
  };
  const key = (m) => m.tool_call_start_item ? "start" + m.tool_call_start_item.tool_call_id :
    m.tool_call_result_item ? "end" + m.tool_call_result_item.tool_call_id :
    m.file_item?.file_name ?? m.text_item.text;
  f.channel.traceProgress = (e) => {
    if (e.state === "queued") add(e.phase + e.pair, "progress");
  };
  const send = f.channel.api.sendMessage;
  const decisions = [], files = [];
  const inject = (i) => {
    const text = "decision-" + i;
    add(text, "decision");
    decisions.push(f.channel.note(text));
    if (i % 8 === 0) {
      const name = "file-" + i + ".html";
      add(name, "reply");
      files.push(f.channel.enqueue({ type: 4, file_item: { file_name: name } }));
    }
  };
  f.channel.api.sendMessage = async (params) => {
    maxHeap = Math.max(maxHeap, process.memoryUsage().heapUsed);
    const id = key(params.body.msg.item_list[0]);
    const row = waiting.get(id);
    waiting.delete(id);
    waits[row.kind].push(f.channel.now() - row.at);
    if (decisions.length < 180) inject(decisions.length);
    return send(params);
  };
  f.burst(24);
  await f.started;
  await f.drain();
  const maxWaitMs = Object.fromEntries(Object.entries(waits).map(([k, v]) => [k, Math.max(...v)]));
  const progress = f.calls.flatMap((m, i) => m.item.tool_call_result_item || m.item.tool_call_start_item ? [i] : []);
  const maxGap = Math.max(...progress.slice(1).map((n, i) => n - progress[i]));
  t.diagnostic(JSON.stringify({ queued, peak, maxWaitMs, maxGap, sampledHeapIncrease: maxHeap - heap,
    endMs: f.calls.at(-1).time + 100 }));
  assert.equal(waiting.size, 0);
  assert.equal(f.sent.length, 251);
  assert.equal(progress.length, 48);
  assert.equal(new Set(await Promise.all([...decisions, ...files])).size, 203);
  assert.ok(maxGap <= 25);
  assert.ok(maxWaitMs.reply <= 6500);
  assert.ok(maxWaitMs.decision <= 3500);
});

test("closing a displayed approval works locally before its high-priority notification", async (t) => {
  const f = await paused(t, 2);
  const ref = await f.channel.send(card("old"));
  await f.channel.queue;
  f.burst(20);
  await f.started;
  await f.channel.send({ kind: "text", text: "普通答复" });
  await f.channel.update(ref, { ...card("old"), final: "已撤销" });
  assert.equal(f.channel.pending.size, 0);
  assert.equal(f.sent.length, 1);
  const replay = f.say("同意", f.sent[0].id);
  await f.drain();
  await replay;
  assert.match(f.calls[2].text, /已撤销/);
  assert.equal(f.received.length, 0);
  assert.equal(f.sent.filter((m) => m.item.type === 11 || m.item.type === 12).length, 40);
});
