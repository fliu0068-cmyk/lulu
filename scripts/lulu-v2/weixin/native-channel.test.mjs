import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { WeixinChannel } from "./native-channel.mjs";
import { openState } from "./bridge.mjs";
import { parseBatchAnswer } from "../../../apps/agentherd/packages/core/src/inbox.ts";
import { Herd } from "../../../apps/agentherd/packages/core/src/herd.ts";
import {
  PetFeed,
  petConversation,
} from "../../../apps/agentherd/packages/host/src/pet.ts";

const binding = { channelId: "weixin", ownerId: "local-owner", data: {} };
const card = (id, title = id) => ({
  kind: "item",
  itemId: id,
  title,
  body: "test",
  risk: "high",
  options: [
    { action: "allow", label: "同意" },
    { action: "deny", label: "拒绝" },
  ],
});
function fixture(t, noIds = false) {
  const home = mkdtempSync(join(tmpdir(), "wx-native-"));
  const store = openState(home);
  const a = { bot: "bot", owner: "phone", token: "mock", baseUrl: "invalid" };
  store.bind(a, Date.now() - 10000);
  const sent = [],
    received = [];
  let n = 0,
    valid = true,
    now = Date.now();
  const api = {
    getUpdates: ({ abortSignal }) =>
      new Promise((resolve) =>
        abortSignal.addEventListener("abort", () => resolve({}), {
          once: true,
        }),
      ),
    sendMessage: async ({ body: { msg } }) => {
      const id = String(90071992547409930n + BigInt(sent.length));
      sent.push({
        id,
        msg,
        item: msg.item_list[0],
        text: msg.item_list[0].text_item?.text,
      });
      return noIds ? { ret: 0 } : { ret: 0, message_id: id };
    },
  };
  const channel = new WeixinChannel({
    api,
    open: () => ({ store, valid: () => valid }),
    now: () => now,
    batchAnswer: parseBatchAnswer,
  });
  const packet = (text, quote) => ({
    from_user_id: "phone",
    message_type: 1,
    message_id: String(++n),
    create_time_ms: now,
    context_token: "mock-context",
    item_list: [
      {
        type: 1,
        text_item: { text },
        ...(quote ? { ref_msg: { svr_id: quote } } : {}),
      },
    ],
  });
  const say = (text, quote) => channel.receive(packet(text, quote));
  const init = async () => {
    await channel.start(binding, (m) => received.push(m));
    await say("开始");
    received.length = 0;
  };
  t.after(async () => {
    if (channel.io) await channel.stop();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    channel,
    sent,
    received,
    packet,
    say,
    home,
    init,
    invalid: () => {
      valid = false;
    },
    later: (ms = 3600001) => {
      now += ms;
    },
  };
}

test("first fresh owner message delivers each open approval once with its own quote target", async (t) => {
  const f = fixture(t);
  await f.channel.start(binding, (m) => f.received.push(m));
  const first = {
    ...card("one", "提交修改"),
    taskLabel: "任务一",
    body: "git commit -m 'update'",
    reason: "会修改仓库",
  };
  const second = { ...card("two", "创建笔记"), body: "标题与内容" };
  const ref = await f.channel.send(first, { key: "approval-1" });
  await f.channel.update(ref, { ...card("group"), lines: [first, second] });
  await f.channel.queue;
  assert.deepEqual(f.sent, []);

  const stale = f.packet("过期消息");
  await f.channel.receive({
    ...stale,
    create_time_ms: stale.create_time_ms - 5000,
  });
  await f.channel.receive(stale);
  await f.channel.receive({ ...f.packet("陌生人"), from_user_id: "other" });
  await f.channel.receive({ ...f.packet("群聊"), group_id: "group" });
  await f.channel.queue;
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.received, []);

  const contact = f.packet("任务列表");
  await f.channel.receive(contact);
  await f.channel.queue;
  assert.equal(f.sent.length, 2);
  assert.equal(f.received[0].text, "status");
  for (const { msg, text } of f.sent) {
    assert.equal(msg.to_user_id, "phone");
    assert.equal(msg.context_token, contact.context_token);
    assert.match(text, /引用.*同意.*拒绝/);
  }
  const one = f.sent.find((m) => m.text.includes("提交修改"));
  const two = f.sent.find((m) => m.text.includes("创建笔记"));
  assert.ok(one && two);
  assert.ok(
    one.text.includes(
      [first.taskLabel, first.title, first.body, first.reason, "高风险"].join(
        "\n",
      ),
    ),
  );
  assert.ok(
    two.text.includes([second.title, second.body, "高风险"].join("\n")),
  );
  await f.channel.receive(contact);
  await f.say("下一条");
  await f.channel.queue;
  assert.equal(f.sent.length, 2);
  assert.equal(f.received.length, 2);
  await f.say("拒绝", two.id);
  await f.say("同意", one.id);
  assert.deepEqual(
    f.received.slice(2).map((m) => [m.target, m.action]),
    [
      ["two", "deny"],
      ["one", "allow"],
    ],
  );
});

test("first contact never replays expired approvals, desktop decisions, messages or reports", async (t) => {
  const f = fixture(t);
  await f.channel.start(binding, (m) => f.received.push(m));
  await f.channel.send(card("expired"));
  f.later();
  const closed = card("closed", "已在桌面处理");
  const ref = await f.channel.send(closed);
  await f.channel.update(ref, { ...closed, options: [], final: "允许" });
  await f.channel.send({ kind: "text", text: "早先的对话" });
  await f.channel.send({
    kind: "report",
    title: "早先的报告",
    body: "历史记录",
  });
  await f.channel.queue;
  assert.deepEqual(f.sent, []);
  await f.say("任务列表");
  await f.channel.queue;
  assert.deepEqual(f.sent, []);
  await f.say("待审批");
  await f.channel.queue;
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /当前没有/);
  assert.doesNotMatch(f.sent[0].text, /expired|已在桌面处理|早先|历史记录/);
});

test("the pet can show and close an approval while Weixin is still waiting for a receipt", {
  timeout: 3000,
}, async (t) => {
  const f = fixture(t);
  const feed = new PetFeed({ changed() {} });
  const wrapped = feed.wrap(f.channel);
  await wrapped.start(binding, (m) => f.received.push(m));
  await f.say("开始");
  const paused = Promise.withResolvers();
  const started = Promise.withResolvers();
  const send = f.channel.api.sendMessage;
  f.channel.api.sendMessage = async (opts) => {
    started.resolve();
    await paused.promise;
    return send(opts);
  };
  try {
    const first = card("slow");
    const delivery = wrapped.send(first);
    await started.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(feed.pending()[0]?.target, first.itemId);
    const ref = await delivery;
    await wrapped.update(ref, { ...first, options: [], final: "已拒绝" });
    assert.deepEqual(feed.pending(), []);
    paused.resolve();
    await f.channel.queue;
    assert.ok(f.sent[0].text.includes("slow"));
    await f.say("同意", f.sent[0].id);
    await f.channel.queue;
    assert.equal(f.received.filter((m) => m.kind === "action").length, 0);
    assert.match(f.sent.at(-1).text, /已失效/);
  } finally {
    paused.resolve();
    await f.channel.queue;
    await wrapped.stop();
  }
});

test("quotes select one pending item across batch updates, never the most recent one", async (t) => {
  const f = fixture(t);
  await f.init();
  const ref = await f.channel.send(card("first"));
  await f.channel.update(ref, {
    ...card("both"),
    lines: [card("first"), card("second")],
  });
  await f.channel.queue;
  assert.equal(f.sent.length, 2);
  await f.say("同意", f.sent[0].id);
  await f.say("同意", f.sent[0].id);
  await f.say("拒绝", f.sent[1].id);
  assert.deepEqual(
    f.received.map((x) => [x.target, x.action]),
    [
      ["first", "allow"],
      ["second", "deny"],
    ],
  );
});

test("closed, changed, unknown, expired, unquoted, voice and batch approvals fail closed", async (t) => {
  const f = fixture(t);
  await f.init();
  const ref = await f.channel.send(card("one"));
  await f.channel.queue;
  await f.channel.update(ref, card("one", "changed"));
  await f.channel.queue;
  await f.say("同意", f.sent[0].id);
  await f.say("同意", "9");
  await f.say("都批");
  await f.say("批 1");
  await f.say("同意");
  const voice = f.packet("ignored");
  voice.item_list = [
    {
      type: 3,
      voice_item: { text: "同意" },
      ref_msg: { svr_id: f.sent[1].id },
    },
  ];
  await f.channel.receive(voice);
  await f.channel.update(ref, { ...card("one"), options: [], final: "closed" });
  await f.channel.queue;
  await f.say("拒绝", f.sent[1].id);
  await f.channel.send(card("two"));
  await f.channel.queue;
  const last = f.sent.at(-1).id;
  f.later();
  await f.say("同意", last);
  assert.deepEqual(f.received, []);
});

test("emergency code is explicit, scoped, single use even without a server receipt ID", async (t) => {
  const f = fixture(t, true);
  await f.init();
  await f.channel.send(card("approve"));
  await f.say("待审批");
  await f.channel.queue;
  const code = f.sent.at(-1).text.match(/同意 ([0-9A-F]{8})/)[1];
  await f.say("同意 " + code, "333");
  assert.equal(f.received.length, 0);
  await f.say("同意 " + code);
  await f.say("同意 " + code);
  assert.deepEqual(f.received, [
    { kind: "action", from: "local-owner", target: "approve", action: "allow" },
  ]);
});

test("renewed emergency codes expire at exactly five minutes without invalidating the quote", async (t) => {
  const f = fixture(t);
  await f.init();
  const requestCode = async () => {
    await f.say("待审批");
    await f.channel.queue;
    return f.sent.at(-1).text.match(/同意 ([0-9A-F]{8})/)[1];
  };

  await f.channel.send(card("renewed"));
  const old = await requestCode();
  f.later(1000);
  const fresh = await requestCode();
  assert.notEqual(fresh, old);
  await f.say("拒绝 " + old);
  await f.channel.queue;
  assert.match(f.sent.at(-1).text, /已失效/);
  assert.deepEqual(f.received, []);
  f.later(299999);
  await f.say("同意 " + fresh);
  assert.deepEqual(f.received, [
    { kind: "action", from: "local-owner", target: "renewed", action: "allow" },
  ]);

  await f.channel.send(card("still-open"));
  await f.channel.queue;
  const original = f.sent.at(-1).id;
  const expiring = await requestCode();
  f.later(300000);
  await f.say("同意 " + expiring);
  await f.channel.queue;
  assert.match(f.sent.at(-1).text, /已失效/);
  assert.equal(f.received.length, 1);
  await f.say("拒绝", original);
  assert.deepEqual(f.received.slice(1), [
    { kind: "action", from: "local-owner", target: "still-open", action: "deny" },
  ]);
});

test("owner-only, direct, fresh and at most once; normal quotes carry the original reference", async (t) => {
  const f = fixture(t);
  await f.init();
  const ref = await f.channel.send(
    { kind: "text", text: "report" },
    { key: "stable" },
  );
  await f.channel.send({ kind: "text", text: "report" }, { key: "stable" });
  await f.channel.queue;
  assert.equal(f.sent.length, 1);
  const m = f.packet("继续", f.sent[0].id);
  await f.channel.receive({ ...m, from_user_id: "other" });
  await f.channel.receive({ ...m, group_id: "room" });
  await f.channel.receive({ ...m, create_time_ms: Date.now() - 30000 });
  await f.channel.receive(m);
  await f.channel.receive(m);
  assert.equal(f.received.length, 1);
  assert.deepEqual(f.received[0].replyTo, ref);
  f.invalid();
  await f.say("不能送达");
  assert.equal(f.received.length, 1);
});

test("SDK 11/12 pair shares a run and call ID across an intervening message", async (t) => {
  const f = fixture(t);
  await f.init();
  const e = { scope: "herder", id: "private-id", name: "session_start" };
  f.channel.progress({ ...e, phase: "start", args: "never send this" });
  await f.say("another");
  f.channel.progress({ ...e, phase: "end", status: "failed" });
  await f.channel.queue;
  const [start, end] = f.sent;
  assert.deepEqual([start.item.type, end.item.type], [11, 12]);
  assert.equal(start.msg.run_id, end.msg.run_id);
  assert.equal(
    start.item.tool_call_start_item.tool_call_id,
    end.item.tool_call_result_item.tool_call_id,
  );
  assert.equal(end.item.tool_call_result_item.status, "failed");
  assert.doesNotMatch(JSON.stringify(f.sent), /private-id|never send this/);
});

test("settling one task leaves concurrent tools intact and permits ID reuse next turn", async (t) => {
  const f = fixture(t);
  await f.init();
  const emit = (scope, phase, status) =>
    f.channel.progress({ scope, id: "same", name: "read", phase, status });
  emit("a", "start");
  emit("b", "start");
  emit("a", "settle");
  emit("a", "start");
  emit("a", "end", "completed");
  emit("a", "start");
  emit("a", "end", "failed");
  emit("b", "end", "blocked");
  emit("b", "settle");
  emit("a", "settle");
  await f.channel.queue;
  const items = f.sent.map(({ item }) => item);
  assert.deepEqual(items.map((i) => i.type), [11, 11, 12, 11, 12, 12]);
  for (const [start, end, status] of [
    [0, 2, "unknown"],
    [3, 4, "completed"],
    [1, 5, "blocked"],
  ]) {
    const result = items[end].tool_call_result_item;
    assert.equal(result.status, status);
    assert.equal(result.tool_call_id, items[start].tool_call_start_item.tool_call_id);
  }
});

test("one real Herd receives phone and desktop turns, renders both in pet history and closes an ACP approval by quote", {
  timeout: 15000,
}, async (t) => {
  const f = fixture(t);
  const feed = new PetFeed({ changed() {} });
  const script = join(f.home, "mock.yaml");
  const bin = fileURLToPath(
    new URL(
      "../../../apps/agentherd/packages/mock-agent/bin/mock-agent.ts",
      import.meta.url,
    ),
  );
  writeFileSync(
    script,
    `
turns:
  - - tool_call: { id: t1, title: "Publish branch", kind: execute, command: "git push", status: pending }
    - request_permission:
        toolCall: { id: t1, title: "Publish branch", kind: execute, command: "git push" }
        expect: deny
    - message: "skipped"
    - end_turn: end_turn
`,
  );
  const herd = new Herd({
    home: f.home,
    userHome: f.home,
    channel: feed.wrap(f.channel),
    binding,
    toolProgress: (event) => f.channel.progress(event),
    mode: "observe",
    locale: "zh-CN",
    profiles: [
      {
        id: "mock",
        name: "Mock",
        command: [process.execPath, bin, "--script", script],
        env: {},
        exporter: null,
      },
    ],
    herder: (h) => ({
      ownerMessage: (text) => h.recordTurn("owner", text),
      ownerAnswer() {},
      event() {},
      async stop() {},
    }),
  });
  try {
    await herd.start();
    await f.say("从微信发起");
    await feed.say("从桌面继续");
    const { history } = petConversation(
      herd.store.herderTurns(80),
      [],
      () => undefined,
      () => false,
    );
    assert.deepEqual(
      history.map((x) => x.text),
      ["从微信发起", "从桌面继续"],
    );
    const run = herd.run("mock", f.home, "test");
    for (let i = 0; i < 300 && !feed.pending().length; i++) await sleep(15);
    await f.channel.queue;
    const request = f.sent.find((x) => x.text?.startsWith("待审批 ·"));
    assert.ok(request, JSON.stringify(f.sent.map((x) => x.text)));
    assert.equal(feed.pending().length, 1);
    await f.say("拒绝", request.id);
    assert.equal((await run).stopReason, "end_turn");
    assert.equal(feed.pending().length, 0);
    await f.channel.queue;
    assert.ok(f.sent.some((x) => x.item.type === 11));
    assert.ok(
      f.sent.some((x) => x.item.tool_call_result_item?.status === "blocked"),
    );
  } finally {
    await herd.stop();
  }
});

test("ACP rule denial and summary prompts settle each Weixin tool pair once", {
  timeout: 15000,
}, async (t) => {
  const f = fixture(t);
  const feed = new PetFeed({ changed() {} });
  const script = join(f.home, "progress.yaml");
  const bin = fileURLToPath(
    new URL(
      "../../../apps/agentherd/packages/mock-agent/bin/mock-agent.ts",
      import.meta.url,
    ),
  );
  writeFileSync(
    script,
    `
turns:
  - - request_permission:
        toolCall: { id: denied, title: "Run tests", kind: execute, command: "pnpm test" }
        expect: deny
        on_reject: continue
    - tool_call: { id: denied, title: "Run tests", kind: execute, command: "pnpm test", status: failed }
    - message: "${"many words ".repeat(600)}"
    - end_turn: end_turn
  - - tool_call: { id: summary, title: "Inspect draft", kind: read, status: pending }
    - end_turn: end_turn
`,
  );
  const herd = new Herd({
    home: f.home,
    userHome: f.home,
    channel: feed.wrap(f.channel),
    binding,
    mode: "assist",
    toolProgress: (event) => f.channel.progress(event),
    profiles: [
      {
        id: "mock",
        name: "Mock",
        command: [process.execPath, bin, "--script", script],
        env: {},
        exporter: null,
      },
    ],
  });
  try {
    await herd.start();
    herd.addRule({
      id: "r1",
      action: "deny",
      match: { command: "pnpm test" },
      createdAt: "2026-11-04T00:00:00Z",
      createdBy: "owner",
    });
    await f.say("任务列表");
    const run = await herd.run("mock", f.home, "test");
    assert.equal(run.stopReason, "end_turn");
    await f.channel.queue;
    const progress = f.sent.filter(
      ({ item }) => item.type === 11 || item.type === 12,
    );
    assert.deepEqual(
      progress.map(({ item }) => item.type),
      [11, 12, 11, 12],
    );
    const ids = new Set();
    for (const [index, name, status] of [
      [0, "execute", "blocked"],
      [2, "read", "unknown"],
    ]) {
      const start = progress[index];
      const end = progress[index + 1];
      const call = start.item.tool_call_start_item;
      const result = end.item.tool_call_result_item;
      assert.equal(call.tool_name, name);
      assert.equal(result.status, status);
      assert.ok(call.tool_call_id);
      assert.equal(call.tool_call_id, result.tool_call_id);
      assert.equal(start.msg.run_id, end.msg.run_id);
      ids.add(call.tool_call_id);
    }
    assert.equal(ids.size, 2);
    assert.doesNotMatch(JSON.stringify(progress), /pnpm test|Inspect draft/);
    assert.deepEqual(feed.pending(), []);
    assert.equal(
      f.sent.some((m) => m.text?.startsWith("待审批 ·")),
      false,
    );
  } finally {
    await herd.stop();
  }
});

test("a real Herder with a scripted model runs a tool, replies to Weixin and continues from the pet", async (t) => {
  const {
    registerFauxProvider,
    fauxAssistantMessage,
    fauxToolCall,
    streamSimple,
  } = await import(
    "../../../apps/agentherd/packages/herder/node_modules/@earendil-works/pi-ai/dist/compat.js"
  );
  const { Herder } = await import(
    "../../../apps/agentherd/packages/herder/src/herder.ts"
  );
  const f = fixture(t),
    fake = registerFauxProvider();
  const feed = new PetFeed({ changed() {} });
  let herder;
  const link = "https://github.com/example/widgets/pull/42";
  const lookups = [];
  const lookup = {
    resolve: async () => ["93.184.216.34"],
    fetch: async (url) => {
      lookups.push(String(url));
      if (String(url) === link)
        return new Response("<html><body>Closed</body></html>", {
          headers: { "content-type": "text/html" },
        });
      assert.equal(
        String(url),
        "https://api.github.com/repos/example/widgets/pulls/42",
      );
      return Response.json({
        number: 42,
        state: "closed",
        merged: false,
        merged_at: null,
        html_url: link,
      });
    },
  };
  const herd = new Herd({
    home: f.home,
    userHome: f.home,
    channel: feed.wrap(f.channel),
    binding,
    mode: "observe",
    profiles: [],
    toolProgress: (e) => f.channel.progress(e),
    herder: (host) =>
      (herder = new Herder({
        host,
        lookup,
        model: fake.getModel(),
        streamFn: streamSimple,
        sleep: async () => {},
      })),
  });
  try {
    await herd.start();
    fake.setResponses([
      fauxAssistantMessage([fauxToolCall("session_list", {})], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("已查看任务列表"),
      fauxAssistantMessage("可以继续"),
      fauxAssistantMessage([fauxToolCall("web_read", { url: link })], {
        stopReason: "toolUse",
      }),
      (ctx) => {
        const tool = JSON.stringify(ctx.messages.at(-1));
        return fauxAssistantMessage(
          tool.includes("closed, not merged") && tool.includes(link)
            ? "这个 PR 已关闭，未合并。\n出处：" + link
            : "无法确认",
        );
      },
    ]);
    await f.say("查看我的任务");
    await herder.idle();
    await f.channel.queue;
    assert.deepEqual(
      f.sent.filter((x) => x.item.type > 10).map((x) => x.item.type),
      [11, 12],
    );
    assert.ok(f.sent.some((x) => x.text?.includes("已查看任务列表")));
    await feed.say("接着手机上的话题");
    await herder.idle();
    const history = herd.store.herderTurns(80).map((line) => line.text);
    assert.deepEqual(history, [
      "查看我的任务",
      "已查看任务列表",
      "接着手机上的话题",
      "可以继续",
    ]);
    await f.say("帮我确认这个 PR 合并没有 " + link);
    await herder.idle();
    await f.channel.queue;
    assert.ok(
      lookups.includes("https://api.github.com/repos/example/widgets/pulls/42"),
    );
    assert.ok(
      f.sent.some(
        (m) => m.text?.includes("已关闭，未合并") && m.text.includes(link),
      ),
    );
    assert.deepEqual(
      f.sent.filter((m) => m.item.type > 10).map((m) => m.item.type),
      [11, 12, 11, 12],
    );
    assert.ok(
      herd.store.herderTurns(80).at(-1)?.text.includes("已关闭，未合并"),
    );
  } finally {
    await herd.stop();
    fake.unregister();
  }
});

test("restarting invalidates a quote and does not replay a reserved send", async (t) => {
  const f = fixture(t);
  await f.init();
  await f.channel.send(card("old"));
  await f.channel.queue;
  const id = f.sent[0].id;
  await f.channel.send({ kind: "text", text: "once" }, { key: "same" });
  await f.channel.queue;
  await f.channel.stop();
  const store = openState(f.home);
  const channel = new WeixinChannel({
    api: f.channel.api,
    open: () => ({ store, valid: () => true }),
    batchAnswer: parseBatchAnswer,
  });
  try {
    await channel.start(binding, (m) => f.received.push(m));
    const m = f.packet("同意", id);
    m.create_time_ms = Date.now();
    await channel.receive(m);
    await channel.send({ kind: "text", text: "once" }, { key: "same" });
    await channel.queue;
    assert.equal(f.sent.filter((x) => x.text === "once").length, 1);
    assert.equal(f.received.length, 0);
  } finally {
    await channel.stop();
  }
});

test("an expired send stops the reader before another approval can be delivered", async (t) => {
  const f = fixture(t);
  await f.init();
  f.channel.api.sendMessage = async () => {
    throw Error("sendMessage ret=-14 expired");
  };
  await f.channel.send(card("invalid"));
  await f.channel.queue;
  await f.channel.running;
  assert.equal(f.channel.live(), false);
  assert.deepEqual(f.received, []);
});

test("invalid quote fields never act as an absent field or a full approval quote", async (t) => {
  const f = fixture(t);
  await f.init();
  await f.channel.send(card("one"));
  await f.channel.queue;
  const id = f.sent[0].id;
  await f.say("待审批");
  const code = f.sent.at(-1).text.match(/同意 ([0-9A-F]{8})/)[1];
  const reply = async (text, ref) => {
    const packet = f.packet(text);
    packet.item_list[0].ref_msg = ref;
    await f.channel.receive(packet);
  };
  for (const invalid of [0, "", false, null, []]) {
    await reply("同意 " + code, invalid);
    await reply("同意", { svr_id: id, partial_text: invalid });
    await reply("同意", { svr_id: id, message_item: invalid });
    await reply("同意", { svr_id: id, message_item: { msg_id: invalid } });
    await reply("同意", { svr_id: invalid, message_item: { msg_id: id } });
  }
  assert.deepEqual(f.received, []);
  await reply("拒绝", { svr_id: id, message_item: { msg_id: id } });
  assert.deepEqual(f.received.map((m) => m.target), ["one"]);
  await f.channel.send(card("two"));
  await f.channel.queue;
  await reply("同意", { message_item: { msg_id: f.sent.at(-1).id } });
  await f.channel.send(card("three"));
  await f.channel.queue;
  await reply("同意", { svr_id: f.sent.at(-1).id, message_item: { type: 1 } });
  assert.deepEqual(f.received.map((m) => m.target), ["one", "two", "three"]);
});

test("partial and contradictory quotes cannot approve, and a lost write never retries", async (t) => {
  const f = fixture(t);
  await f.init();
  await f.channel.send(card("target"));
  await f.channel.queue;
  const a = f.packet("同意", f.sent[0].id);
  a.item_list[0].ref_msg.partial_text = { startindex: 1 };
  await f.channel.receive(a);
  const b = f.packet("同意", f.sent[0].id);
  b.item_list[0].ref_msg.message_item = { msg_id: "999" };
  await f.channel.receive(b);
  assert.deepEqual(f.received, []);
  let calls = 0;
  f.channel.api.sendMessage = async () => {
    calls++;
    throw Error("lost response");
  };
  for (let i = 0; i < 2; i++)
    await f.channel.send({ kind: "text", text: "once" }, { key: "lost" });
  await f.channel.queue;
  assert.equal(calls, 1);
});

test("budget stops new requests but preserves status and the decision on a pending item", async (t) => {
  const f = fixture(t);
  await f.init();
  await f.channel.send(card("waiting"));
  f.channel.overBudget = () => true;
  await f.say("开始另一项工作");
  await f.channel.queue;
  assert.match(f.sent.at(-1).text, /达到预算/);
  await f.say("任务列表");
  await f.say("待审批");
  await f.channel.queue;
  assert.match(f.sent.at(-1).text, /五分钟/);
  await f.say("拒绝", f.sent[0].id);
  assert.deepEqual(
    f.received.map((m) => m.text ?? m.action),
    ["status", "deny"],
  );
});

test("old private commands stay local and closed questions are not sent twice", async (t) => {
  const f = fixture(t);
  await f.init();
  await f.say("/共享 留在本地");
  await f.say("/话题 本地话题");
  assert.equal(f.received.length, 0);
  await f.channel.queue;
  assert.doesNotMatch(JSON.stringify(f.sent), /留在本地|本地话题/);
  await f.say("接着聊，第二种呢");
  assert.equal(f.received.length, 1);
  const q = {
    kind: "ask",
    text: "选哪个？",
    options: [{ label: "甲" }, { label: "乙" }],
  };
  const ref = await f.channel.send(q);
  await f.channel.update(ref, { ...q, final: "甲" });
  await f.channel.queue;
  assert.equal(f.sent.filter((m) => m.text?.includes("选哪个")).length, 1);
  await f.channel.send({
    kind: "text",
    text: '答复\n```herd-ui\n{"invalid":true}\n```',
  });
  await f.channel.queue;
  assert.equal(f.sent.at(-1).text.trim(), "答复");
});

test("shared assist mode reviews application writes and the desktop can close the same item", async (t) => {
  const f = fixture(t);
  const feed = new PetFeed({ changed() {} });
  const herd = new Herd({
    home: f.home,
    userHome: f.home,
    channel: feed.wrap(f.channel),
    binding,
    mode: "assist",
    profiles: [],
    secrets: { API_TOKEN: "never-disclose-it" },
  });
  const { approveAppCalls } = await import(
    "../../../apps/agentherd/packages/core/src/app-calls.ts"
  );
  try {
    await herd.start();
    await f.say("任务列表");
    const pending = approveAppCalls(herd.ctx, "app-test", [
      {
        title: "New note",
        toolkit: "notes",
        slug: "NOTES_CREATE_NOTE",
        arguments: { title: "Draft", api_token: "never-disclose-it" },
        hints: {
          create: true,
          readOnly: false,
          destructive: false,
          update: false,
        },
      },
    ]);
    for (let i = 0; i < 50 && !feed.pending().length; i++) await sleep(10);
    await f.channel.queue;
    const sent = f.sent.find((m) => m.text?.startsWith("待审批 ·"));
    assert.ok(sent);
    assert.match(sent.text, /Draft/);
    assert.doesNotMatch(sent.text, /never-disclose-it/);
    await feed.press(feed.pending()[0].target, "deny");
    assert.equal(await pending, false);
    await f.say("同意", sent.id);
    await f.channel.queue;
    assert.match(f.sent.at(-1).text, /已失效/);
    assert.equal(feed.pending().length, 0);
  } finally {
    await herd.stop();
  }
});

test("a desktop echo from before first contact stays local", async (t) => {
  const f = fixture(t);
  const feed = new PetFeed({ changed() {}, echo: (text) => text });
  const wrapped = feed.wrap(f.channel);
  await wrapped.start(binding, (m) => f.received.push(m));
  try {
    await feed.say("接入前的桌面输入");
    await f.say("开始");
    await f.channel.queue;
    assert.deepEqual(f.sent, []);
    await feed.say("现在可以同步");
    await f.say("继续");
    await f.channel.queue;
    assert.deepEqual(
      f.sent.map((m) => m.text),
      ["现在可以同步"],
    );
  } finally {
    await wrapped.stop();
  }
});

test("expiring an approval in the same turn as its creation leaves no active card", async (t) => {
  const { Inbox } = await import(
    "../../../apps/agentherd/packages/core/src/inbox.ts"
  );
  const { FakeClock } = await import(
    "../../../apps/agentherd/packages/core/src/clock.ts"
  );
  const f = fixture(t);
  const feed = new PetFeed({ changed() {} });
  const channel = feed.wrap(f.channel);
  const clock = new FakeClock();
  const inbox = new Inbox({
    binding,
    channel,
    clock,
    store: {
      audit() {},
      updateItem() {},
      insertDecision() {
        assert.fail("unexpected decision");
      },
    },
  });
  await channel.start(binding, (m, source) =>
    m.kind === "action" ? inbox.handle(m, source) : undefined,
  );
  try {
    await f.say("任务列表");
    const item = {
      id: "cancelled",
      sessionId: "disconnected",
      profileId: "mock",
      cwd: f.home,
      kind: "permission",
      state: "open",
      createdAt: clock.now().toISOString(),
      title: "temporary",
      body: "demo",
      risk: "high",
    };
    const adding = inbox.add(
      item,
      { answer: () => assert.fail("unexpected answer") },
      "test",
    );
    const expiring = inbox.expireSession(item.sessionId, "cancelled");
    await Promise.all([adding, expiring]);
    await f.channel.queue;
    assert.equal(inbox.size, 0);
    assert.deepEqual(feed.pending(), []);
    assert.equal(f.channel.pending.size, 0);
    await f.say("待审批");
    assert.match(f.sent.at(-1).text, /当前没有/);
  } finally {
    await inbox.stop();
    await channel.stop();
  }
});

test("the SDK transport distinguishes an aborted request from a successful empty poll", async (t) => {
  const { nativeTransport } = await import("./transport.mjs");
  const f = fixture(t);
  const statuses = [];
  const states = Promise.withResolvers();
  f.channel.status = (s) => {
    statuses.push(s);
    if (s === "offline" || s === "online") states.resolve();
  };
  const fake = t.mock.method(globalThis, "fetch", async () => {
    throw new DOMException("timeout", "AbortError");
  });
  f.channel.api.getUpdates = (options) =>
    nativeTransport.getUpdates({ ...options, baseUrl: "https://mock.invalid" });
  await f.channel.start(binding, () => assert.fail("no messages expected"));
  await states.promise;
  assert.deepEqual(statuses, ["offline"]);
  await f.channel.stop();
  assert.equal(fake.mock.calls.length, 1);
  fake.mock.mockImplementation(async (url, opts) => {
    assert.equal(new URL(url).pathname, "/ilink/bot/getupdates");
    assert.equal(JSON.parse(opts.body).get_updates_buf, "cursor");
    assert.ok(JSON.parse(opts.body).base_info);
    return new Response(
      '{"ret":0,"msgs":[{"message_id":18446744073709551614}]}',
    );
  });
  const params = {
    baseUrl: "https://mock.invalid",
    token: "fake",
    get_updates_buf: "cursor",
    timeoutMs: 5000,
  };
  const response = await nativeTransport.getUpdates(params);
  assert.equal(response.msgs[0].message_id, "18446744073709551614");
  fake.mock.mockImplementation(async () => Response.json({ ret: 0, msgs: [] }));
  assert.deepEqual(await nativeTransport.getUpdates(params), {
    ret: 0,
    msgs: [],
  });
});

test("missing or mismatched saved bindings stop before any SDK request", {
  timeout: 3000,
}, async (t) => {
  const { createNativeChannel } = await import("./native-channel.mjs");
  const { readFileSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "wx-bad-binding-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "Library/Application Support/MiniHarness-Lulu-Weixin");
  const home = join(root, ".lulu-wx-" + "a".repeat(24));
  for (const present of [false, true]) {
    if (present) {
      const store = openState(dir);
      store.bind(
        { owner: "x", bot: "y", token: "mock", baseUrl: "invalid" },
        Date.now(),
      );
      store.close();
    }
    const channel = createNativeChannel({
      home,
      binding: "b".repeat(64),
      session: "s",
      batchAnswer: parseBatchAnswer,
    });
    let calls = 0;
    channel.api = {
      getUpdates: async () => {
        calls++;
        return { ret: -14 };
      },
    };
    try {
      await channel.start(binding, () => {});
      await channel.running;
      assert.equal(calls, 0);
      assert.equal(channel.io, undefined);
      const state = JSON.parse(
        readFileSync(join(root, "native-weixin.json"), "utf8"),
      );
      assert.equal(state.state, "invalid-link");
      assert.equal(state.session, "s");
    } finally {
      await channel.stop();
    }
  }
  openState(dir).close();
});

test("poll success alone cannot erase a failed send, a new successful write can", {
  timeout: 4000,
}, async (t) => {
  const f = fixture(t);
  let count = 0;
  const statuses = [];
  f.channel.status = (s) => statuses.push(s);
  const second = Promise.withResolvers();
  const third = Promise.withResolvers();
  const original = f.channel.api.sendMessage;
  f.channel.api.getUpdates = async ({ timeoutMs }) => {
    count++;
    if (count === 1)
      return {
        ret: 0,
        msgs: [f.packet("开始")],
        longpolling_timeout_ms: 42000,
      };
    if (count === 2) {
      second.resolve(timeoutMs);
      return { ret: 0, msgs: [] };
    }
    if (count === 3) return third.promise;
    return { ret: -14 };
  };
  f.channel.api.sendMessage = async () => {
    throw Error("unconfirmed");
  };
  await f.channel.start(binding, async () => {
    await f.channel.note("回复");
  });
  assert.equal(await second.promise, 42000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(statuses, ["online", "send-error", "send-error"]);
  f.channel.api.sendMessage = original;
  await f.channel.note("新回复");
  third.resolve({ ret: 0, msgs: [] });
  await f.channel.running;
  assert.deepEqual(statuses.slice(-2), ["online", "expired"]);
});
