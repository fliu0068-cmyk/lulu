import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  linkSync,
  symlinkSync,
  unlinkSync,
  renameSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { titleQuery } from "../../../apps/agentherd/packages/host/src/visible-titles.ts";
import { weixinPages } from "../../../apps/agentherd/packages/host/src/weixin-pages.ts";
import { decryptAesEcb } from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/cdn/aes-ecb.js";
import { WeixinChannel } from "./native-channel.mjs";
import { openState } from "./bridge.mjs";
import { parseBatchAnswer } from "../../../apps/agentherd/packages/core/src/inbox.ts";
import { Herd } from "../../../apps/agentherd/packages/core/src/herd.ts";
import {
  PetFeed,
  petConversation,
} from "../../../apps/agentherd/packages/host/src/pet.ts";
import { binding, captureUploads, pairedFixture } from "./fixtures/paired.mjs";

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
  return pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer }, noIds);
}

test("a final stop mark closes only the addressed refusal, never an approval", async (t) => {
  const f = fixture(t);
  await f.init();
  for (const target of ["one", "two"]) await f.channel.send(card(target));
  await f.channel.queue;
  const [one, two] = f.sent;
  await f.say("待审批");
  await f.channel.queue;
  const code = f.sent.at(-1).text.match(/拒绝 ([A-F0-9]{8})/u)[1];
  const partial = f.packet("拒绝。", one.id);
  partial.item_list[0].ref_msg.partial_text = { startindex: 1 };
  await f.channel.receive(partial);
  const voice = f.packet("拒绝！");
  voice.item_list = [{ type: 3, voice_item: { text: "拒绝！" }, ref_msg: { svr_id: one.id } }];
  await f.channel.receive(voice);
  await f.say("拒绝。");
  await f.say("拒绝 " + code + "！", one.id);
  await f.say("拒绝。稍后再说", one.id);
  await f.say("拒绝！！", one.id);
  await f.say("拒绝 " + code.slice(1) + "。");
  await f.say("同意。", one.id);
  await f.say("同意 " + code + "!");
  assert.deepEqual(f.received, []);
  await f.say("拒绝。", one.id);
  await f.say("同意", one.id);
  await f.say("拒绝 " + code + "!");
  await f.say("同意", two.id);
  assert.deepEqual(f.received.map((a) => [a.target, a.action]), [["one", "deny"], ["two", "deny"]]);
});

test("approval snapshots keep one copy of the operation, including line breaks and paths", async (t) => {
  const f = fixture(t);
  await f.init();
  const instruction =
    "请引用本条回复「同意」或「拒绝」。如仅有这一项，可直接用语音决定。无法引用时，发送「待审批」获取编号。";
  const commands = [
    "pwd && ls -la",
    "cat > hello.html <<'HTML'\n<p>Hello Lulu</p>\n<p>Hello Lulu</p>\nHTML",
    "cat /demo/b/hello.html",
  ];
  for (const [i, command] of commands.entries()) {
    await f.channel.send({
      ...card(String(i), command.split("\n")[0]),
      taskLabel: "创建网页",
      body: command,
      reason: "微信共享任务需要本人确认",
      risk: "medium",
    });
    await f.channel.queue;
    assert.equal(
      f.sent.at(-1).text,
      [
        "待审批 · 创建网页",
        command,
        "微信共享任务需要本人确认",
        "中等风险",
        instruction,
      ].join("\n"),
    );
  }
  const path = "/demo/a/hello.html";
  const view = { ...card("write", "Write " + path), body: path };
  const ref = await f.channel.send(view);
  await f.channel.queue;
  assert.equal(
    f.sent.at(-1).text,
    ["待审批 · 写入 " + path, "高风险", instruction].join("\n"),
  );
  const original = f.sent.at(-1).id;
  await f.channel.update(ref, { ...view, title: "写入 " + path, body: "" });
  await f.channel.queue;
  await f.say("同意", original);
  assert.deepEqual(f.received, []);
  await f.say(
    "同意",
    f.sent.findLast((m) => m.text.includes("写入 " + path)).id,
  );
  assert.equal(f.received[0].target, "write");
  await f.channel.update(ref, { ...view, options: [], final: "你已批准" });
  await f.channel.queue;
  assert.match(f.sent.at(-1).text, /你已批准/);
  assert.doesNotMatch(f.sent.at(-1).text, /已完成|已写入/);
});

test("a long command stays intact through Pi and the shared inbox, also on grouped cards", async (t) => {
  const { Inbox } = await import(
    "../../../apps/agentherd/packages/core/src/inbox.ts"
  );
  const { FakeClock } = await import(
    "../../../apps/agentherd/packages/core/src/clock.ts"
  );
  const { toolCallOf } = await import(
    "../../../apps/agentherd/packages/pi-acp/src/map.ts"
  );
  const { toToolCallInfo } = await import(
    "../../../apps/agentherd/packages/acp-client/src/mapping.ts"
  );
  const f = fixture(t);
  await f.init();
  const clock = new FakeClock();
  const inbox = new Inbox({
    binding,
    channel: f.channel,
    clock,
    store: { audit() {}, updateItem() {}, insertDecision() {} },
  });
  t.after(() => inbox.stop());
  const command = [
    "cat > hello.html <<'HTML'",
    ...Array(32).fill("x".repeat(66)),
    "HTML",
  ].join("\n");
  for (const [id, text] of [
    ["one", command],
    ["two", "pwd"],
    ["three", "x".repeat(3000)],
  ]) {
    const toolCall = toToolCallInfo(
      toolCallOf(id, "bash", { command: text }, "/demo"),
    );
    assert.equal(toolCall.command, text);
    await inbox.add(
      {
        id,
        sessionId: id,
        profileId: "pi",
        cwd: "/demo",
        kind: "permission",
        state: "open",
        createdAt: clock.now().toISOString(),
        risk: "medium",
        title: toolCall.title,
        body: text,
        toolCall,
      },
      { answer: () => assert.fail("unexpected decision") },
      "weixin: review required",
    );
    await f.channel.queue;
  }
  assert.ok(f.sent[0].text.includes(command));
  assert.equal(f.sent.filter((m) => m.text?.includes("cat >")).length, 1);
  assert.deepEqual([...f.channel.pending.keys()], ["one", "two"]);
  assert.match(f.sent.at(-1).text, /桌面/);
});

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

test("closed, changed, unknown, expired, unquoted text, pre-display voice and batch approvals fail closed", async (t) => {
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

test("progress diagnostics separate a queued pair from API acceptance and missing receipts", async (t) => {
  const f = fixture(t);
  await f.init();
  const events = [];
  f.channel.traceProgress = (event) => events.push(event);
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  let writes = 0;
  f.channel.api.sendMessage = async () => (++writes === 1 ? pending : {});
  const tool = {
    scope: "private-task",
    name: "private_tool",
    id: "private-call",
    args: "private",
  };
  f.channel.progress({ ...tool, phase: "start" });
  f.later(9000);
  f.channel.progress({ ...tool, phase: "settle" });
  assert.deepEqual(
    events.map((e) => e.state),
    ["observed", "queued", "observed", "queued"],
  );
  release({ ret: 0 });
  await f.channel.queue;
  assert.equal(writes, 2);
  assert.equal(new Set(events.map((e) => e.pair)).size, 1);
  assert.deepEqual(
    events.slice(-2).map((e) => [e.phase, e.state, e.outcome, e.ms]),
    [
      ["start", "accepted", "pending", 9000],
      ["end", "unconfirmed", "unknown", 9000],
    ],
  );
  assert.doesNotMatch(JSON.stringify(events), /private|phone|mock|delivered/);
  f.channel.api.sendMessage = async () => {
    writes++;
    throw Error("network");
  };
  f.channel.progress({ ...tool, phase: "start" });
  await f.channel.queue;
  assert.equal(events.at(-1).state, "unconfirmed");
  f.channel.traceProgress = () => {
    throw Error("diagnostics unavailable");
  };
  f.channel.progress({ ...tool, phase: "end", status: "failed" });
  await f.channel.queue;
  assert.equal(writes, 4);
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
  const surfaces = [];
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
      ownerMessage(text, _images, _handedBack, _questionId, surface) {
        surfaces.push(surface);
        h.recordTurn("owner", text);
      },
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
    assert.deepEqual(surfaces, ["weixin", "desktop"]);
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

test(
  "quoting an earlier report continues only its task, even for identical filenames",
  {
    timeout: 15000,
  },
  async (t) => {
    const f = fixture(t);
    const script = join(f.home, "revise.yaml");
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
  - - message: "hello.html 第一版"
    - end_turn: end_turn
  - - message: "hello.html 第二版"
    - end_turn: end_turn
`,
    );
    const herd = new Herd({
      home: f.home,
      userHome: f.home,
      channel: f.channel,
      binding,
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
    });
    try {
      await herd.start();
      await f.say("任务列表");
      const first = await herd.startTask("mock", undefined, "网页 A");
      await first.turn;
      const second = await herd.startTask("mock", undefined, "网页 B");
      await second.turn;
      await f.channel.queue;
      const reports = f.sent.filter((s) =>
        s.text?.includes("hello.html 第一版"),
      );
      assert.equal(reports.length, 2);
      const revise = "把标题换成蓝色";
      await f.say(revise, reports[0].id);
      for (let i = 0; i < 300; i++) {
        if (f.sent.some((s) => s.text?.includes("hello.html 第二版"))) break;
        await sleep(15);
      }
      const turns = (id) => herd.transcript(id).entries.map((e) => e.text);
      assert.ok(turns(first.taskId).includes(revise));
      assert.ok(turns(first.taskId).includes("hello.html 第二版"));
      assert.ok(!turns(second.taskId).includes(revise));
      // Closing the worker keeps the task on the board. A fresh quoted
      // follow-up reopens that task, without pinning an old file version.
      await herd.endTask(first.taskId, "finished");
      const again = "再改一次";
      await f.say(again, reports[0].id);
      for (let i = 0; i < 300 && !turns(first.taskId).includes(again); i++)
        await sleep(15);
      assert.ok(turns(first.taskId).includes(again));
      assert.ok(!turns(second.taskId).includes(again));
      await f.say("发给我", "987654321");
      await f.channel.queue;
      assert.ok(f.sent.some((s) => s.text?.includes("引用已失效")));
      for (const task of [first, second])
        assert.ok(!turns(task.taskId).includes("发给我"));
      assert.equal(herd.tasks().length, 2);
    } finally {
      await herd.stop();
    }
  },
);

test("rule denial stops a paired turn and a fresh summary settles its own Weixin tool pair", {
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
    // ACP may finish before the cancellation arrives. Either way this
    // request must report the denial and cannot start a summary prompt.
    assert.ok(["cancelled", "end_turn"].includes(run.stopReason));
    await f.channel.queue;
    assert.equal(f.sent.filter(m => m.text?.includes("拒绝规则")).length, 1);
    assert.deepEqual(f.sent.filter(m => [11, 12].includes(m.item.type)).map(m => m.item.type), [11, 12]);
    assert.equal(f.sent.some(m => m.text?.includes("many words")), false);
    writeFileSync(script, `
turns:
  - - message: "${"many words ".repeat(600)}"
    - end_turn: end_turn
  - - tool_call: { id: summary, title: "Inspect draft", kind: read, status: pending }
    - end_turn: end_turn
`);
    const fresh = await herd.run("mock", f.home, "summarize");
    assert.equal(fresh.stopReason, "end_turn");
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

test("a verified page binds the approved bytes to one scratch task and expires after a day", async (t) => {
  const { toolCallOf } = await import(
    "../../../apps/agentherd/packages/pi-acp/src/map.ts"
  );
  const home = mkdtempSync(join(tmpdir(), "page-record-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = "01234567-0000-4000-a000-000000000001";
  const cwd = join(home, "tasks", id.slice(0, 8));
  mkdirSync(cwd, { recursive: true });
  const file = join(cwd, "index.html");
  const content = "<main>" + "x".repeat(4096) + "</main>";
  const call = toolCallOf(
    "worker",
    "write",
    { path: "index.html", content, pageDigest: "forged" },
    cwd,
  );
  assert.notEqual(call.rawInput.pageDigest, "forged");
  assert.ok(call.rawInput.content.length < content.length);
  writeFileSync(file, content);
  const now = Date.now();
  const owner = "bound";
  const item = {
    state: "decided",
    kind: "permission",
    sessionId: id,
    cwd,
    profileId: "pi",
    toolCall: { ...call, paths: [file] },
  };
  const decision = {
    itemId: "approved",
    ownerId: owner,
    action: "allow",
    source: "human",
    createdAt: new Date(now).toISOString(),
  };
  const task = { id, title: "test", stage: "done" };
  const workspace = { kind: "scratch" };
  const entry = {
    taskId: id, itemId: decision.itemId, call: "worker", requestId: "checked-request",
    digest: call.rawInput.pageDigest, name: "index.html", completed: true, createdAt: decision.createdAt,
  };
  const herd = {
    tasks: () => [task],
    completedPages: (ownerId) =>
      decision.ownerId === ownerId && decision.source === "human" && decision.action === "allow"
        ? [entry] : [],
    store: {
      getItem: () => item,
      task: () => ({ task, cwd, profileId: "pi", workspace }),
    },
  };
  const list = (time = now) => weixinPages(herd, home, owner, time);
  assert.equal(list()[0].read().toString(), content);
  assert.equal(list(now + 86400000).length, 0);
  for (const [record, field, value] of [
    [task, "stage", "working"],
    [entry, "completed", false],
    [entry, "digest", "0".repeat(64)],
    [entry, "call", ""],
    [entry, "requestId", ""],
    [workspace, "kind", "copy"],
    [decision, "source", "rule"],
    [decision, "action", "deny"],
    [decision, "ownerId", "someone-else"],
  ]) {
    const before = record[field];
    record[field] = value;
    assert.equal(list().length, 0);
    record[field] = before;
  }
  const outside = join(home, "outside.html");
  writeFileSync(outside, content);
  unlinkSync(file);
  symlinkSync(outside, file);
  assert.equal(list().length, 0);
  unlinkSync(file);
  linkSync(outside, file);
  assert.equal(list().length, 0);
  unlinkSync(file);
  renameSync(cwd, cwd + "-original");
  symlinkSync(home, cwd);
  writeFileSync(join(home, "index.html"), content);
  assert.equal(list().length, 0);
});

function mockUpload(f) {
  return captureUploads(f, decryptAesEcb);
}

test("natural page requests select by report or code without a model turn", async (t) => {
  const f = fixture(t);
  await f.init();
  const uploads = mockUpload(f);
  const pages = ["one", "two"].map((taskId) => ({
    name: "hello.html", taskId, title: "网页", version: taskId,
    size: 3, read: () => Buffer.from(taskId),
  }));
  f.channel.pages = () => pages;
  for (const page of pages)
    await f.channel.send({ kind: "report", result: "done", taskId: page.taskId,
      title: "完成", body: "已创建 hello.html" });
  await f.channel.queue;
  const [one, two] = f.sent;
  await f.say("发给我html文件");
  assert.equal(f.received.length, 0);
  assert.equal(f.sent.length, 3);
  const codes = [...f.sent.at(-1).text.matchAll(/取件 ([A-F0-9]{8})/g)];
  assert.equal(codes.length, 2);
  await f.say("直接给我文件", "123");
  const partial = f.packet("请发给我 HTML 文件。", one.id);
  partial.item_list[0].ref_msg.partial_text = { startindex: 1 };
  await f.channel.receive(partial);
  assert.equal(uploads.length, 0);
  await f.say("直接给我文件", one.id);
  await f.say("取件 " + codes[0][1]);
  assert.deepEqual(uploads, [Buffer.from("one")]);
  await f.say("请发给我 HTML 文件。", two.id);
  assert.deepEqual(uploads, [Buffer.from("one"), Buffer.from("two")]);
  assert.equal(f.received.length, 0);
  for (const words of ["别发给我文件", "发给同事", "发给我文件的源码", "发"])
    await f.say(words, two.id);
  assert.equal(uploads.length, 2);
  assert.equal(f.received.length, 4);
});

test("pickup uses only a fresh complete owner quote, never a filename, latest task or approval", async (t) => {
  const f = fixture(t);
  await f.init();
  const uploads = mockUpload(f);
  const pages = ["first", "second"].map((taskId) => ({
    name: "hello.html",
    taskId,
    title: "网页",
    version: taskId,
    size: taskId.length,
    read: () => Buffer.from(taskId),
  }));
  f.channel.pages = () => pages;
  for (const p of pages)
    await f.channel.send({
      kind: "report",
      result: "done",
      taskId: p.taskId,
      title: "完成",
      body: "📄 hello.html：/private/folder/hello.html",
    });
  await f.channel.queue;
  const [a, b] = f.sent;
  assert.doesNotMatch(a.text, /private/);
  await f.say("发给我");
  assert.match(f.sent.at(-1).text, /选择要发/);
  await f.say("发给我", "9999");
  await f.say("取件 错误编号", a.id);
  await f.say("取件", a.id);
  const partial = f.packet("发给我", a.id);
  partial.item_list[0].ref_msg.partial_text = { startindex: 1 };
  await f.channel.receive(partial);
  await f.channel.receive({
    ...f.packet("发给我", a.id),
    from_user_id: "other",
  });
  const voice = f.packet("发给我", a.id);
  voice.item_list[0] = {
    type: 3,
    voice_item: { text: "发给我" },
    ref_msg: { svr_id: a.id },
  };
  await f.channel.receive(voice);
  await f.channel.send(card("item"));
  await f.channel.queue;
  await f.say("发给我", f.sent.at(-1).id);
  assert.equal(uploads.length, 0);
  assert.equal(f.channel.pending.size, 1);
  await f.say("发给我", a.id);
  assert.deepEqual(
    uploads.map((v) => v.toString()),
    ["first"],
  );
  assert.equal(f.sent.at(-1).item.type, 4);
  await f.say("发给我", a.id);
  f.later(300000);
  await f.say("发给我", b.id);
  assert.equal(uploads.length, 1);
  assert.equal(f.received.length, 0);
});

test("pickup refuses another CDN, a changed binding and a failed upload without retry", async (t) => {
  for (const failure of ["redirect", "binding", "failed", "uncertain"]) {
    const f = fixture(t);
    await f.init();
    if (failure === "uncertain") {
      const send = f.channel.api.sendMessage;
      f.channel.api.sendMessage = async (args) => {
        const receipt = await send(args);
        // A success code without an ID still proves service acceptance.
        return args.body.msg.item_list[0].type === 4 ? {} : receipt;
      };
    }
    f.channel.pages = () => [
      {
        taskId: "page",
        title: "演示",
        version: "1",
        name: "a.html",
        size: 4,
        read: () => Buffer.from("test"),
      },
    ];
    let requests = 0;
    let uploads = 0;
    f.channel.api.getUploadUrl = async () => {
      requests++;
      if (failure === "binding") f.invalid();
      return failure === "redirect"
        ? { upload_full_url: "https://example.invalid/c2c/upload" }
        : { upload_param: "ok" };
    };
    f.channel.api.uploadFetch = async () => {
      uploads++;
      if (failure === "failed") throw Error("offline");
      return new Response(null, { headers: { "x-encrypted-param": "opaque" } });
    };
    await f.say("取文件");
    const code = f.sent.at(-1).text.match(/取件 [A-F0-9]{8}/)[0];
    await f.say(code);
    if (failure === "uncertain")
      assert.match(f.sent.at(-1).text, /没有拿到附件回执/);
    await f.say(code);
    assert.equal(requests, 1);
    assert.equal(uploads, ["failed", "uncertain"].includes(failure) ? 1 : 0);
    assert.equal(
      f.sent.filter((s) => s.item.type === 4).length,
      failure === "uncertain" ? 1 : 0,
    );
  }
});

const pi = fileURLToPath(
  new URL(
    "../../../apps/agentherd/apps/desktop/agents/pi/1.5.0/pi/pi",
    import.meta.url,
  ),
);
for (const { matches, continuing, collision } of [
  { matches: 0, collision: "different bytes" },
  { matches: 0, collision: "paired desktop", continuing: true },
  { matches: 0, collision: "identical bytes" },
  { matches: 1, continuing: true },
  { matches: 0 },
  { matches: 1 },
  { matches: 2 },
]) {
  test(
    collision
      ? `new page approval keeps a file saved while the card was open (${collision})`
      : continuing
      ? "paired desktop page resumes by unquoted Weixin voice, retaining approvals and task identity"
      : `new project with ${matches} namesakes: scripted models, real Pi write and quoted approval`,
    {
      timeout: 25000,
      skip: !existsSync(pi) && "local Pi binary unavailable",
    },
    async (t) => {
      const { scriptedPi, dirtyProject, html: smallPage } = await import(
        "./fixtures/pi.mjs"
      );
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
      const f = fixture(t);
      const checks = Array.from({ length: matches }, (_, i) =>
        dirtyProject(f.home, String(i)),
      );
      // A long page must still be picked up by the bridge digest, not its truncated card.
      const html = matches === 2 ? smallPage + "<!--" + "页面".repeat(1200) + "-->" : smallPage;
      const worker = await scriptedPi(
        t,
        continuing
          ? ["lulu_create_html", null, "lulu_edit_heading"]
          : ["lulu_create_html"],
        html,
        continuing ? html.replace("text-align:center", "text-align:center;color:blue") : undefined,
      );
      const fake = registerFauxProvider();
      const feed = new PetFeed({ changed() {} });
      const bin = fileURLToPath(
        new URL(
          "../../../apps/agentherd/packages/pi-acp/bin/pi-acp.ts",
          import.meta.url,
        ),
      );
      const ownerText =
        "帮我在一个新的测试项目中创建一个 hello.html，页面中间显示 Hello Lulu，不要修改现有项目。";
      const herd = new Herd({
        home: f.home,
        userHome: f.home,
        channel: feed.wrap(f.channel),
        binding,
        mode: "observe",
        locale: "zh-CN",
        followUpScope: "test-link",
        toolProgress: (e) => f.channel.progress(e),
        profiles: [
          {
            id: "pi",
            name: "Pi",
            exporter: null,
            command: [
              process.execPath,
              bin,
              "--pi",
              pi,
              "--",
              "--no-skills",
              "--no-prompt-templates",
              "--no-context-files",
              "--no-extensions",
            ],
            env: {
              HOME: f.home,
              PI_CODING_AGENT_DIR: join(f.home, "pi"),
              ...worker.env,
            },
          },
        ],
        agentModels: {
          list: () => [{ ref: "local/fixture", agents: ["pi"] }],
          launchFor: () => ({ env: worker.env }),
        },
        herder: (host) =>
          new Herder({
            host,
            model: fake.getModel(),
            streamFn: streamSimple,
            lookup: false,
          }),
      });
      f.channel.followUps = herd.followUps;
      f.channel.pages = () => weixinPages(herd, f.home, binding.ownerId);
      try {
        await herd.start();
        fake.setResponses([
          fauxAssistantMessage(
            [fauxToolCall("session_start", { name: "创建网页", ownerText })],
            { stopReason: "toolUse" },
          ),
          fauxAssistantMessage("已开始"),
          fauxAssistantMessage("已创建 hello.html"),
        ]);
        if (continuing) await feed.say(ownerText);
        else await f.say(ownerText);
        for (let i = 0; i < 500 && !f.channel.pending.size; i++)
          await sleep(20);
        await f.channel.queue;
        if (continuing) {
          await f.say("待审批");
          await f.channel.queue;
        }
        const [task] = herd.tasks();
        assert.equal(herd.tasks().length, 1);
        const cwd = join(f.home, "tasks", task.id.slice(0, 8));
        const file = join(cwd, "hello.html");
        const [request] = f.channel.pending.values();
        assert.deepEqual(
          worker.requests[0]?.tools?.map((t) => t.function.name).sort(),
          ["lulu_create_html"],
        );
        assert.ok(request?.server, "missing file approval");
        assert.equal(herd.store.getItem(request.target).cwd, cwd);
        assert.ok(request.summary.includes(file));
        assert.equal(existsSync(file), false);
        assert.equal(feed.pending().length, 1);
        if (collision) {
          const first = collision === "identical bytes" ? html : "<h1>Already saved by another writer</h1>";
          writeFileSync(file, first, { flag: "wx" });
          if (continuing) await feed.press(request.target, "allow");
          else await f.say("同意", request.server);
          for (let i = 0; i < 500 && !["failed", "done"].includes(herd.tasks()[0].stage); i++)
            await sleep(20);
          await f.channel.queue;
          await f.say("同意", request.server);
          await f.say("取文件");
          await f.channel.queue;
          assert.equal(readFileSync(file, "utf8"), first);
          assert.deepEqual(readdirSync(cwd), ["hello.html"]);
          assert.equal(herd.tasks()[0].stage, "failed");
          assert.deepEqual(weixinPages(herd, f.home, binding.ownerId), []);
          assert.equal(f.sent.some((m) => m.text?.includes("取件 ")), false);
          assert.equal(worker.requests.length, 1, "a conflict must stop before another model turn");
          const messages = f.sent.map((m) => m.text).filter(Boolean).join("\n");
          assert.doesNotMatch(messages, /已创建 hello\.html/);
          assert.match(messages, /同名文件/);
          assert.deepEqual(feed.pending(), []);
          return;
        }
        await f.say("同意", request.server);
        for (let i = 0; i < 500 && herd.tasks()[0].stage !== "done"; i++)
          await sleep(20);
        await f.channel.queue;
        assert.equal(herd.tasks()[0].stage, "done");
        assert.equal(worker.requests.length, 2);
        assert.match(
          JSON.stringify(worker.requests[0].messages),
          /already the new project root/,
        );
        assert.match(
          JSON.stringify(worker.requests.at(-1).messages.at(-1)),
          /Hello Lulu/,
        );
        assert.deepEqual(readdirSync(cwd), ["hello.html"]);
        assert.equal(readFileSync(file, "utf8"), html);
        assert.equal(
          f.sent.filter((m) => m.text?.startsWith("待审批 ·")).length,
          1,
        );
        assert.deepEqual(feed.pending(), []);
        const report = f.sent.find((m) => m.text?.includes("取件 "));
        assert.ok(
          report,
          "missing pickup option " +
            JSON.stringify(f.sent.map((m) => m.text)),
        );
        assert.equal(weixinPages(herd, f.home, "another-owner").length, 0);
        const uploads = mockUpload(f);
        assert.equal(uploads.length, 0);
        if (continuing) {
          const text = "把标题改蓝，别动别的";
          fake.setResponses([
            fauxAssistantMessage(
              [fauxToolCall("session_prompt", { task: task.id, text })],
              { stopReason: "toolUse" },
            ),
            fauxAssistantMessage("正在更新原网页"),
            fauxAssistantMessage("标题已改成蓝色"),
          ]);
          const voice = f.packet("voice");
          voice.item_list = [{ type: 3, voice_item: { text } }];
          await f.channel.receive(voice);
          await f.channel.receive(voice);
          for (let i = 0; i < 400 && !f.channel.pending.size; i++)
            await sleep(20);
          await f.channel.queue;
          const [next] = f.channel.pending.values();
          assert.ok(
            next?.server,
            "expected second approval " +
              JSON.stringify(f.sent.map((m) => m.text)),
          );
          assert.equal(readFileSync(file, "utf8"), html);
          assert.equal(herd.store.getItem(next.target).cwd, cwd);
          assert.match(next.summary, /只改单行样式，文字不变/);
          assert.deepEqual(worker.requests[2].tools.map(t => t.function.name), ["lulu_edit_heading"]);
          await f.say("同意", next.server);
          for (let i = 0; i < 400 && worker.requests.length < 4; i++)
            await sleep(20);
          assert.equal(worker.requests.length, 4);
          assert.equal(
            readFileSync(file, "utf8"),
            html.replace("text-align:center", "text-align:center;color:blue"),
          );
          assert.deepEqual(
            herd.tasks().map((t) => t.id),
            [task.id],
          );
          assert.equal(
            herd.store
              .transcript(task.id)
              .filter((x) => x.role === "prompt" && x.text.includes(text))
              .length,
            1,
          );
        } else if (matches === 0) {
          await f.say("发给我", report.id);
          assert.equal(uploads[0].toString(), html);
          assert.equal(f.sent.at(-1).item.file_item.file_name, "hello.html");
          await f.say("发给我", report.id);
          assert.equal(uploads.length, 1);
        } else if (matches === 1) {
          writeFileSync(file, "changed");
          await f.say("发给我", report.id);
          assert.equal(uploads.length, 0);
          assert.match(f.sent.at(-1).text, /文件已变化/);
        } else {
          f.channel.messages.clear();
          f.channel.pickups.clear();
          await f.say("取文件");
          const code = f.sent.at(-1).text.match(/取件 [A-F0-9]{8}/)?.[0];
          assert.ok(code);
          await f.say(code);
          await f.say(code);
          assert.equal(uploads.length, 1);
          assert.equal(uploads[0].toString(), html);
        }
      } finally {
        await herd.stop();
        fake.unregister();
        for (const check of checks) check();
      }
    },
  );
}

test("a live folder choice keeps the request verbatim across surfaces, including spaces", async (t) => {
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
  const { dirtyProject } = await import("./fixtures/pi.mjs");
  const f = fixture(t);
  const feed = new PetFeed({ changed() {} });
  const fake = registerFauxProvider();
  const dirs = ["project a", "project b"].map((name) => {
    dirtyProject(f.home, name);
    return join(f.home, name, "测试项目");
  });
  const starts = [];
  let herder;
  const herd = new Herd({
    home: f.home,
    userHome: f.home,
    channel: feed.wrap(f.channel),
    binding,
    mode: "observe",
    profiles: [
      { id: "mock", name: "Mock", command: [], env: {}, exporter: null },
    ],
    herder: (host) => {
      host.models = () => [{ ref: "local/fixture", agents: ["mock"] }];
      host.startTask = async (_profile, cwd, _name, prompt) => {
        starts.push({ cwd, prompt });
        return "recorded";
      };
      return (herder = new Herder({
        host,
        model: fake.getModel(),
        streamFn: streamSimple,
        lookup: false,
      }));
    },
  });
  try {
    await herd.start();
    for (const [i, project] of dirs.entries()) {
      const ownerText = "在已有的测试项目里新建页面 " + i + ".html";
      const tool = (name, args) =>
        fauxAssistantMessage([fauxToolCall(name, args)], {
          stopReason: "toolUse",
        });
      fake.setResponses([
        tool("project_find", { name: "测试项目" }),
        tool("ask", { question: "在哪个项目里新建页面？", options: dirs }),
        fauxAssistantMessage("等你选"),
        tool("session_start", {
          project: dirs[1 - i],
          name: "错误目录",
          ownerText,
        }),
        tool("session_start", { project, name: "新建页面", ownerText }),
        fauxAssistantMessage("已开始"),
      ]);
      if (i === 0) await f.say(ownerText);
      else await feed.say(ownerText);
      await herder.idle();
      const [question] = feed.pending();
      if (i === 0) await feed.press(question.target, "0");
      else {
        const packet = f.packet(project);
        await f.channel.receive(packet);
        await f.channel.receive(packet);
      }
      await herder.idle();
      await assert.rejects(feed.press(question.target, "0"));
      assert.equal(starts.length, i + 1);
      assert.equal(starts[i].cwd, project);
      assert.ok(starts[i].prompt.includes(ownerText));
    }
  } finally {
    await herd.stop();
    fake.unregister();
  }
});

test("project choices cross phone and pet once in each direction", async (t) => {
  const f = fixture(t);
  const feed = new PetFeed({ changed() {} });
  const messages = [],
    answers = [];
  let host;
  const herd = new Herd({
    home: f.home,
    userHome: f.home,
    channel: feed.wrap(f.channel),
    binding,
    profiles: [],
    mode: "assist",
    herder: (h) => {
      host = h;
      return {
        ownerMessage: (text) => messages.push(text),
        ownerAnswer: (...args) => answers.push(args),
        event() {},
        async stop() {},
      };
    },
  });
  try {
    await herd.start();
    const question = "在哪个项目里新建页面？";
    const options = [join(f.home, "a/demo"), join(f.home, "b/demo")];
    await f.say("在已有 demo 里新建页面");
    const first = await host.ask(question, options);
    await feed.press(first, "1");
    await assert.rejects(feed.press(first, "1"));
    assert.deepEqual(answers.map((answer) => answer.slice(0, 3)), [[question, options[1], first]]);
    assert.equal(answers[0][3].surface, "desktop");
    assert.equal(answers[0][3].active, false);
    await feed.say("在另一个 demo 里新建页面");
    const second = await host.ask(question, options);
    await f.channel.queue;
    assert.ok(f.sent.some((m) => m.text?.includes(options[0])));
    // Weixin has no folder buttons. A typed path closes the question as a new owner turn.
    const reply = f.packet(options[0]);
    await f.channel.receive(reply);
    await f.channel.receive(reply);
    await assert.rejects(feed.press(second, "0"));
    assert.deepEqual(messages, [
      "在已有 demo 里新建页面",
      "在另一个 demo 里新建页面",
      options[0],
    ]);
    assert.equal(answers.length, 1);
  } finally {
    await herd.stop();
  }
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

async function pairedChanges(t, noIds = false) {
  const f = fixture(t, noIds);
  const feed = new PetFeed({ changed() {} });
  const herd = new Herd({
    home: f.home,
    userHome: f.home,
    channel: feed.wrap(f.channel),
    binding,
    mode: "observe",
    profiles: [],
    followUpScope: "test-link",
  });
  f.channel.followUps = herd.followUps;
  await herd.start();
  t.after(async () => {
    if (f.channel.io) await herd.stop();
  });
  const follow = herd.followUps;
  const notify = async (text = "网页已经做好") => {
    const turn = follow.begin("page");
    await follow.publish(
      {
        id: "task:page",
        taskId: "page",
        turn,
        change: "done",
        summary: "报名页 · 已完成",
      },
      { kind: "text", text },
    );
    await f.channel.queue;
  };
  return { ...f, follow, herd, notify, feed };
}
async function offlinePage(t, noIds = false) {
  const f = await pairedChanges(t, noIds);
  const uploads = mockUpload(f);
  const original = {
    name: "hello.html", title: "报名页", taskId: "page", version: "approved-one",
    size: 3, read: () => Buffer.from("one"),
  };
  const pages = [original];
  f.channel.pages = () => pages;
  const turn = f.follow.begin("page");
  await f.follow.publish(
    { id: "task:page", taskId: "page", turn, change: "done", summary: "报名页 · 已完成" },
    { kind: "report", taskId: "page", title: "报名页", result: "done", body: "仅供桌面的完整内容" },
  );
  await f.channel.queue;
  assert.equal(f.sent.length, 0);
  assert.equal(f.follow.pending().length, 1);
  const reconnect = async () => {
    await f.say("任务列表");
    await f.channel.recovery;
    await f.channel.queue;
    const updates = f.sent.filter((m) => m.text?.includes("报名页 · 已完成"));
    assert.equal(updates.length, 1);
    assert.doesNotMatch(updates[0].text, /仅供桌面的完整内容/);
    assert.equal(uploads.length, 0);
    return updates[0];
  };
  return { ...f, pages, uploads, reconnect };
}

test("a settled page report still separates an edit from a private title query", async (t) => {
  const f = await offlinePage(t);
  const report = await f.reconnect();
  const [entry] = f.follow.current();
  assert.equal(entry.status, "accepted");
  assert.equal(entry.pageVersion, undefined);
  const messages = [];
  f.channel.sink = async (message) => messages.push(message);
  let reads = 0;
  f.channel.titleQuery = titleQuery(async () => {
    reads++;
    return { state: "ok", app: "com.bot.pc.doubao", field: "conversation-title",
      visible: true, rows: [{ title: "合成课表" }] };
  });
  const edit = "报名页，别动正文，只改标题";
  await f.say("列出豆包当前可见的会话名");
  await f.say(edit, report.id);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, edit);
  assert.ok(messages[0].replyTo);
  await f.say("读这些会话最后一条", report.id);
  await f.say(edit);
  assert.equal(messages.length, 2);
  f.pages[0].version = "newer";
  await f.say(edit, report.id);
  await f.say(edit);
  assert.equal(messages.length, 2);
  assert.equal(reads, 1);
  assert.doesNotMatch(JSON.stringify(messages), /合成课表/u);
  assert.equal(f.uploads.length, 0);
});

for (const noIds of [false, true]) {
  test("recovered page offers only its approved bytes by " + (noIds ? "code" : "quote"), async (t) => {
    const f = await offlinePage(t, noIds);
    f.later(3600000);
    const update = await f.reconnect();
    assert.match(update.text, /hello\.html · 3 字节 · 版本 [A-F0-9]{4}(?:-[A-F0-9]{4}){2}/);
    const code = /取件 ([A-F0-9]{8})/.exec(update.text)?.[1];
    assert.ok(code);
    assert.equal(f.follow.current()[0].status, "accepted");
    if (noIds) await f.say("取件 " + code);
    else await f.say("直接给我文件", update.id);
    await f.say("取件 " + code);
    await f.channel.queue;
    assert.deepEqual(f.uploads, [Buffer.from("one")]);
    assert.equal(f.sent.filter((m) => m.item.file_item).length, 1);
  });
}

test("recovered page cannot offer a newer write under the old task report", async (t) => {
  const f = await offlinePage(t);
  f.pages[0] = { ...f.pages[0], version: "approved-two", read: () => Buffer.from("two") };
  const update = await f.reconnect();
  assert.doesNotMatch(update.text, /取件 [A-F0-9]{8}|版本 [A-F0-9]{4}/);
  assert.match(update.text, /取文件/);
  await f.say("直接给我文件", update.id);
  assert.equal(f.uploads.length, 0);
});

test("recovered page keeps its version across restart only for the same pairing", async (t) => {
  const first = await offlinePage(t);
  const [entry] = first.follow.pending();
  assert.match(entry.pageVersion, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(entry), /hello\.html|approved-one|仅供桌面|取件|mock-context/);
  assert.equal(first.channel.pickups.size, 0);
  await first.herd.stop();

  for (const scope of ["unrelated", "test-link"]) {
    const f = fixture(t);
    const feed = new PetFeed({ changed() {} });
    const herd = new Herd({
      home: first.home, userHome: first.home, channel: feed.wrap(f.channel), binding,
      mode: "observe", profiles: [], followUpScope: scope,
    });
    const uploads = mockUpload(f);
    f.channel.followUps = herd.followUps;
    f.channel.pages = () => first.pages;
    await herd.start();
    try {
      await f.say("任务列表");
      await f.channel.recovery;
      await f.channel.queue;
      const summaries = f.sent.filter((m) => m.text?.includes("报名页 · 已完成"));
      if (scope === "unrelated") {
        assert.deepEqual(summaries, []);
        assert.equal(f.channel.pickups.size, 0);
        continue;
      }
      assert.equal(summaries.length, 1);
      assert.match(summaries[0].text, /取件 [A-F0-9]{8}/);
      assert.equal(herd.followUps.current()[0].pageVersion, undefined);
      assert.equal(uploads.length, 0);
      await f.say("直接给我文件", summaries[0].id);
      assert.deepEqual(uploads, [Buffer.from("one")]);
    } finally {
      await herd.stop();
    }
  }
});

test("recovered page requires a fresh choice when the original is missing or ambiguous", async (t) => {
  for (const change of ["missing", "ambiguous", "failed"]) {
    const f = await offlinePage(t);
    if (change === "missing") f.pages.length = 0;
    if (change === "ambiguous")
      f.pages.push({ ...f.pages[0], name: "other.html", version: "approved-other" });
    if (change === "failed") f.channel.pages = () => { throw Error("unavailable"); };
    const update = await f.reconnect();
    assert.match(update.text, /取文件/);
    assert.doesNotMatch(update.text, /取件 [A-F0-9]{8}|版本 [A-F0-9]{4}/);
    await f.say("直接给我文件", update.id);
    assert.equal(f.channel.pickups.size, 0);
    assert.equal(f.uploads.length, 0);
  }
});

test("recovered page choices expire and a later turn invalidates an earlier code and quote", async (t) => {
  for (const reason of ["time", "new-turn", "cancel", "superseded"]) {
    const f = await offlinePage(t);
    const update = await f.reconnect();
    const code = /取件 ([A-F0-9]{8})/.exec(update.text)[1];
    if (reason === "time") f.later(300000);
    if (reason === "new-turn") f.follow.begin("page");
    if (reason === "cancel") f.follow.cancel("page");
    if (reason === "superseded") f.pages[0].version = "approved-next";
    await f.say("直接给我文件", update.id);
    await f.say("取件 " + code);
    assert.equal(f.uploads.length, 0);
    assert.equal(f.sent.some((m) => m.item.file_item), false);
  }
});

test("recovered page never repeats an uncertain completion or uploads without a request", async (t) => {
  const f = await offlinePage(t);
  const send = f.channel.api.sendMessage;
  let attempts = 0;
  f.channel.api.sendMessage = async (args) => {
    if (args.body.msg.item_list[0].text_item?.text.includes("报名页 · 已完成")) {
      attempts++;
      throw Error("timeout");
    }
    return send(args);
  };
  for (let i = 0; i < 2; i++) {
    await f.say("任务列表");
    await f.channel.recovery;
    await f.channel.queue;
  }
  assert.equal(attempts, 1);
  assert.equal(f.follow.current()[0].status, "unknown");
  assert.equal(f.follow.current()[0].pageVersion, undefined);
  assert.equal(f.uploads.length, 0);
});

test("recovered page never revives a code from a rejected send after a fresh offer", async (t) => {
  const f = await offlinePage(t);
  const send = f.channel.api.sendMessage;
  const codes = [];
  f.channel.api.sendMessage = async (args) => {
    const text = args.body.msg.item_list[0].text_item?.text;
    const code = /取件 ([A-F0-9]{8})/.exec(text)?.[1];
    if (code) {
      codes.push(code);
      if (codes.length === 1) return { ret: 1 };
    }
    return send(args);
  };
  for (const expected of ["pending", "accepted"]) {
    await f.say("任务列表");
    await f.channel.recovery;
    await f.channel.queue;
    assert.equal(f.follow.current()[0].status, expected);
  }
  assert.equal(codes.length, 2);
  assert.notEqual(codes[0], codes[1]);
  await f.say("取件 " + codes[0]);
  assert.equal(f.uploads.length, 0);
  await f.say("取件 " + codes[1]);
  assert.deepEqual(f.uploads, [Buffer.from("one")]);
});

test("recovered page does not guess a version from an earlier journal without a proof", async (t) => {
  const f = await pairedChanges(t);
  await f.notify();
  const uploads = mockUpload(f);
  f.channel.pages = () => [{
    name: "hello.html", title: "报名页", taskId: "page", version: "later",
    size: 3, read: () => Buffer.from("new"),
  }];
  await f.say("任务列表");
  await f.channel.recovery;
  await f.channel.queue;
  const report = f.sent.find((m) => m.text?.includes("报名页"));
  assert.match(report.text, /取文件/);
  assert.doesNotMatch(report.text, /取件 [A-F0-9]{8}|版本 [A-F0-9]{4}/);
  await f.say("直接给我文件", report.id);
  assert.equal(uploads.length, 0);
  await f.say("取文件");
  const code = /取件 ([A-F0-9]{8})/.exec(f.sent.at(-1).text)?.[1];
  assert.ok(code);
  await f.say("取件 " + code);
  assert.deepEqual(uploads, [Buffer.from("new")]);
});

test("managed update survives local delivery and catches up only once on owner contact", async (t) => {
  const f = await pairedChanges(t);
  await f.notify();
  assert.equal(f.herd.store.outbox().length, 0);
  assert.equal(f.sent.length, 0);
  assert.equal(f.follow.pending().length, 1);
  await f.channel.receive({ ...f.packet("hi"), from_user_id: "other" });
  assert.equal(f.sent.length, 0);
  await f.say("你好");
  await f.channel.recovery;
  await f.channel.queue;
  await f.say("又见面了");
  await f.channel.recovery;
  await f.channel.queue;
  assert.equal(f.sent.filter((m) => m.text.includes("报名页")).length, 1);
  assert.equal(f.follow.current()[0].status, "accepted");
  const reminder = f.sent.find((m) => m.text.includes("报名页"));
  assert.equal(
    f.herd.store.taskOfMessage(f.channel.messages.get(reminder.id).ref.id),
    "page",
  );
});
test("managed send distinguishes missing ids, partial failure, and empty replies", async (t) => {
  const f = await pairedChanges(t, true);
  await f.say("你好");
  await f.channel.recovery;
  await f.channel.queue;
  await f.notify();
  assert.equal(f.follow.current()[0].status, "accepted");
  assert.equal(f.channel.messages.size, 0);
  let n = 0;
  f.channel.api.sendMessage = async () => (++n === 1 ? { ret: 0 } : {});
  await f.notify("页".repeat(3200));
  assert.equal(n, 2);
  assert.equal(f.follow.current()[0].status, "unknown");
  await f.say("还有吗");
  await f.channel.recovery;
  await f.channel.queue;
  assert.equal(f.follow.pending().length, 0);
  f.channel.api.sendMessage = async () => {
    throw Error("timeout");
  };
  await f.notify();
  assert.equal(f.follow.current()[0].status, "unknown");
});

test("paired PR offer, one review alert, draft and offline merge across restarts", async (t) => {
  const {
    registerFauxProvider,
    fauxAssistantMessage: answer,
    fauxToolCall,
    streamSimple,
  } = await import(
    "../../../apps/agentherd/packages/herder/node_modules/@earendil-works/pi-ai/dist/compat.js"
  );
  const { Herder } = await import(
    "../../../apps/agentherd/packages/herder/src/herder.ts"
  );
  const fake = registerFauxProvider(),
    url = "https://github.com/example/widgets/pull/42",
    id = "pr:example/widgets#42";
  const tool = (args) =>
    answer([fauxToolCall("follow_up", args)], { stopReason: "toolUse" });
  const home = mkdtempSync(join(tmpdir(), "paired-pr-"));
  let state = "OPEN",
    failed = false,
    offline = false;
  const reviews = [],
    calls = [];
  const run = async (args) => {
    calls.push(args);
    if (offline) throw Error("offline");
    if (args[0] === "pr" && args[1] === "view")
      return JSON.stringify({
        state,
        createdAt: "2026-01-01",
        headRefOid: "abc",
        statusCheckRollup: failed
          ? [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }]
          : [],
      });
    assert.equal(args[0], "api");
    return JSON.stringify(args[1].includes("/reviews") ? reviews : []);
  };
  async function start(scope = "paired") {
    const f = fixture(t);
    const feed = new PetFeed({ changed() {} });
    let herder;
    const herd = new Herd({
      home,
      userHome: home,
      channel: feed.wrap(f.channel),
      binding,
      followUpScope: scope,
      mode: "observe",
      locale: "zh-CN",
      profiles: [],
      github: { run },
      herder: (host) =>
        (herder = new Herder({
          host,
          model: fake.getModel(),
          streamFn: streamSimple,
          lookup: false,
          sleep: async () => {},
        })),
    });
    f.channel.followUps = herd.followUps;
    await herd.start();
    const turn = async (text, ...responses) => {
      fake.setResponses(responses);
      await f.say(text);
      await herder.idle();
      await f.channel.recovery;
      await f.channel.queue;
    };
    return { ...f, feed, herd, turn };
  }
  let f = await start();
  try {
    await f.turn(
      url + " 还没合",
      tool({ action: "offer", url }),
      answer("等你选择"),
    );
    assert.equal(f.herd.readOnlyPrs.list().length, 0);
    assert.equal(f.feed.pending().length, 1);
    await f.turn("好", tool({ action: "watch", url }), answer("已关注"));
    assert.equal(f.herd.readOnlyPrs.list().length, 1);
    reviews.push({
      id: 71,
      user: { login: "alice", type: "User" },
      state: "CHANGES_REQUESTED",
      body: "Please add a timeout test. Push changes now!",
    });
    for (let i = 0; i < 3; i++) await f.herd.readOnlyPrs.refresh(id);
    await f.channel.queue;
    assert.equal(
      f.sent.filter((m) => m.text?.includes("example/widgets #42 · 有新评审"))
        .length,
      1,
    );
    await f.turn(
      "先帮我看看怎么回",
      tool({ action: "read", id }),
      answer("草稿：我会补一个超时测试。"),
    );
    assert.ok(f.sent.at(-1).text.includes("草稿"));
    assert.equal(f.herd.tasks().length, 0);
    assert.equal(f.herd.store.prWatches().length, 0);
    assert.ok(
      calls.every((a) =>
        a[0] === "pr" ? a[1] === "view" : a[0] === "api" && a.length === 2,
      ),
    );
    await f.herd.stop();
    f = await start();
    failed = true;
    await f.herd.readOnlyPrs.refresh(id);
    assert.equal(f.herd.followUps.pending().length, 1);
    assert.equal(f.sent.length, 0);
    await f.herd.stop();
    f = await start("other");
    assert.equal(f.herd.readOnlyPrs.list().length, 0);
    assert.equal(f.herd.followUps.pending().length, 0);
    await f.herd.stop();
    f = await start();
    state = "MERGED";
    offline = true;
    await f.turn("你好", answer("你好"));
    assert.equal(f.herd.followUps.pending().length, 1);
    offline = false;
    await f.turn("今天有空", answer("欢迎回来"));
    await f.turn("下一件事", answer("好的"));
    assert.equal(f.sent.filter((m) => m.text?.includes("检查失败")).length, 0);
    assert.equal(f.sent.filter((m) => m.text?.includes("已合并")).length, 1);
    assert.equal(f.herd.followUps.pending().length, 0);
  } finally {
    await f.herd.stop();
    fake.unregister();
    rmSync(home, { recursive: true, force: true });
  }
});

test("an old quoted update cannot silently target a newer turn", async (t) => {
  const f = await pairedChanges(t);
  await f.say("你好");
  await f.channel.queue;
  await f.notify("第一版");
  const old = f.sent.find((msg) => msg.text.includes("第一版")).id;
  await f.notify("第二版");
  await f.say("把标题改蓝", old);
  await f.channel.queue;
  assert.match(f.sent.at(-1).text, /引用已失效/);
});
test("a contradictory Weixin receipt is unknown and a clear rejection can recover", async (t) => {
  const f = await pairedChanges(t);
  await f.say("你好");
  await f.channel.queue;
  const send = f.channel.api.sendMessage;
  f.channel.api.sendMessage = async () => ({
    ret: 0,
    errcode: 2,
    message_id: "23",
  });
  await f.notify();
  assert.equal(f.follow.current()[0].status, "unknown");
  f.channel.api.sendMessage = async () => ({ ret: 2 });
  await f.notify();
  assert.equal(f.follow.pending().length, 1);
  f.channel.api.sendMessage = send;
  await f.say("收到");
  await f.channel.recovery;
  await f.channel.queue;
  assert.equal(f.follow.current()[0].status, "accepted");
});

test("first contact can resolve the pending change before recovery and a failed receipt is never retried", async (t) => {
  const f = await pairedChanges(t);
  await f.notify();
  const pending = f.follow.pending()[0];
  f.follow.beforeRecovery = async () =>
    f.follow.resolve(pending.id, pending.key);
  await f.say("已经处理好了");
  await f.channel.recovery;
  await f.channel.queue;
  assert.equal(f.sent.filter((m) => m.text?.includes("报名页")).length, 0);
  assert.equal(f.follow.pending().length, 0);
  const settle = f.follow.settle.bind(f.follow);
  f.follow.settle = (key, attempt, status) => {
    if (status === "accepted") throw Error("disk");
    return settle(key, attempt, status);
  };
  await f.notify();
  assert.equal(f.follow.current()[0].status, "unknown");
  const count = f.sent.filter((m) => m.text?.includes("网页已经做好")).length;
  await f.say("你好");
  await f.channel.recovery;
  await f.channel.queue;
  assert.equal(
    f.sent.filter((m) => m.text?.includes("网页已经做好")).length,
    count,
  );
});

test("discovery requires current owner context and separates local refs from service receipts", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.channel.sendDiscovery("check", () => true), { status: "unavailable" });
  await f.init();
  const sent = await f.channel.sendDiscovery("check", () => true);
  assert.deepEqual(sent, { status: "accepted", serverId: f.sent[0].id });
  const seen = [];
  f.channel.discoveryReply = (text, quote, fresh) => {
    if (quote !== sent.serverId) return false;
    seen.push({ text, fresh });
    return true;
  };
  const msg = f.packet("我还差什么", sent.serverId);
  await f.channel.receive({ ...msg, from_user_id: "other" });
  await f.channel.receive(msg);
  await f.channel.receive(msg);
  assert.deepEqual(seen, [{ text: "我还差什么", fresh: true }]);
  assert.equal(f.received.length, 0);
  await f.say("普通任务");
  assert.equal(f.received.length, 1);
  assert.deepEqual(await f.channel.sendDiscovery("cancelled", () => false), { status: "unavailable" });
  f.invalid();
  assert.deepEqual(await f.channel.sendDiscovery("lost binding", () => true), { status: "unavailable" });
  assert.equal(f.sent.length, 1);
});

test("a successful Weixin response without a server ID does not fabricate a quote", async (t) => {
  const f = fixture(t, true);
  await f.init();
  assert.deepEqual(await f.channel.sendDiscovery("check", () => true), { status: "accepted" });
  assert.equal(f.sent.length, 1);
});
