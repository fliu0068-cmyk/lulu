// The real paired owner loop, with a scripted model, private fake windows and fake CDN.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import test from "node:test";
import { Herd } from "../../../apps/agentherd/packages/core/src/herd.ts";
import { Herder } from "../../../apps/agentherd/packages/herder/src/herder.ts";
import { PetFeed } from "../../../apps/agentherd/packages/host/src/pet.ts";
import { parseBatchAnswer } from "../../../apps/agentherd/packages/core/src/inbox.ts";
import { registerFauxProvider, fauxAssistantMessage as reply, fauxToolCall as tool, streamSimple }
  from "../../../apps/agentherd/packages/herder/node_modules/@earendil-works/pi-ai/dist/compat.js";
import { decryptAesEcb } from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/cdn/aes-ecb.js";
import { pairedFixture, binding } from "./fixtures/paired.mjs";
import { WeixinChannel } from "./native-channel.mjs";
import { openState } from "./bridge.mjs";

function png(colors) {
  const n = (value) => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; };
  const chunk = (name, data) => {
    const body = Buffer.concat([Buffer.from(name), data]);
    return Buffer.concat([n(data.length), body, n(crc32(body))]);
  };
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from("00000002000000020802000000", "hex")),
    chunk("IDAT", deflateSync(Buffer.from("00" + colors.slice(0, 12) + "00" + colors.slice(12), "hex"))),
    chunk("IEND", Buffer.alloc(0))]);
}
const left = { id: "a".repeat(64), label: "左上角 (17, 83)，640 × 440" };
const right = { id: "b".repeat(64), label: "左上角 (701, 83)，640 × 440" };
const pictures = new Map([
  [left.id, png("ff000000ff000000ff000000")], [right.id, png("ffff0000ffffff00ffffffff")],
]);
const propose = (app = "豆包", more = []) =>
  reply([tool("request_window", { app }), ...more], { stopReason: "toolUse" });

async function setup(t, noId = false) {
  const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer }, noId);
  const feed = new PetFeed({ changed() {} });
  const fake = registerFauxProvider();
  const current = { windows: [left] };
  const lists = [], captures = [], uploads = [], traces = [], model = [];
  f.channel.traceProgress = (event) => traces.push(event);
  f.channel.windowCapture = {
    async list(app) { lists.push(app); return current; },
    async capture(app, id) { captures.push([app, id]); return { data: Buffer.from(pictures.get(id)) }; },
  };
  let ticket;
  f.channel.api.getUploadUrl = async (params) => {
    ticket = params;
    assert.equal(params.media_type, 1);
    assert.equal(params.to_user_id, "phone");
    return { upload_param: "fixture" };
  };
  f.channel.api.uploadFetch = async (url, opts) => {
    assert.equal(url.origin, "https://novac2c.cdn.weixin.qq.com");
    assert.equal(opts.redirect, "error");
    uploads.push(decryptAesEcb(opts.body, Buffer.from(ticket.aeskey, "hex")));
    return new Response(null, { headers: { "x-encrypted-param": "private-param" } });
  };
  let herder;
  const herd = new Herd({
    home: f.home, userHome: f.home, channel: feed.wrap(f.channel), binding,
    mode: "observe", profiles: [], locale: "zh-CN", followUpScope: "pair",
    bindingCurrent: () => f.channel.live(),
    windowRequest: (message) => f.channel.windowRequest?.(message),
    herder: (host) => herder = new Herder({
      host, model: fake.getModel(), streamFn: (m, c, options) => {
        model.push(JSON.stringify(c.messages));
        return streamSimple(m, c, options);
      }, lookup: false, retryDelaysMs: [],
    }),
  });
  f.channel.followUps = herd.followUps;
  await herd.start();
  t.after(async () => { await herd.stop(); fake.unregister(); });
  const settle = async () => { await herder.idle(); await f.channel.windows.settled(); await f.channel.recovery; await f.channel.queue; };
  await f.say("任务列表");
  await settle();
  const packet = (text, quote, voice = false) => {
    f.later(20);
    const m = f.packet(text, quote);
    m.context_token += m.message_id;
    if (voice) m.item_list = [{ type: 3, voice_item: { text }, ...(quote ? { ref_msg: { svr_id: quote } } : {}) }];
    return m;
  };
  const deliver = async (m, responses = [reply("普通对话")]) => {
    fake.setResponses(responses);
    await f.channel.receive(m);
    await settle();
    return f.sent.at(-1);
  };
  const ask = (words = "截豆包给我", response = propose()) =>
    deliver(packet(words), [response, reply("已经截图发到手机")]);
  const decide = (words = "好", quote, voice = true) => deliver(packet(words, quote, voice));
  const images = () => f.sent.filter((entry) => entry.item.type === 2);
  return { ...f, current, lists, captures, uploads, traces, model, herd, feed, ask, packet, deliver, decide, images, settle };
}

for (const [words, voice] of [["截豆包给我", true], ["帮我看看豆包现在的窗口，截一张发我", false],
  ["请把豆包此刻的画面捎回我这里", true]]) {
  test("a proposal shows one bounded operation, a later owner decision sends the exact PNG once: " + words, async (t) => {
    const f = await setup(t);
    const card = await f.ask(words);
    assert.match(card.text, /豆包.*窗口/su);
    assert.match(card.text, /确认后.*一次.*本人微信/su);
    assert.match(card.text, /17, 83/);
    assert.equal(f.captures.length, 0);
    assert.equal(f.uploads.length, 0);
    const decision = f.packet(voice ? "好" : "同意", voice ? undefined : card.id, voice);
    await f.deliver(decision);
    await f.channel.receive(decision);
    await f.decide("可以", card.id);
    assert.deepEqual(f.captures, [["豆包", left.id]]);
    assert.deepEqual(f.uploads, [pictures.get(left.id)]);
    assert.equal(f.images().length, 1);
    const image = f.images()[0];
    assert.equal(image.msg.context_token, decision.context_token);
    assert.equal(image.msg.to_user_id, "phone");
    assert.equal(image.item.image_item.media.encrypt_query_param, "private-param");
    assert.equal(image.item.image_item.mid_size % 16, 0);
    assert.equal(f.channel.pickups.size, 0);
    assert.equal(f.herd.tasks().length, 0);
    assert.ok(!f.sent.some((x) => x.text?.includes("已经截图发到手机")));
    await f.deliver(f.packet("其他问题"));
    assert.doesNotMatch(JSON.stringify([f.model, f.traces]), /private-param|17, 83|iVBORw0KGgo|aaaaaaaaaaaaaaaa/);
    for (const path of readdirSync(f.home, { recursive: true, withFileTypes: true })) {
      if (!path.isFile()) continue;
      const data = readFileSync(join(path.parentPath, path.name));
      assert.equal(data.includes(pictures.get(left.id)), false);
      assert.doesNotMatch(data.toString(), /private-param|17, 83|iVBORw0KGgo|aaaaaaaaaaaaaaaa/);
    }
  });
}
test("a window choice is not consent and follows the original identity across a reorder", async (t) => {
  const f = await setup(t);
  f.current.windows = [left, right];
  const list = await f.ask();
  assert.match(list.text, /选择|选第/);
  assert.equal(f.channel.pending.size, 0);
  f.current.windows.reverse();
  const card = await f.decide("第二个");
  assert.match(card.text, /701, 83/);
  assert.equal(f.captures.length, 0);
  await f.decide();
  assert.deepEqual(f.uploads, [pictures.get(right.id)]);
});
test("a closed, replaced, locked or unauthorized window never reaches capture", async (t) => {
  for (const replacement of [{ windows: [right] }, { windows: [] }, { error: "Mac 已锁屏" }, { error: "缺少屏幕录制权限" }]) {
    const f = await setup(t);
    const card = await f.ask();
    assert.match(card.text, /确认后/);
    Object.assign(f.current, { windows: undefined }, replacement);
    await f.decide();
    assert.deepEqual([f.captures, f.uploads], [[], []]);
    assert.match(f.sent.at(-1).text, /改变|变化|失效|锁屏|权限|关闭/);
    assert.equal(f.channel.pending.size, 0);
  }
});
test("the model has no authority to name another app, capture a desktop or mix a task", async (t) => {
  const f = await setup(t);
  for (const [text, response] of [
    ["怎么截图", propose()], ["能截图吗", propose()], ["给网页做个预览", propose()],
    ["截一下整个桌面", propose("桌面")], ["给电脑截个图", propose("电脑")],
    ["别截豆包", propose()], ["帮我截豆包发给同事", propose()], ["截豆包给我", propose("Safari")],
    ["截豆包给我", propose("豆包", [tool("notify", { text: "已替你发出" })])],
    ["截豆包给我", reply("已经截图发到手机")],
  ]) {
    await f.ask(text, response);
    assert.equal(f.channel.pending.size, 0, text);
  }
  assert.deepEqual([f.lists, f.captures, f.uploads], [[], [], []]);
  assert.ok(!f.sent.some((m) => /已替你发出|已经截图发到手机/.test(m.text)));
  assert.equal(f.herd.tasks().length, 0);
});

test("a decision requires fresh display evidence, a full reference and a single original input", async (t) => {
  for (const change of [
    (m) => { m.create_time_ms -= 20; },
    (m) => { m.create_time_ms++; },
    (m) => { m.message_state = 1; },
    (m) => { m.context_token = ""; },
    (m) => { m.item_list[0].ref_msg.partial_text = {}; },
    (m) => { m.item_list[0].ref_msg.message_item = { msg_id: "111" }; },
    (m) => { m.item_list[0].file_item = {}; },
    (m) => { m.item_list[0].text_item = { text: "拒绝" }; },
    (m) => { m.from_user_id = "someone"; },
    (m) => { m.message_id = "unknown"; },
  ]) {
    const f = await setup(t);
    const card = await f.ask();
    const m = f.packet("好", card.id, true);
    change(m);
    await f.deliver(m);
    assert.deepEqual([f.captures, f.uploads], [[], []]);
  }
});
test("a success code alone never creates a private quote, voice focus or typed override", async (t) => {
  const f = await setup(t, true);
  await f.ask();
  await f.decide("同意");
  await f.deliver(f.packet("待审批"));
  await f.decide("同意", undefined, false);
  assert.deepEqual([f.captures, f.uploads], [[], []]);
});
test("refusals, narrower scope, delayed replies, budget and replacement never reopen the old request", async (t) => {
  for (const words of ["不同意", "别发", "可以，但先不要发", "先别截了", "行，但别联网"]) {
    const f = await setup(t);
    const card = await f.ask();
    f.channel.overBudget = () => true;
    await f.decide(words);
    assert.equal(f.channel.pending.size, 0, words);
    await f.decide("好", card.id);
    assert.deepEqual([f.captures, f.uploads], [[], []]);
  }
  const f = await setup(t);
  const old = await f.ask();
  const next = await f.ask();
  await f.decide("好", old.id);
  f.later(300001);
  await f.decide("同意", next.id, false);
  assert.deepEqual([f.captures, f.uploads], [[], []]);
});
test("multiple pending operations require a separate choice before approval", async (t) => {
  const f = await setup(t);
  await f.channel.send({ kind: "item", risk: "high", itemId: "write", title: "创建网页",
    body: "只创建报名页", options: [{ action: "allow", label: "同意" }, { action: "deny", label: "拒绝" }] });
  await f.channel.queue;
  await f.ask();
  const question = await f.decide("可以");
  assert.match(question.text, /多项/);
  const selected = await f.decide("截图那件");
  assert.match(selected.text, /确认后.*本人微信/su);
  assert.deepEqual(f.captures, []);
  await f.decide("行");
  assert.deepEqual(f.uploads, [pictures.get(left.id)]);
  assert.deepEqual([...f.channel.pending.keys()], ["write"]);
});
test("a different topic takes bare consent away, including when a private choice list is open", async (t) => {
  const f = await setup(t);
  const card = await f.ask();
  await f.deliver(f.packet("另外的问题"));
  await f.decide("好");
  assert.equal(f.captures.length, 0);
  await f.decide("拒绝", card.id, false);
  f.current.windows = [left, right];
  await f.ask();
  await f.deliver(f.packet("其他事情"));
  await f.decide("第二个");
  await f.decide();
  assert.deepEqual([f.captures, f.uploads], [[], []]);
});
test("a replaced binding or stop during metadata read, capture or upload cannot deliver the image", async (t) => {
  for (const phase of ["before", "list", "capture", "ticket", "upload"]) {
    const f = await setup(t);
    const card = await f.ask();
    const scope = phase === "list" || phase === "capture" ? f.channel.windowCapture : f.channel.api;
    if (phase === "before") f.invalid();
    else {
      const key = { list: "list", capture: "capture", ticket: "getUploadUrl", upload: "uploadFetch" }[phase];
      const previous = scope[key];
      scope[key] = async (...args) => {
        const result = await previous(...args);
        f.invalid();
        return result;
      };
    }
    await f.decide("好", card.id);
    assert.deepEqual(f.images(), []);
    assert.equal(f.captures.length, ["before", "list"].includes(phase) ? 0 : 1);
    assert.equal(f.uploads.length, phase === "upload" ? 1 : 0);
  }
});
test("unconfirmed image delivery stays outside ordinary recovery and never repeats", async (t) => {
  const f = await setup(t);
  const card = await f.ask();
  let attempted = 0;
  const send = f.channel.api.sendMessage;
  f.channel.api.sendMessage = async (params) => {
    if (params.body.msg.item_list[0].type === 2) {
      attempted++;
      throw Error("unknown private image result");
    }
    return send(params);
  };
  await f.decide("好", card.id);
  assert.match(f.sent.at(-1).text, /结果不明.*不会自动重发/);
  await f.decide("好", card.id);
  await f.deliver(f.packet("任务列表"));
  assert.equal(attempted, 1);
  assert.equal(f.captures.length, 1);
  assert.equal(f.uploads.length, 1);
  assert.deepEqual(f.herd.followUps.current(), []);
  assert.equal(f.channel.pickups.size, 0);
});
test("the original owner text, not just a model-supplied app name, is required for a private lookup", async (t) => {
  const f = await setup(t);
  for (const words of ["我在豆包写了读书笔记", "我说的是豆包这个软件", "怎么给豆包截图",
    "帮我把豆包截图发给小明", "看到豆包就截图发到工作群", "豆包是什么软件？"]) {
    await f.ask(words);
    assert.deepEqual(f.lists, [], words);
  }
  const m = f.packet("麻烦截一下豆包", undefined, true);
  await f.deliver(m, [propose()]);
  assert.equal(f.lists.length, 1);
  const old = f.sent.at(-1);
  await f.decide("拒绝");
  const copy = { ...m, message_id: "893242" };
  await f.deliver(copy, [propose()]);
  await f.decide("可以", old.id);
  assert.equal(f.lists.length, 1);
  assert.deepEqual(f.captures, []);
});
test("how-to questions and generic or full screen requests cannot be sent to workers or notifications", async (t) => {
  const f = await setup(t);
  for (const words of ["怎么截图", "能截图吗", "给电脑截个图", "截一下整个桌面"]) {
    await f.ask(words, reply([tool("notify", { text: "误派发" })], { stopReason: "toolUse" }));
    assert.ok(!f.sent.some((m) => m.text?.includes("误派发")), words);
  }
  assert.deepEqual([f.lists, f.captures, f.uploads], [[], [], []]);
});

test("an explicit withdrawal or changed recipient invalidates the card even without model budget", async (t) => {
  for (const words of ["取消这次截图", "停止截图", "改发给同事", "可以，但只截不发"]) {
    const f = await setup(t);
    const card = await f.ask();
    f.channel.overBudget = () => true;
    await f.decide(words, undefined, false);
    await f.decide("同意", card.id, false);
    assert.equal(f.channel.pending.size, 0);
    assert.equal(f.captures.length, 0, words);
  }
});
test("when the offer changes, delayed acknowledgement cannot restore the original selection", async (t) => {
  const f = await setup(t);
  const first = await f.ask();
  f.current.windows = [right];
  const next = await f.ask();
  await f.decide("同意", first.id, false);
  assert.equal(f.captures.length, 0);
  await f.decide("好", next.id);
  assert.deepEqual(f.captures, [["豆包", right.id]]);
});
test("a second input during revalidation stops before capture and the consumed card is not restored", async (t) => {
  const f = await setup(t);
  const card = await f.ask();
  const checking = Promise.withResolvers();
  const resume = Promise.withResolvers();
  f.channel.windowCapture.list = async () => { checking.resolve(); await resume.promise; return f.current; };
  const decision = f.channel.receive(f.packet("同意", card.id));
  await checking.promise;
  await decision; // the listener is free to receive a cancellation
  await f.channel.receive(f.packet("取消这次截图"));
  resume.resolve();
  await f.settle();
  await f.decide("同意", card.id, false);
  assert.equal(f.captures.length, 0);
  assert.deepEqual(f.uploads, []);
});
