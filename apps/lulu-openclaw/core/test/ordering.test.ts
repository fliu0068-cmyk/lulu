import assert from "node:assert/strict";
import test from "node:test";
import type { Change, Turn } from "../index.ts";
import { example, first, privateFile, start } from "./support.ts";

function event(n: number, text: string, action: Change["action"], topic: string, previous?: string) {
  const turn: Turn = { ...first, id: String(n), at: start + n, text };
  const change: Change = { action, topic, excerpt: text, ...(previous && { previous }) };
  return { turn, change };
}

const initial = event(1, "请关注论文", "watch", "论文");
const stop = event(2, "先不关注论文", "stop", "论文");
const ordinary = event(3, "这篇论文值得看", "watch", "论文");
const correct = event(2, "改成关注期刊", "correct", "期刊", "论文");
const stopNew = event(3, "不要跟进期刊", "stop", "期刊");

for (const [name, b, c, expected] of [
  ["a new watch cannot override a stop", stop, ordinary, "论文"],
  ["a correction precedes a stop on the replacement", correct, stopNew, "期刊"],
] as const) {
  for (const reversed of [true, false]) {
    test(name + (reversed ? " with reversed classification" : " in order"), async (t) => {
      const { engine, host, sent } = example(t);
      engine.observe(initial.turn, [initial.change]);
      engine.observe(b.turn);
      engine.observe(c.turn);
      for (const e of reversed ? [c, b] : [b, c]) engine.apply(e.turn, [e.change]);
      assert.equal(engine.pending(), 0);
      assert.deepEqual(engine.list().map((i) => [i.topic, i.state]), [[expected, "stopped"]]);
      assert.equal(await engine.cycle(host), "idle");
      assert.deepEqual(sent, []);
    });
  }
}

test("a held decision survives restart, a duplicate and a later unrelated answer", async (t) => {
  const { engine, open, host } = example(t, {}, privateFile(t));
  engine.observe(initial.turn, [initial.change]);
  engine.observe(correct.turn);
  engine.observe(stopNew.turn);
  assert.equal(engine.apply(stopNew.turn, [stopNew.change]), "queued");
  engine.close();
  const restored = open();
  assert.equal(restored.pending(), 1);
  assert.equal(restored.apply(stopNew.turn, []), "duplicate");
  restored.observe({ ...first, id: "unrelated", at: start + 4 }, []);
  assert.equal(await restored.cycle(host), "deferred");
  assert.equal(restored.apply(correct.turn, [correct.change]), "stale");
  assert.equal(restored.pending(), 0);
  assert.deepEqual(restored.list().map((i) => [i.topic, i.state]), [["期刊", "stopped"]]);
  assert.equal(await restored.cycle(host), "idle");
});

test("a scoped explicit resume can follow the stop, even if it is classified first", (t) => {
  const { engine } = example(t);
  const resume = event(4, "恢复关注论文", "resume", "论文");
  engine.observe(initial.turn, [initial.change]);
  for (const e of [stop, ordinary, resume]) engine.observe(e.turn);
  for (const e of [resume, ordinary, stop]) engine.apply(e.turn, [e.change]);
  assert.equal(engine.pending(), 0);
  assert.equal(engine.list()[0]!.state, "active");
  assert.equal(engine.list()[0]!.excerpt, initial.change.excerpt);
});

test("a queued forget immediately hides the opening and never revives it on restart", async (t) => {
  const { engine, host, open } = example(t, {}, privateFile(t));
  engine.observe(initial.turn, [initial.change]);
  assert.equal(await engine.cycle(host), "accepted");
  assert.ok(engine.lastOpening());
  const earlier = event(2, "收到", "stop", "论文");
  const forget = event(3, "忘记论文", "forget", "论文");
  engine.observe(earlier.turn);
  assert.equal(engine.observe(forget.turn, [forget.change]), "queued");
  assert.equal(engine.lastOpening(), undefined);
  assert.deepEqual(engine.list(), []);
  engine.close();
  const restarted = open();
  assert.deepEqual(restarted.list(), []);
  assert.equal(restarted.apply(earlier.turn, []), "applied");
  assert.equal(restarted.pending(), 0);
  assert.deepEqual(restarted.list(), []);
  assert.equal(restarted.lastOpening(), undefined);
});

test("later classifications can arrive between gaps without crossing the first unresolved turn", async (t) => {
  const { engine, host } = example(t);
  const sameTime = { ...stop.turn, at: ordinary.turn.at };
  const later = event(4, "接下来聊阅读", "followup", "阅读");
  engine.observe(initial.turn, [initial.change]);
  for (const turn of [sameTime, ordinary.turn, later.turn]) engine.observe(turn);
  assert.equal(engine.apply(later.turn, [later.change]), "queued");
  assert.equal(engine.apply(ordinary.turn, [ordinary.change]), "queued");
  assert.equal(await engine.cycle(host), "deferred");
  assert.equal(engine.apply(sameTime, [stop.change]), "applied");
  assert.deepEqual(engine.list().map((i) => [i.topic, i.state]), [["论文", "stopped"], ["阅读", "active"]]);
  assert.equal(engine.pending(), 0);
});
