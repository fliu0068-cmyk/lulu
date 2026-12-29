import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import test from "node:test";
import { Initiative, type Change } from "../index.ts";
import { example, first, hour, privateFile, start, watch } from "./support.ts";

test("non-owner and mismatched turns have no effect, and fabricated evidence stays on hold", (t) => {
  const { engine } = example(t);
  for (const other of [
    { source: "tool" }, { source: "background" }, { source: "history" },
    { owner: "different" }, { sessionKey: "other" }, { at: start + 2 * hour },
  ]) assert.equal(engine.observe({ ...first, ...other }, [watch]), "ignored");
  assert.equal(engine.apply(first, [watch]), "ignored");
  assert.equal(engine.pending(), 0);
  assert.equal(engine.observe(first, [{ ...watch, topic: "捏造的标签" }]), "invalid");
  assert.equal(engine.pending(), 1);
  assert.equal(engine.apply({ ...first, text: "unauthorized change" }, []), "invalid");
  assert.equal(engine.pending(), 1);
  assert.deepEqual(engine.list(), []);
  assert.equal(engine.apply(first, []), "applied");
  assert.equal(engine.pending(), 0);
});

test("a quote, fenced example, repeated span or malformed batch cannot become a mandate", (t) => {
  const { engine } = example(t);
  const raw = watch.excerpt;
  for (const [index, text] of [
    "他说“" + raw + "”", "他说「" + raw + "」", "一例\n> " + raw,
    "~~~\n" + raw + "\n~~~", "```text\n" + raw + "\n```", "`" + raw + "`", raw + raw,
  ].entries()) {
    const turn = { ...first, id: String(index), text };
    assert.equal(engine.observe(turn, [watch]), "invalid");
    assert.equal(engine.apply(turn, []), "applied");
  }
  assert.equal(engine.observe(first, [watch, { ...watch, action: "forget" }]), "invalid");
  assert.equal(engine.apply(first, [watch, { ...watch, topic: "模型", excerpt: "不存在" }]), "invalid");
  assert.deepEqual(engine.list(), []);
  assert.equal(engine.pending(), 1);
});

test("correction, scoped pause, stop, resume and expiry are independent of the host's memory", (t) => {
  const { engine, clock, control } = example(t);
  const second: Change = { action: "followup", topic: "实验", excerpt: "下次再谈实验" };
  engine.observe({ ...first, text: first.text + second.excerpt }, [watch, second]);
  const replacement = "改为关注模型压缩";
  const corrected = { ...first, id: "edit", at: start + 1, text: replacement };
  assert.equal(engine.observe(corrected, [{
    action: "correct", previous: watch.topic, topic: "模型压缩", excerpt: replacement,
  }]), "applied");
  const label = "模型压缩";
  const current = () => engine.list().find((row) => row.topic === label)!;
  assert.deepEqual(engine.list().map((row) => row.topic).sort(), ["实验", label]);
  const source = current().source;
  assert.equal(current().excerpt, replacement);
  control("pause", label);
  assert.equal(current().state, "paused");
  control("stop", label);
  assert.equal(current().state, "stopped");
  assert.equal(engine.observe({ ...corrected, at: ++clock.at, id: "retry" },
    [{ action: "watch", topic: label, excerpt: replacement }]), "stale");
  assert.equal(current().state, "stopped");
  control("resume", label);
  assert.equal(current().state, "active");
  assert.equal(current().source, source);
  assert.equal(current().at, corrected.at);
  clock.at += 15 * 24 * hour;
  assert.equal(current().state, "expired");
  assert.equal(engine.list().find((row) => row.topic === second.topic)?.state, "expired");
});

test("forgetting removes the right evidence and blocks a late extraction even under a different id", (t) => {
  const file = privateFile(t);
  const { engine, open, clock } = example(t, {}, file);
  const mixed = { ...first, id: "private-turn-id", text: first.text + "未涉及的私人文字" };
  engine.observe(mixed, [watch]);
  engine.observe({ ...first, id: "other", text: "先聊数学" }, [
    { action: "followup", topic: "数学", excerpt: "先聊数学" },
  ]);
  const queued = { ...first, id: "delayed", at: start + 1 };
  engine.observe(queued);
  const forget = { ...first, id: "forget", at: clock.at, text: "忘记可解释性" };
  assert.equal(engine.observe(forget, [{ action: "forget", topic: watch.topic, excerpt: forget.text }]), "queued");
  engine.close();
  const reopened = open();
  assert.equal(reopened.pending(), 1);
  assert.equal(reopened.observe(mixed, [watch]), "duplicate");
  assert.equal(reopened.apply(queued, [watch]), "stale");
  assert.equal(reopened.observe({ ...first, id: "copied" }, [watch]), "stale");
  assert.deepEqual(reopened.list().map((row) => row.topic), ["数学"]);
  assert.equal(reopened.pending(), 0);
  assert.equal(statSync(file).mode & 0o077, 0);
  const bytes = readFileSync(file);
  for (const forbidden of [watch.topic, mixed.id, "未涉及的私人文字", first.sessionKey]) {
    assert.equal(bytes.includes(Buffer.from(forbidden)), false);
  }
});

test("pending recovery requires the same turn after restart and rejects a different profile", (t) => {
  const file = privateFile(t);
  const { engine, options, open } = example(t, {}, file);
  assert.equal(engine.observe(first), "pending");
  engine.close();
  assert.throws(() => new Initiative({ ...options, owner: "another" }), /Wrong initiative profile/);
  assert.throws(() => new Initiative({ ...options, sessionKey: "other" }), /Wrong initiative profile/);
  const next = open();
  assert.equal(next.observe(first), "pending");
  assert.equal(next.observe({ ...first, id: "unrelated" }, []), "applied");
  assert.equal(next.pending(), 1);
  assert.equal(next.apply(first, [watch]), "applied");
  assert.equal(next.pending(), 0);
  assert.equal(next.list().length, 1);
});

test("invalid config and unrelated files cannot be adopted as a new profile", (t) => {
  const { options } = example(t);
  for (const policy of [
    { timeZone: "invalid/zone" }, { quietStart: 24 }, { reviewIntervalMs: 0 },
    { dailyLimit: -1 }, { timeoutMs: 0 }, { idleMs: Number.NaN },
  ]) assert.throws(() => new Initiative({ ...options, policy }));
  const file = privateFile(t);
  writeFileSync(file, "unrelated", { mode: 0o600 });
  assert.throws(() => new Initiative({ ...options, file }));
  assert.equal(readFileSync(file, "utf8"), "unrelated");
});

test("a replay cannot change the original observation time or approve a pending turn", (t) => {
  const { engine } = example(t);
  assert.equal(engine.observe(first), "pending");
  const changedTime = { ...first, at: first.at + 1 };
  assert.equal(engine.observe(changedTime, [watch]), "duplicate");
  assert.equal(engine.apply(changedTime, [watch]), "invalid");
  assert.equal(engine.pending(), 1);
  assert.equal(engine.apply(first, [watch]), "applied");
  assert.equal(engine.observe(changedTime), "duplicate");
  assert.equal(engine.list()[0]!.at, first.at);
});

test("an unlabeled acknowledgment cannot restore a paused topic", (t) => {
  const { engine, control, clock } = example(t);
  engine.observe(first, [watch]);
  control("pause");
  const turn = { ...first, id: "vague", text: "好", at: ++clock.at };
  assert.equal(engine.observe(turn, [{ action: "resume", topic: watch.topic, excerpt: "好" }]), "invalid");
  assert.equal(engine.list()[0]?.state, "paused");
  assert.equal(engine.pending(), 1);
});
