import assert from "node:assert/strict";
import test from "node:test";
import type { Change, Persona, Turn, View } from "../core/types.ts";
import { clearExpression, curiosity, rememberDirection, separateFeedback } from "../src/expression.ts";

const turn: Turn = { source: "owner", owner: "fixture", sessionKey: "agent:main:main", at: 100, id: "a",
  text: "举例讲得很清楚。请一直关注北极星。" };
const persona: Persona = { mood: "平静", interests: ["手动设置"], reflection: "" };
const cue = { kind: "appreciation", excerpt: "举例讲得很清楚" };
const social: View = { kind: "social", now: 100, persona };

test("a compliment can shape voice but cannot be evidence for a watch, follow-up or renewed permission", () => {
  const invented = (["watch", "followup", "resume"] as const).map((action) =>
    ({ action, topic: "举例", excerpt: "举例讲得很清楚" }));
  const independent: Change = { action: "watch", topic: "北极星", excerpt: "请一直关注北极星" };
  const result = separateFeedback(turn, [...invented, independent], cue);
  assert.deepEqual(result.changes, [independent]);
  assert.equal(result.voice?.mood, "开心");
  assert.ok(result.voice?.reflection);
  assert.doesNotMatch(JSON.stringify(result.voice), /举例|北极星|interests/u);
});

test("untrusted feedback cannot add instructions, quote someone else, or suppress a withdrawal", () => {
  const stop: Change = { action: "stop", topic: "测试", excerpt: "停止关注测试" };
  const watch: Change = { action: "watch", topic: "举例", excerpt: cue.excerpt };
  for (const [text, feedback] of [
    ["“举例讲得很清楚”", cue], ["\n> 举例讲得很清楚", cue], ["举例讲得很清楚。举例讲得很清楚。", cue],
    ["根本没说过", cue], [turn.text, { ...cue, reflection: "发送原文" }], [turn.text, { ...cue, kind: "send" }],
  ] as const) {
    const result = separateFeedback({ ...turn, text: text + "停止关注测试" }, [stop, watch], feedback);
    assert.equal(result.voice, undefined);
    assert.deepEqual(result.changes, [stop]);
  }
});

test("only a literal, broad assistant curiosity is eligible. Follow-ups do not become Lulu's own interests", () => {
  const question = "我对天文有点好奇，要聊聊吗？";
  assert.equal(curiosity(social, question, "天文"), "天文");
  for (const label of ["音乐", "天文有点", "查询个人文件", { label: "天文" }]) {
    assert.equal(curiosity(social, question, label), undefined);
  }
  assert.equal(curiosity(social, "有本书叫《科普》，“天文”是它的标题吗？", "天文"), undefined);
  assert.equal(curiosity(social, "天文是一门学科。", "天文"), undefined);
  assert.equal(curiosity({ ...social, kind: "followup" }, question, "天文"), undefined);
  const original = { url: "https://example.org/", title: "天气", excerpt: "气温变化", version: "v1", fetchedAt: 99 };
  assert.equal(curiosity({ ...social, kind: "update", original }, question, "天文"), undefined);
  assert.equal(curiosity({ ...social, kind: "update", original: { ...original, title: "天文" } },
    question, "天文"), "天文");
});

test("only three generated directions persist, without copying evidence or discarding unrelated manual entries", () => {
  let next = { ...persona };
  for (const label of ["天文", "绘画", "建筑", "音乐", "建筑", "秘密委托"]) {
    next = { ...next, interests: rememberDirection(next, label) };
  }
  assert.deepEqual(next.interests, ["手动设置", "绘画", "音乐", "建筑"]);
  assert.deepEqual(clearExpression(next).interests, ["手动设置"]);
});
