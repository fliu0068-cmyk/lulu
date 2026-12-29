import assert from "node:assert/strict";
import test from "node:test";
import { Initiative, type Host, type Opening } from "../index.ts";

import { first, scope, start, watch } from "./support.ts";

test("an actual owner turn may be classified asynchronously, once", (t) => {
  const engine = new Initiative({ ...scope, file: ":memory:", now: () => start });
  t.after(() => engine.close());
  assert.equal(engine.observe({ ...first, source: "assistant" }, [watch]), "ignored");
  assert.equal(engine.observe({ ...first, owner: "someone-else" }, [watch]), "ignored");
  assert.equal(engine.observe(first), "pending");
  assert.equal(engine.pending(), 1);
  assert.equal(engine.apply(first, [watch]), "applied");
  assert.equal(engine.apply(first, [watch]), "duplicate");
  assert.equal(engine.pending(), 0);
  assert.deepEqual(engine.list().map((i) => i.topic), ["可解释性"]);
});

test("no opening is possible while an owner correction is outstanding", async (t) => {
  const now = start + 3_600_000;
  const engine = new Initiative({ ...scope, file: ":memory:", now: () => now });
  t.after(() => engine.close());
  const sent: Opening[] = [];
  const host: Host = {
    attention: () => "idle",
    decide: () => ({ action: "say", text: "继续聊上次的问题吗？" }),
    publish: (opening) => { sent.push(opening); return "accepted"; },
  };
  engine.observe(first, [{ ...watch, action: "followup" }]);
  const pending = { ...first, id: "two", at: start + 1, text: "停止关注可解释性" };
  engine.observe(pending);
  engine.observe({ ...first, id: "three", at: start + 2, text: "好的" }, []);
  assert.equal(engine.pending(), 1);
  assert.equal(await engine.cycle(host), "deferred");
  engine.apply(pending, [{ action: "stop", topic: watch.topic, excerpt: pending.text }]);
  assert.equal(await engine.cycle(host), "idle");
  assert.deepEqual(sent, []);
});
