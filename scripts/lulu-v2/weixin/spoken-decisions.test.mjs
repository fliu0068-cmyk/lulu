import assert from "node:assert/strict";
import test from "node:test";
import { parseBatchAnswer } from "../../../apps/agentherd/packages/core/src/inbox.ts";
import { openState } from "./bridge.mjs";
import { pairedFixture } from "./fixtures/paired.mjs";
import { WeixinChannel } from "./native-channel.mjs";

const names = {
  allow: "同意", deny: "拒绝", "grant-step": "仅允许本步", "grant-project": "始终允许这个项目",
  "grant-machine": "本次整机全权", "grant-restricted": "仅运行受限测试", "grant-folders": "按目录允许",
  "grant-checked": "修改并运行受限测试",
};
function card(id, choices = ["allow"], body = "仅本次向演练收件人发送指定版本的报名表。") {
  return {
    kind: "item", risk: "high", itemId: id, title: "操作 " + id, body,
    options: [...choices, "deny"].map((action) => ({ action, label: names[action] })),
  };
}
async function paired(t, noId = false) {
  const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer }, noId);
  await f.init();
  const voice = (text, quote) => {
    const msg = f.packet("", quote);
    msg.item_list[0] = { type: 3, voice_item: { text },
      ...(quote === undefined ? {} : { ref_msg: { svr_id: quote } }) };
    return msg;
  };
  const say = async (text, quote) => {
    f.later(1000);
    await f.channel.receive(voice(text, quote));
    await f.channel.queue;
  };
  const show = async (...args) => {
    const ref = await f.channel.send(card(...args));
    await f.channel.queue;
    return { ref, id: f.sent.at(-1)?.id };
  };
  const actions = () => f.received.filter((m) => m.kind === "action").map((m) => [m.target, m.action]);
  return { ...f, voice, speak: say, show, actions };
}
for (const [id, action, body] of [
  ["write", "allow", "仅本次在报名项目创建 hello.html。"],
  ["outside", "allow", "本人演练账号向收件人甲发送文件甲，版本一，仅一次。"],
  ["grant:project", "grant-project", "持续允许演练项目的指定文案替换，直到撤销。"],
  ["grant:run", "grant-machine", "仅本次在演练项目联网安装并测试，可访问项目外文件。"],
  ["grant:step", "grant-step", "仅本次修改报名页的标题。"],
  ["grant:check", "grant-checked", "仅本次修改文案并运行列出的受限测试。"],
  ["grant:test", "grant-restricted", "仅在演练项目运行一次受限测试。"],
  ["grant:folder", "grant-folders", "仅本次整理演练目录甲至目录乙。"],
]) {
  test("one acknowledged scope accepts only one spoken decision for " + id, async (t) => {
    for (const [answer, expected] of [["嗯，就按刚才那件办。", action], ["不同意", "deny"]]) {
      const f = await paired(t);
      const report = await f.show(id, [action], body);
      f.later(1000);
      const packet = f.voice(answer, expected === "deny" ? report.id : undefined);
      await Promise.all([f.channel.receive(packet), f.channel.receive(packet)]);
      await f.speak("可以", report.id);
      assert.deepEqual(f.actions(), [[id, expected]]);
      assert.equal(f.channel.pending.size, 0);
    }
  });
}
test("a real quote and a unique current display work across different natural affirmations", async (t) => {
  for (const [words, quoted] of [["行，就这么做", false], ["可以", true], ["就按这个办", false], ["同意", true]]) {
    const f = await paired(t);
    const report = await f.show("one");
    await f.speak(words, quoted ? report.id : undefined);
    assert.deepEqual(f.actions(), [["one", "allow"]]);
  }
});
test("a target selection asks for a decision and never implies the broader scope", async (t) => {
  const f = await paired(t);
  await f.show("one");
  await f.show("grant:two", ["grant-step", "grant-project"]);
  await f.speak("可以");
  assert.deepEqual(f.actions(), []);
  assert.match(f.sent.at(-1).text, /1.*one[\s\S]*2.*two/u);
  await f.speak("第二项");
  await f.speak("同意");
  assert.deepEqual(f.actions(), []);
  assert.match(f.sent.at(-1).text, /仅允许本步.*始终允许这个项目/u);
  await f.speak("就这一次");
  assert.deepEqual(f.actions(), [["grant:two", "grant-step"]]);
  await f.speak("可以");
  assert.equal(f.actions().length, 1);
});
test("a changed scope retires the proposal and a refusal works over budget", async (t) => {
  for (const words of ["别发", "拒绝。", "行，但别联网", "先取消吧", "不要执行"]) {
    const f = await paired(t);
    const report = await f.show("one");
    f.channel.overBudget = () => true;
    await f.speak(words, report.id);
    await f.say("同意", report.id);
    assert.deepEqual(f.actions(), [["one", "deny"]], words);
    assert.equal(f.received.length, 1);
  }
});
test("unknown, noisy, reported or conditional words cannot approve or reach a worker", async (t) => {
  const f = await paired(t);
  const report = await f.show("one");
  for (const words of ["", "…", "我没说同意", "他说可以", "听起来可以吗？", "同 意", "同，意", "不同，意",
    "如果我说同意", "嗯……", "都可以", "可以不", "好像行", "可以\n不", "嗯？", "同意吗", "你说可以", "要是可以就同意"])
    await f.speak(words, report.id);
  assert.deepEqual(f.received, []);
  assert.equal(f.channel.pending.size, 1);
});
test("missing receipts, pre-display audio and a change of topic cannot supply a target", async (t) => {
  const unknown = await paired(t, true);
  await unknown.show("one");
  await unknown.speak("同意");
  assert.deepEqual(unknown.actions(), []);
  const f = await paired(t);
  const earlier = f.voice("行，就这么做");
  f.later(300);
  const report = await f.show("one");
  await f.channel.receive(earlier);
  await f.speak("可以");
  assert.deepEqual(f.actions(), []);
  await f.speak("好", report.id);
  assert.deepEqual(f.actions(), [["one", "allow"]]);
  const g = await paired(t);
  await g.show("two");
  await g.say("怎么检查？");
  await g.channel.note("可以在浏览器中查看。");
  await g.speak("好");
  assert.deepEqual(g.actions(), []);
});
test("discard mismatched identities, mixed input, stale audio and partial references", async (t) => {
  const f = await paired(t);
  const report = await f.show("one");
  f.later(1000);
  for (const mutate of [
    (m) => { m.from_user_id = "another"; }, (m) => { m.group_id = "group"; },
    (m) => { m.message_id = undefined; }, (m) => { m.context_token = ""; },
    (m) => { m.message_state = 1; }, (m) => { m.item_list[0].text_item = { text: "可以" }; },
    (m) => { m.item_list[0].ref_msg.partial_text = {}; },
    (m) => { m.item_list[0].ref_msg.message_item = { msg_id: "120" }; },
    (m) => { m.create_time_ms -= 120000; }, (m) => { m.create_time_ms += 10000; },
    (m) => { m.item_list.push({ type: 1, text_item: { text: "同意" } }); },
  ]) {
    const m = f.voice("同意", report.id);
    mutate(m);
    await f.channel.receive(m);
  }
  assert.deepEqual(f.actions(), []);
  f.invalid();
  await f.speak("同意", report.id);
  assert.deepEqual(f.actions(), []);
});
test("never reuse an obsolete display, including an answer after desktop closure", async (t) => {
  for (const change of ["replaced", "closed", "timeout", "truncated"]) {
    const f = await paired(t);
    const report = await f.show("one");
    if (change === "timeout") f.later();
    else await f.channel.update(report.ref, change === "closed"
      ? { ...card("one"), final: "已拒绝", options: [] }
      : card("one", ["allow"], change === "truncated" ? "甲".repeat(3200) : "已更换收件人"));
    await f.channel.queue;
    await f.speak("可以", report.id);
    assert.deepEqual(f.actions(), []);
  }
});
test("speech cannot answer a queued card before the server acknowledges it", async (t) => {
  const f = await paired(t);
  let finish;
  const delayed = new Promise((resolve) => { finish = resolve; });
  const send = f.channel.api.sendMessage;
  f.channel.api.sendMessage = async (req) => { await delayed; return send(req); };
  await f.channel.send(card("one"));
  f.later(1000);
  const pending = f.channel.receive(f.voice("可以"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.actions(), []);
  finish();
  await pending;
  assert.deepEqual(f.actions(), []);
});
test("a second server delivery of the same audio cannot answer a later card", async (t) => {
  const f = await paired(t);
  for (const name of ["one", "two"]) {
    const report = await f.show(name);
    f.later(1000);
    const packet = f.voice("同意", report.id);
    packet.item_list[0].voice_item.media = { encrypt_query_param: "fixture-clip" };
    await f.channel.receive(packet);
  }
  assert.deepEqual(f.actions(), [["one", "allow"]]);
  assert.equal(f.channel.pending.size, 1);
});
test("a reply in ordinary voice chat after closure still reaches the conversation", async (t) => {
  const f = await paired(t);
  const shown = await f.show("one");
  await f.say("拒绝", shown.id);
  await f.channel.note("还要解释一下限制吗？");
  await f.speak("好");
  assert.equal(f.received.at(-1).kind, "message");
  assert.equal(f.received.at(-1).text, "好");
  assert.deepEqual(f.actions(), [["one", "deny"]]);
});
test("expired approvals leave ordinary voice replies in chat but still reject stale quotes", async (t) => {
  const f = await paired(t);
  const shown = await f.show("one");
  f.later();
  assert.equal(f.channel.pending.size, 1);
  await f.channel.note("还要解释一下限制吗？");
  await f.speak("好");
  await f.speak("可以");
  await f.speak("可以", shown.id);
  assert.deepEqual(f.received.map((m) => [m.kind, m.text]), [["message", "好"], ["message", "可以"]]);
  assert.match(f.sent.at(-1).text, /审批已失效/u);
  assert.deepEqual(f.actions(), []);
});
test("an ordinary voice question must not be hijacked by an open approval", async (t) => {
  const f = await paired(t);
  await f.show("one");
  await f.speak("可以帮我解释一下这个页面吗？");
  assert.equal(f.received.at(-1)?.text, "可以帮我解释一下这个页面吗？");
  await f.speak("行");
  assert.deepEqual(f.actions(), []);
});
test("replying ‘send it’ does not grant a local install, and a grant choice cannot turn into a generic yes", async (t) => {
  const f = await paired(t);
  const grant = await f.show("grant:test", ["grant-machine"], "仅本次联网安装测试依赖。");
  await f.speak("发吧", grant.id);
  await f.speak("仅允许本步", grant.id);
  assert.deepEqual(f.actions(), []);
  await f.speak("本次整机全权", grant.id);
  assert.deepEqual(f.actions(), [["grant:test", "grant-machine"]]);
});
test("a new card or intervening topic invalidates a spoken target selection", async (t) => {
  const f = await paired(t);
  await f.show("one");
  const second = await f.show("two");
  await f.speak("可以");
  await f.speak("第二项");
  await f.channel.update(second.ref, card("two", ["allow"], "另一位收件人"));
  await f.channel.queue;
  await f.speak("好");
  assert.deepEqual(f.actions(), []);
  await f.speak("第一项");
  await f.channel.note("另一个话题");
  await f.speak("可以");
  assert.deepEqual(f.actions(), []);
});
test("a clarified scope can be quoted in speech or text, but cannot outlive the operation", async (t) => {
  for (const via of ["voice", "text", "stale"]) {
    const f = await paired(t);
    const offer = await f.show("grant:two", ["grant-step", "grant-project"]);
    await f.speak("可以", offer.id);
    const question = f.sent.at(-1);
    assert.match(question.text, /仅允许本步.*始终允许这个项目/u);
    if (via === "stale") {
      await f.channel.update(offer.ref, card("grant:two", ["grant-step"], "另一个文件"));
      await f.channel.queue;
    }
    if (via === "text") await f.say("仅允许本步", question.id);
    else await f.speak("仅允许本步", question.id);
    assert.deepEqual(f.actions(), via === "stale" ? [] : [["grant:two", "grant-step"]]);
  }
});
test("the spoken menu cannot silently omit an option or act on an empty operation", async (t) => {
  for (const change of ["hidden-option", "empty-title", "changed-before-reply"]) {
    const f = await paired(t);
    const request = card("grant:one", ["grant-project"]);
    if (change === "hidden-option")
      request.options.push({ action: "grant-future", label: "不同的单次范围" });
    if (change === "empty-title") { request.title = ""; request.body = ""; }
    const ref = await f.channel.send(request);
    await f.channel.queue;
    if (change === "changed-before-reply") {
      await f.channel.update(ref, { ...request, body: "另一个项目" });
      await f.channel.queue;
    }
    await f.speak("同意");
    assert.deepEqual(f.actions(), []);
  }
});
