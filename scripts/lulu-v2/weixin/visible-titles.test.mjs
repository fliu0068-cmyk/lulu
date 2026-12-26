// Use synthetic titles only. Never ask a running chat client for real data.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join, sep } from "node:path";
import test from "node:test";
import { pairedFixture } from "./fixtures/paired.mjs";

const app = process.env.LULU_TEST_CANDIDATE;
const res = app && realpathSync(join(app, "Contents/Resources"));
const host = res ? join(res, "host") : join(import.meta.dirname, "../../../apps/agentherd");
const channel = res ? join(res, "trial/scripts/lulu-v2/weixin") : import.meta.dirname;
function runtime(...parts) {
  const path = realpathSync(join(...parts));
  if (res) assert.ok(path.startsWith(res + sep), "module outside signed app");
  return path;
}
if (res) assert.equal(realpathSync(process.execPath), runtime(res, "trial/node"));
const { WeixinChannel } = await import(runtime(channel, "native-channel.mjs"));
const { openState } = await import(runtime(channel, "bridge.mjs"));
const { parseBatchAnswer } = await import(runtime(host, "packages/core/src/inbox.ts"));

const query = "列出豆包当前可见的会话名";
test("a private title request must never enter the general owner conversation", async (t) => {
  const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer });
  await f.init();
  let reads = 0;
  f.channel.titleQuery = async (text, direct) => {
    if (text === query && direct) {
      reads++;
      return "合成标题 · 周末计划";
    }
  };
  const packet = f.packet(query);
  await f.channel.receive(packet);
  await f.channel.receive(packet);
  await f.channel.queue;
  assert.deepEqual(f.received, []);
  assert.equal(reads, 1);
  assert.equal(f.sent.filter((message) => message.text?.includes("合成标题")).length, 1);
  assert.equal(f.channel.messages.size, 0);
});

const { titleQuery } = await import(runtime(host, "packages/host/src/visible-titles.ts"));
const snapshot = {
  state: "ok", app: "com.bot.pc.doubao", field: "conversation-title", visible: true,
  rows: [{ title: "合成课表" }, { title: "合成读书会" }],
};
async function ready(t, read) {
  const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer });
  await f.init();
  f.channel.titleQuery = titleQuery(read);
  return f;
}
test("only a fresh standalone message from the paired owner may query titles", async (t) => {
  let reads = 0;
  const f = await ready(t, async () => { reads++; return snapshot; });
  const voice = f.packet(query);
  voice.item_list = [{ type: 3, voice_item: { text: query } }];
  const stale = f.packet(query);
  stale.create_time_ms -= 500;
  for (const m of [
    { ...f.packet(query), from_user_id: "other" },
    { ...f.packet(query), group_id: "chat" }, voice, stale,
    { ...f.packet(query), context_token: "" },
    { ...f.packet(query), context_token: {} },
    f.packet(query, "1234"), f.packet("列出豆包会话名并打开第一条"),
    f.packet("豆包会话名和最后一条消息"), f.packet("继续"),
    f.packet("截一张图"), f.packet("把它们发给别人"),
  ]) await f.channel.receive(m);
  assert.equal(reads, 0);
  assert.deepEqual(f.received, []);
  assert.doesNotMatch(JSON.stringify(f.sent), /合成课表|合成读书会/u);
  f.sent.length = 0;
  const packet = f.packet(query);
  await f.channel.receive(packet);
  await f.channel.receive(packet);
  await f.channel.queue;
  assert.equal(reads, 1);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].text, "豆包当前可见的会话\n1. 合成课表\n2. 合成读书会");
  assert.equal(f.channel.messages.size, 0);
  await f.say("帮我复述", f.sent[0].id);
  assert.deepEqual(f.received, []);
  assert.doesNotMatch(f.sent.at(-1).text, /合成课表/u);
  await f.say("帮我查天气");
  assert.equal(f.received.length, 1);
  assert.doesNotMatch(JSON.stringify(f.received), /合成课表|列出豆包/u);
});

test("unknown send receipts are never retried, persisted or attached to a task", async (t) => {
  const f = await ready(t, async () => snapshot);
  let attempts = 0;
  const events = [];
  f.channel.traceProgress = (entry) => events.push(entry);
  f.channel.api.sendMessage = async () => { attempts++; throw Error("timeout"); };
  const packet = f.packet(query);
  await f.channel.receive(packet);
  await f.channel.receive(packet);
  await f.channel.queue;
  assert.equal(attempts, 1);
  assert.equal(f.channel.messages.size, 0);
  assert.deepEqual([events, f.received], [[], []]);
  const { readFileSync, readdirSync } = await import("node:fs");
  for (const path of readdirSync(f.home, { recursive: true, withFileTypes: true })) {
    if (path.isFile()) assert.doesNotMatch(readFileSync(join(path.parentPath, path.name), "utf8"), /合成课表|合成读书会|列出豆包/u);
  }
});
test("mixed rows and a failed read end on the same surface", async (t) => {
  let reads = 0;
  const f = await ready(t, async () => {
    if (reads++) throw Error("synthetic private exception");
    return { ...snapshot, rows: [{ title: "合成课表", body: "合成正文" }] };
  });
  await f.say(query);
  await f.say("那你再读一下最后一条消息");
  await f.say(query);
  assert.equal(reads, 2);
  assert.deepEqual(f.received, []);
  assert.equal(f.sent.length, 3);
  assert.doesNotMatch(JSON.stringify(f.sent), /合成课表|合成正文|private exception/u);
  assert.match(f.sent.at(-1).text, /无法核实/u);
});

for (const change of ["unbind", "new context"]) {
  test("discard a pending private result after " + change, async (t) => {
    const reading = Promise.withResolvers();
    const started = Promise.withResolvers();
    const f = await ready(t, () => { started.resolve(); return reading.promise; });
    const pending = f.say(query);
    await started.promise;
    if (change === "unbind") f.invalid();
    else await f.say("这是一条普通新消息");
    reading.resolve(snapshot);
    await pending;
    await f.channel.queue;
    assert.doesNotMatch(JSON.stringify([f.sent, f.received]), /合成课表|合成读书会/u);
  });
}

test("a verified page edit preserves the body without reopening a private conversation", async (t) => {
  let reads = 0;
  const f = await ready(t, async () => { reads++; return snapshot; });
  const report = { channelId: "weixin", id: "page-report" };
  const update = {
    id: "task:page", taskId: "page", key: "current", change: "done", status: "accepted",
    pageVersion: "a".repeat(64),
  };
  const current = [update];
  f.channel.followUps = { current: () => current, pending: () => [], pageEvidence: () => current };
  f.channel.messages.set("8101", { ref: report, followKey: update.key });
  f.channel.messages.set("8102", { ref: report, followKey: "old" });
  await f.say(query);
  const edit = "报名页，别改正文，只把标题调大";
  await f.say(edit, "8101");
  assert.equal(f.received.length, 1);
  assert.equal(f.received[0].text, edit);
  assert.deepEqual(f.received[0].replyTo, report);
  await f.say("回到报名页，正文还是原样，标题大一点");
  assert.equal(f.received.length, 2);
  assert.equal(f.received[1].replyTo, undefined);
  const partial = f.packet(edit, "8101");
  partial.item_list[0].ref_msg.partial_text = "incomplete";
  await f.channel.receive(partial);
  await f.say(edit, "8102");
  await f.say("别改正文，只把标题调大", "9999");
  await f.say("把这些会话最后一条发给我", "8101");
  await f.say("报名页别改正文，再把聊天记录发来", "8101");
  await f.say("报名页别动正文，但把正文读出来", "8101");
  await f.say("报名页标题大点，别动正文，读一下上一条", "8101");
  await f.say("报名页标题大点，别动正文，把刚才的内容贴出来");
  current.length = 0;
  await f.say(edit);
  assert.equal(f.received.length, 2);
  assert.equal(reads, 1);
  assert.doesNotMatch(JSON.stringify(f.received), /合成课表|合成读书会/u);
});
