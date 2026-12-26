// Use the real owner inbox, Herder tool loop, follow-up journal, encrypted
// upload and receipt store. Only the model, page inventory and phone are fake.
import test from "node:test";
import assert from "node:assert/strict";
import { Herd } from "../../../apps/agentherd/packages/core/src/herd.ts";
import { Herder } from "../../../apps/agentherd/packages/herder/src/herder.ts";
import { PetFeed } from "../../../apps/agentherd/packages/host/src/pet.ts";
import { parseBatchAnswer } from "../../../apps/agentherd/packages/core/src/inbox.ts";
import { registerFauxProvider, fauxAssistantMessage as reply, fauxToolCall as tool, streamSimple }
  from "../../../apps/agentherd/packages/herder/node_modules/@earendil-works/pi-ai/dist/compat.js";
import { decryptAesEcb } from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/cdn/aes-ecb.js";
import { pairedFixture, binding, captureUploads } from "./fixtures/paired.mjs";
import { WeixinChannel } from "./native-channel.mjs";
import { openState } from "./bridge.mjs";

const pickup = (targetWords) => reply([tool("request_page", targetWords ? { targetWords } : {})],
  { stopReason: "toolUse" });
async function setup(t, noIds = false) {
  const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer }, noIds);
  const feed = new PetFeed({ changed() {} });
  const fake = registerFauxProvider();
  const uploads = captureUploads(f, decryptAesEcb);
  const pages = [];
  f.channel.pages = (id) => pages.filter((p) => !id || p.taskId === id);
  let herder;
  const herd = new Herd({
    home: f.home, userHome: f.home, channel: feed.wrap(f.channel), binding,
    mode: "observe", profiles: [], locale: "zh-CN", followUpScope: "pair",
    bindingCurrent: () => f.channel.live(),
    pagePickup: (message) => f.channel.pagePickup(message),
    herder: (host) => herder = new Herder({
      host, model: fake.getModel(), streamFn: streamSimple, lookup: false, retryDelaysMs: [],
    }),
  });
  f.channel.followUps = herd.followUps;
  await herd.start();
  t.after(async () => { await herd.stop(); fake.unregister(); });
  await f.say("任务列表");
  const settle = async () => {
    await herder.idle();
    await f.channel.recovery;
    await f.channel.queue;
  };
  await settle();
  const publish = async (id = "one", title = "报名页", version = id) => {
    const turn = herd.followUps.begin(id);
    const old = pages.findIndex((p) => p.taskId === id);
    if (old >= 0) pages.splice(old, 1);
    pages.push({ taskId: id, title, name: "hello.html", version, size: version.length,
      read: () => Buffer.from(version) });
    await herd.followUps.publish(
      { id: "task:" + id, taskId: id, turn, change: "done", summary: title + "已完成" },
      { kind: "report", taskId: id, title, result: "done", body: "完成" },
    );
    await settle();
    return f.sent.at(-1);
  };
  const ask = async (text, target, change, responses) => {
    f.later(1);
    const m = f.packet(text);
    m.context_token += m.message_id;
    change?.(m);
    fake.setResponses(responses ?? [pickup(target), reply("已送到手机并打开")]);
    await f.channel.receive(m);
    await settle();
    return m;
  };
  return { ...f, pages, feed, herd, fake, publish, ask, settle,
    bytes: () => uploads.map((b) => b.toString()),
    files: () => f.sent.filter((m) => m.item.type === 4) };
}

for (const words of ["发我看看", "给我刚改好的那份", "麻烦把刚才的网页传给我吧", "把成品发到我微信上"]) {
  test("current report requests the exact attachment once: " + words, async (t) => {
    const f = await setup(t);
    const report = await f.publish();
    const packet = await f.ask(words);
    assert.deepEqual(f.bytes(), ["one"]);
    assert.equal(f.files().length, 1);
    assert.equal(f.files()[0].msg.context_token, packet.context_token);
    assert.ok(!f.sent.some((m) => m.text?.includes("并打开")));
    await f.channel.receive(packet);
    await f.say("发给我", report.id);
    assert.deepEqual(f.bytes(), ["one"]);
    assert.equal(f.herd.tasks().length, 0);
  });
}

test("a transcript can ask for the file after the code expires and has no approval authority", async (t) => {
  const f = await setup(t, true);
  await f.publish();
  f.later(300001);
  await f.ask("发我看看", undefined, (m) => { m.item_list = [{ type: 3, voice_item: { text: "发我看看" } }]; });
  assert.deepEqual(f.bytes(), ["one"]);
  assert.equal(f.files().length, 1);
  assert.equal(f.channel.messages.size, 0);
  assert.doesNotMatch(f.sent.at(-1).text ?? "", /没有拿到|手机已收到/);
});

test("a model proposal cannot supply intent, change the recipient or skip a competing target", async (t) => {
  const f = await setup(t);
  for (const text of ["先别发", "不要发我看看", "怎么发我看看", "他说发我看看", "如果我说发我看看呢",
    "发我看看，先等等", "帮我发给小明", "发给我同事", "发我截图", "发我看看之前那版", "给我商品页",
    "今天天气怎么样", "发我看看还是改一下", "给我写个网页", "我没有说发我看看"]) {
    await f.publish();
    await f.ask(text);
    assert.deepEqual(f.bytes(), [], text);
  }
  await f.publish();
  await f.ask("发我看看", "报名");
  assert.deepEqual(f.bytes(), []);
});

test("one inventory entry after a topic change needs a new selection, never blind pickup", async (t) => {
  const f = await setup(t);
  await f.publish();
  await f.ask("窗户怎么截", undefined, undefined, [reply("只能指定窗口")]);
  await f.ask("发我看看");
  assert.deepEqual(f.bytes(), []);
  assert.match(f.sent.at(-1).text, /报名页/);
  await f.ask("报名那份", "报名");
  assert.deepEqual(f.bytes(), ["one"]);
});

test("ask once for two reports and consume just the matching selection, without a code", async (t) => {
  const f = await setup(t);
  await f.publish();
  await f.publish("two", "商品页");
  await f.ask("发我看看");
  assert.deepEqual(f.bytes(), []);
  assert.match(f.sent.at(-1).text, /报名页/);
  assert.match(f.sent.at(-1).text, /商品页/);
  await f.ask("报名那份", "报名");
  assert.deepEqual(f.bytes(), ["one"]);
  await f.ask("商品那份", "商品");
  assert.deepEqual(f.bytes(), ["one"]);
});

test("a selection cannot outlive refusal, an expired question or a replacement", async (t) => {
  for (const reason of ["refuse", "replace", "expire", "swap"]) {
    const f = await setup(t);
    await f.publish();
    await f.publish("two", "商品页");
    await f.ask("发我看看");
    if (reason === "refuse") await f.ask("算了，不要发了");
    if (reason === "replace") f.pages[0].version = "replacement";
    if (reason === "expire") f.later(300000);
    await f.ask("报名那份", reason === "swap" ? "商品" : "报名");
    assert.deepEqual(f.bytes(), [], reason);
  }
});

test("a lost attachment receipt does not replay. A fresh owner request warns and rechecks", async (t) => {
  const f = await setup(t);
  await f.publish();
  const send = f.channel.api.sendMessage;
  let lose = true;
  f.channel.api.sendMessage = async (args) => {
    const r = await send(args);
    if (args.body.msg.item_list[0].type === 4 && lose) { lose = false; throw Error("lost"); }
    return r;
  };
  const packet = await f.ask("给我改好的那份");
  assert.deepEqual(f.bytes(), ["one"]);
  assert.match(f.sent.at(-1).text, /未知|没有拿到/);
  await f.channel.receive(packet);
  await f.settle();
  assert.equal(f.files().length, 1);
  await f.ask("再发我一次");
  assert.deepEqual(f.bytes(), ["one", "one"]);
  assert.match(f.sent.at(-2).text, /上次.*未知/);
});

test("missing contact, old input, stale quotes, no proposal, or a mixed proposal never sends", async (t) => {
  const f = await setup(t);
  for (const change of [
    (m) => { m.context_token = ""; },
    (m) => { m.create_time_ms -= 61000; },
    (m) => { m.from_user_id = "other"; },
    (m) => { m.item_list[0].ref_msg = { svr_id: "999" }; },
    (m) => { m.item_list.push({ type: 1, text_item: { text: "别发" } }); },
  ]) {
    await f.publish();
    f.later(62000);
    await f.ask("发我看看", undefined, change);
  }
  await f.publish();
  await f.ask("发我看看", undefined, undefined, [reply("已发送，手机已收到")]);
  assert.doesNotMatch(f.sent.at(-1).text ?? "", /已发送|已收到/);
  await f.publish();
  await f.ask("发我看看", undefined, undefined, [
    reply([tool("request_page", {}), tool("request_page", {})], { stopReason: "toolUse" }),
    reply("已发"),
  ]);
  assert.deepEqual(f.bytes(), []);
});

test("the requested action cannot be inferred from a desired edit or a different version", async (t) => {
  const f = await setup(t);
  for (const text of ["给我改好", "给我做完网页", "给我修改好报名页", "发我第一份", "给我第二版"]) {
    await f.publish();
    await f.ask(text, text.includes("报名") ? "报名" : undefined);
    assert.deepEqual(f.bytes(), [], text);
  }
});

test("another envelope for the same request does not count as asking again", async (t) => {
  const f = await setup(t);
  await f.publish();
  const m = await f.ask("发我看看");
  await f.ask("发我看看", undefined, (copy) => {
    assert.notEqual(copy.message_id, m.message_id);
    copy.create_time_ms = m.create_time_ms;
  });
  assert.deepEqual(f.bytes(), ["one"]);
  f.later(1500);
  await f.ask("发我看看");
  assert.deepEqual(f.bytes(), ["one", "one"]);
});

test("a choice is not unique just because a second match fell past the display limit", async (t) => {
  const f = await setup(t);
  for (let i = 0; i < 6; i++) await f.publish("p" + i, i % 5 ? "展台" + i : "报名页");
  await f.ask("发我看看");
  assert.match(f.sent.at(-1).text, /逐页/);
  await f.ask("报名那份", "报名");
  assert.deepEqual(f.bytes(), []);
  await f.ask("第一个", "第一个");
  assert.deepEqual(f.bytes(), ["p0"]);
});

test("a named request cannot omit one of two conflicting names", async (t) => {
  const f = await setup(t);
  for (const target of ["报名", "商品"]) {
    await f.publish();
    await f.publish("two", "商品页");
    await f.ask("把报名页和商品页发给我", target);
    assert.deepEqual(f.bytes(), []);
  }
  await f.publish();
  await f.publish("two", "商品页");
  await f.ask("把商品页发给我", "商品");
  assert.deepEqual(f.bytes(), ["two"]);
});

test("a missing report or question receipt cannot become a grant after another delivery", async (t) => {
  const f = await setup(t);
  const send = f.channel.api.sendMessage;
  const drop = async (args) => { await send(args); return {}; };
  f.channel.api.sendMessage = drop;
  await f.publish();
  f.channel.api.sendMessage = send;
  await f.ask("发我看看");
  assert.deepEqual(f.bytes(), []);
  await f.publish("two", "商品页");
  await f.publish("three", "其他页");
  f.channel.api.sendMessage = drop;
  await f.ask("发我看看");
  f.channel.api.sendMessage = send;
  await f.ask("商品那份", "商品");
  assert.deepEqual(f.bytes(), []);
});

test("the model cannot treat a mixed, multi-part or stale transcript as a request", async (t) => {
  const f = await setup(t);
  for (const modify of [
    (m) => { m.item_list[0].voice_item = { text: "别发" }; },
    (m) => { m.item_list[0].image_item = {}; },
    (m) => { m.item_list = [{ type: 3, voice_item: { text: "发我看看" }, text_item: { text: "不要" } }]; },
    (m) => { m.item_list = [{ type: 3, voice_item: { text: "" } }]; },
    (m) => { m.create_time_ms += 6000; },
  ]) {
    await f.publish();
    await f.ask("发我看看", undefined, modify);
    assert.deepEqual(f.bytes(), []);
  }
});

test("rebinding or another owner turn while upload is queued blocks attachment delivery", async (t) => {
  for (const change of ["link", "cancel", "task"]) {
    const f = await setup(t);
    await f.publish();
    const ticket = f.channel.api.getUploadUrl;
    f.channel.api.getUploadUrl = async (params) => {
      if (change === "link") f.invalid();
      if (change === "cancel") await f.say("任务列表");
      if (change === "task") f.herd.followUps.begin("one");
      return ticket(params);
    };
    await f.ask("发我看看");
    assert.deepEqual(f.bytes(), []);
    assert.equal(f.files().length, 0);
  }
});

test("an interrupted attachment is unknown after reopening, with no pending send", async (t) => {
  const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer });
  await f.init();
  const store = f.channel.io.store;
  const version = "a".repeat(64);
  const at = Date.now();
  store.recordPage(version, at, "sending");
  await f.channel.stop();
  const reopened = openState(f.home);
  try {
    assert.equal(reopened.pageAttempt(version), "unknown");
    reopened.recordPage(version, at, "accepted");
    assert.equal(reopened.pageAttempt(version), "accepted");
    reopened.advance("cursor", at + 86400001);
    assert.equal(reopened.pageAttempt(version), undefined);
    assert.deepEqual(f.sent, []);
  } finally { reopened.close(); }
});

test("only the owner quoting this attachment can attest receipt and opening, never the model", async (t) => {
  const f = await setup(t);
  await f.publish();
  const store = f.channel.io.store;
  const states = [];
  const save = store.recordPage;
  store.recordPage = (version, at, state) => {
    assert.match(version, /^[a-f0-9]{64}$/);
    states.push(state);
    save(version, at, state);
  };
  await f.ask("发我看看");
  const file = f.files()[0];
  assert.deepEqual(states, ["sending", "accepted"]);
  const other = f.packet("我收到了", file.id);
  other.from_user_id = "other";
  await f.channel.receive(other);
  const partial = f.packet("我打开了", file.id);
  partial.item_list[0].ref_msg.partial_text = { startindex: 0 };
  await f.channel.receive(partial);
  await f.say("还没收到", file.id);
  assert.deepEqual(states, ["sending", "accepted"]);
  await f.say("我收到了", file.id);
  assert.equal(states.at(-1), "received");
  await f.say("能打开吗", file.id);
  assert.equal(states.at(-1), "received");
  await f.say("我已经打开了", file.id);
  await f.say("收到啦", file.id);
  assert.deepEqual(states, ["sending", "accepted", "received", "opened"]);
  assert.deepEqual(f.bytes(), ["one"]);
});

test("a previous attachment cannot attest receipt of a later attempt", async (t) => {
  const f = await setup(t);
  await f.publish();
  const store = f.channel.io.store;
  const states = [];
  const save = store.recordPage;
  store.recordPage = (version, at, state) => { states.push(state); save(version, at, state); };
  await f.ask("发我看看");
  await f.ask("再发我一次");
  await f.say("我打开了", f.files()[0].id);
  assert.equal(states.at(-1), "accepted");
  await f.say("已经打开了", f.files()[1].id);
  assert.equal(states.at(-1), "opened");
});

test("a later uncertain report cannot lend the previous page its focus", async (t) => {
  const f = await setup(t);
  await f.publish();
  const send = f.channel.api.sendMessage;
  f.channel.api.sendMessage = async (args) => { await send(args); return {}; };
  await f.publish("two", "商品页");
  f.channel.api.sendMessage = send;
  await f.ask("发我看看");
  assert.deepEqual(f.bytes(), []);
});

test("a later report invalidates the pending question before a namesake can arrive", async (t) => {
  const f = await setup(t);
  await f.publish();
  await f.publish("two", "商品页");
  await f.ask("发我看看");
  await f.publish("three", "报名页");
  await f.ask("报名那份", "报名");
  assert.deepEqual(f.bytes(), []);
});

test("a title lookup reply and a page in quick succession require the owner to choose", async (t) => {
  const f = await setup(t);
  f.channel.titleQuery = async (text) => text === "查看可见窗口" ? "仅显示模拟标题" : undefined;
  await f.say("查看可见窗口");
  await f.publish();
  await f.ask("发我看看");
  assert.deepEqual(f.bytes(), []);
  assert.match(f.sent.at(-1).text, /报名页/);
  await f.ask("报名那份", "报名");
  assert.deepEqual(f.bytes(), ["one"]);
});
