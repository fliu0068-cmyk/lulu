import assert from "node:assert/strict";
import test from "node:test";
import type { Host, Interest, Original, View } from "../index.ts";
import { example, first, hour, privateFile, start, watch } from "./support.ts";

test("an update reopens the original and publishes only the latest verified edition", async (t) => {
  const { engine, host, reads, sent, clock, control } = example(t, { cooldownMs: 0 });
  engine.observe(first, [watch]);
  const wrongEdition = { ...host, recheck: (source: Original) => ({ ...source, version: "v3" }) };
  assert.equal(await engine.cycle(wrongEdition), "changed");
  assert.equal(sent.length, 0);
  clock.at += hour;
  assert.equal(await engine.cycle(host), "accepted");
  assert.deepEqual(reads, [watch.topic, watch.topic, sent[0]!.original!.url]);
  assert.equal(sent[0]!.kind, "update");
  assert.equal(sent[0]!.original!.version, "v2");
  assert.equal(engine.lastOpening()?.id, sent[0]!.id);
  assert.equal(engine.lastOpening()?.text, sent[0]!.text);
  clock.at += hour;
  assert.equal(await engine.cycle(host), "skipped");
  assert.equal(sent.length, 1);
  control("forget");
  assert.equal(engine.lastOpening(), undefined);
  assert.equal(engine.receipts()[0]!.receipt, "accepted");
});

test("stale, unsupported, changed or unverified originals never publish", async (t) => {
  const { engine, host, source, sent, clock } = example(t, { quietStart: 0, quietEnd: 0 });
  engine.observe(first, [watch]);
  const failures: Partial<Host>[] = [
    { research: () => null },
    { research: () => ({ ...source(), fetchedAt: clock.at - hour }) },
    { research: () => ({ ...source(), url: "http://example.org/a" }) },
    { research: () => ({ ...source(), url: "https://127.0.0.1/a" }) },
    { research: () => ({ ...source(), url: "https://publisher.example/a?q=private" }) },
    { research: () => ({ ...source(), excerpt: "" }) },
    { recheck: () => null },
    { recheck: () => ({ ...source(), excerpt: "网页已变更" }) },
    { recheck: () => ({ ...source(), url: "https://publisher.example/other" }) },
    { recheck: () => ({ ...source(), fetchedAt: clock.at - 1 }) },
    { verify: () => false },
    { decide: () => ({ action: "say", text: "" }) },
  ];
  for (const failure of failures) {
    assert.ok(["changed", "skipped"].includes(await engine.cycle({ ...host, ...failure })));
    clock.at += hour;
  }
  assert.equal(sent.length, 0);
  assert.deepEqual(engine.receipts(), []);
});

test("the host can postpone one review without starving an unrelated topic", async (t) => {
  const { engine, host, clock, sent } = example(t);
  engine.observe({ ...first, text: first.text + "下次讲样本" }, [
    watch, { action: "followup", topic: "样本", excerpt: "下次讲样本", dueAt: start + 1 },
  ]);
  const until = clock.at + 5 * hour;
  assert.equal(await engine.cycle({ ...host, decide: () => ({ action: "defer", until }) }), "deferred");
  assert.equal(engine.list().find((i) => i.topic === watch.topic)?.dueAt, until);
  assert.equal(await engine.cycle(host), "accepted");
  assert.equal(sent[0]!.kind, "followup");
  assert.equal(engine.list().find((i) => i.topic === "样本")?.state, "resolved");
  clock.at = until;
  assert.equal(await engine.cycle(host), "accepted");
  assert.deepEqual(sent.map((m) => m.kind), ["followup", "update"]);
});

test("two unfinished matters in one owner turn have different publication identities", async (t) => {
  const { engine, host, sent, reads } = example(t, { cooldownMs: 0 });
  engine.observe({ ...first, text: first.text + "之后聊预算" }, [
    { ...watch, action: "followup" }, { action: "followup", topic: "预算", excerpt: "之后聊预算" },
  ]);
  assert.equal(await engine.cycle(host), "accepted");
  assert.equal(await engine.cycle(host), "accepted");
  assert.notEqual(sent[0]!.id, sent[1]!.id);
  assert.deepEqual(reads, []);
});

test("social openings use a separate opt-in and persona, never creating an owner interest", async (t) => {
  const { engine, host, open, clock, reads, sent } = example(t, { social: true }, privateFile(t));
  const persona = { interests: ["声学", "音乐"], mood: "好奇", reflection: "什么时候声音会形成和弦？" };
  engine.setPersona(persona);
  persona.interests.push("later");
  assert.equal(await engine.cycle(host), "deferred"); // No authentic owner contact.
  engine.observe(first, []);
  engine.close();
  const next = open();
  assert.deepEqual(next.persona().interests, ["声学", "音乐"]);
  assert.equal(next.persona().mood, "好奇");
  const views: View[] = [];
  const social: Host = { ...host, decide(view) {
    views.push(view);
    return { action: "say", text: view.persona.reflection };
  } };
  assert.equal(await next.cycle(social), "accepted");
  assert.equal(sent[0]!.kind, "social");
  assert.equal(sent[0]!.text, persona.reflection);
  assert.equal(views[0]!.interest, undefined);
  assert.equal(views[0]!.original, undefined);
  assert.deepEqual(next.list(), []);
  assert.deepEqual(reads, []);
  clock.at += 4 * hour;
  assert.equal(await next.cycle(social), "idle");
  clock.at += 20 * hour;
  assert.equal(await next.cycle(social), "accepted");
  assert.notEqual(sent[0]!.id, sent[1]!.id);
});

test("the optional allowance never consumes a host reminder", async (t) => {
  const { engine, host, clock, sent } = example(t, { dailyLimit: 1, social: true, cooldownMs: 0 });
  const reminder = { due: clock.at, ticks: 0 };
  const wakeHost = async () => {
    if (reminder.due <= clock.at && reminder.ticks === 0) reminder.ticks++;
    return engine.cycle(host);
  };
  engine.observe(first, [{ ...watch, action: "followup" }]);
  assert.equal(await wakeHost(), "accepted");
  assert.equal(await wakeHost(), "deferred");
  assert.equal(reminder.ticks, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.kind, "followup");
  clock.at += 24 * hour;
  assert.equal(await wakeHost(), "accepted");
  assert.equal(sent[1]!.kind, "social");
  assert.equal(reminder.ticks, 1);
});

test("disabled kinds, unknown attention, quiet periods and cooldown reject unwanted openings", async (t) => {
  const off = example(t, { updates: false, followups: false });
  off.engine.observe(first, [watch]);
  assert.equal(await off.engine.cycle(off.host), "idle");
  const { engine, host, clock, sent, reads } = example(t, { social: true });
  engine.observe(first, [watch]);
  clock.at = start + 1;
  assert.equal(await engine.cycle(host), "deferred");
  clock.at = start + hour;
  assert.equal(await engine.cycle({ ...host, attention: () => "unknown" }), "deferred");
  assert.equal(await engine.cycle({ ...host, attention: () => "busy" }), "deferred");
  clock.at = start + 10 * hour; // 22:00 in the selected time zone.
  assert.equal(await engine.cycle(host), "deferred");
  assert.deepEqual(reads, []);
  clock.at = start + 20 * hour; // 08:00 on the next day.
  assert.equal(await engine.cycle(host), "accepted");
  clock.at += hour;
  assert.equal(await engine.cycle(host), "deferred");
  assert.equal(sent.length, 1);
});

test("activity that starts during the model call or an expired interest vetoes a draft", async (t) => {
  const { engine, host, sent, clock } = example(t);
  engine.observe(first, [{ ...watch, until: clock.at + 2 * hour }]);
  let idle = true;
  const race: Host = {
    ...host,
    attention: () => idle ? "idle" : "busy",
    decide: () => { idle = false; return { action: "say", text: "更新" }; },
  };
  assert.equal(await engine.cycle(race), "deferred");
  clock.at += hour;
  const delayed: Host = {
    ...host, verify: () => { clock.at += hour; return true; },
  };
  assert.equal(await engine.cycle(delayed), "changed");
  assert.equal(engine.list()[0]!.state, "expired");
  assert.deepEqual(sent, []);
});

test("a provider cannot mutate the evidence or the stored decision by changing an input object", async (t) => {
  const { engine, host, source } = example(t);
  engine.observe(first, [watch]);
  const result = await engine.cycle({
    ...host,
    research: (item: Interest) => { item.topic = "wrong"; return source(); },
    decide: (view) => {
      view.persona.mood = "wrong";
      view.interest!.topic = "wrong";
      view.original!.title = "wrong";
      return { action: "say", text: "新版本" };
    },
    publish: (message) => { message.text = "wrong"; return "accepted"; },
  });
  assert.equal(result, "accepted");
  assert.equal(engine.list()[0]!.topic, watch.topic);
  assert.equal(engine.lastOpening()?.text, "新版本");
  assert.equal(engine.persona().mood, "curious");
});
