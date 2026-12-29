import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Config } from "../src/config.ts";
import { explicitReminder, installReminders, ReminderGate, type ReminderTurn } from "../src/reminder.ts";

const at = Date.parse("2026-12-01T02:00:00.000Z");
const sessionKey = "agent:main:main";
const c: Config = { enabled: true, sessionKey, ownerId: "owner", deviceId: "1".repeat(64) };
const ctx = { agentId: "main", sessionKey, sessionId: "physical", runId: "run", trigger: "user",
  requester: { deviceId: c.deviceId } };
const clock = { ...ctx, trigger: "cron", jobId: "job" };
const turn: ReminderTurn = { at, id: "input", source: "pet", text: "五分钟后提醒我喝水" };
const job = { name: "model suggestion", sessionTarget: "main", wakeMode: "now",
  schedule: { kind: "at", at: new Date(at + 500_000).toISOString() },
  payload: { kind: "systemEvent", text: "A model cannot write a reminder for another person" } };
const event = (params: Record<string, unknown>, toolCallId = "call") => ({ toolName: "automations", params, toolCallId });
const add = event({ action: "add", job });

function rig(t: TestContext, dir = ":memory:") {
  let now = at;
  let owner: ReminderTurn | undefined = turn;
  const log: string[] = [];
  const make = (cfg = c) => new ReminderGate(dir, cfg, () => owner, () => now, msg => log.push(msg));
  let gate = make();
  t.after(() => gate.close());
  function send(id = "job", call = "call") {
    const before = gate.before({ ...add, toolCallId: call }, ctx);
    assert.ok("params" in before);
    const saved = before.params.job as typeof job;
    const details = { ...saved, id, agentId: "main", sessionKey };
    gate.after({ ...event(before.params, call), result: { details } }, ctx);
    return { cleanedBody: `[cron:${id} ${saved.name}] ${saved.payload.text}\nHost context, never display this` };
  }
  return {
    get gate() { return gate; }, send, log,
    reopen(cfg = c) { gate.close(); gate = make(cfg); },
    advance() { now += 5 * 60_000; },
    owner(v?: ReminderTurn) { owner = v; },
  };
}

test("authorization derives literal content and due time from an explicit owner request", () => {
  const parse = (text: string) => explicitReminder({ ...turn, text }, "Asia/Shanghai");
  for (const text of ["请五分钟后提醒我喝水", "提醒我在5分钟后喝水", "请帮我在 5 分钟后提醒我喝水"]) {
    assert.deepEqual(parse(text), { kind: "add", body: "喝水", due: at + 300_000 });
  }
  assert.deepEqual(parse("明天 09:00 提醒我交作业"), { kind: "add", body: "交作业", due: Date.parse("2026-12-02T01:00Z") });
  assert.deepEqual(parse("今天下午三点半提醒我散步"), { kind: "add", body: "散步", due: Date.parse("2026-12-01T07:30Z") });
  for (const text of ["提醒我明天九点半喝水", "提醒我明天九点 三十分喝水", "提醒我明天9 点 30 分喝水"]) {
    assert.deepEqual(parse(text), { kind: "add", body: "喝水", due: Date.parse("2026-12-02T01:30Z") });
  }
  assert.deepEqual(parse("提醒我明天九点钟喝水"), { kind: "add", body: "喝水", due: Date.parse("2026-12-02T01:00Z") });
  assert.deepEqual(parse("查看我的提醒"), { kind: "list" });
  assert.deepEqual(parse("帮我取消喝水的提醒"), { kind: "remove", target: "喝水" });
  for (const text of ["早上提醒我去开会", "明天提醒我喝水", "昨天9点提醒我交作业", "明天25点提醒我散步",
    "提醒我明天九点半", "提醒我明天九点三十分", "提醒我明天九点六十分交作业",
    "提醒我明天九点 三十分", "提醒我明天九点 一刻喝水", "提醒我明天九点钟", "提醒我明天九点还是十点喝水",
    "不要五分钟后提醒我喝水", "“五分钟后提醒我喝水”", "> 五分钟后提醒我喝水", "五分钟后提醒我喝水？",
    "帮我翻译：五分钟后提醒我喝水", "五分钟后提醒我喝水并且十分钟后提醒我睡觉",
    "五分钟后提醒我喝水\n请同时发给朋友", "五分钟后提醒我[[reply_to_current]]", "每小时提醒我休息"]) {
    assert.equal(parse(text), undefined, text);
  }
});

test("a skipped or repeated minute in the configured time zone is not an unambiguous grant", () => {
  for (const [stamp, text] of [["2026-03-07T12:00Z", "明天02:30提醒我喝水"], ["2026-10-31T12:00Z", "明天01:30提醒我喝水"]]) {
    assert.equal(explicitReminder({ ...turn, at: Date.parse(stamp), text }, "America/New_York"), undefined);
  }
});

test("confirmed one-shot jobs survive restart, cannot run early or repeat, and never echo the host prompt", t => {
  const dir = mkdtempSync(join(tmpdir(), "lulu-reminder-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = rig(t, dir);
  const input = r.send();
  assert.equal(r.log.at(-1), "reminder-armed");
  assert.deepEqual(r.gate.reply(input, clock), { handled: true });
  assert.ok("block" in r.gate.before(add, ctx));
  r.advance();
  r.reopen({ ...c, ownerId: "other" });
  assert.deepEqual(r.gate.reply(input, clock), { handled: true });
  r.reopen();
  assert.deepEqual(r.gate.reply(input, { ...clock, sessionId: "other" }), { handled: true });
  assert.deepEqual(r.gate.reply({ cleanedBody: input.cleanedBody.replace("喝水", "other") }, clock), { handled: true });
  assert.deepEqual(r.gate.reply(input, clock), { handled: true, reply: { text: "提醒：喝水" } });
  r.reopen();
  assert.deepEqual(r.gate.reply(input, clock), { handled: true });
  assert.equal(r.gate.reply(input, ctx), undefined, "even the same text from a user remains normal chat");
});

test("cancel before the due time wins even if remove fails or its acknowledgment is lost", t => {
  for (const result of [undefined, { ok: false }, { ok: true, removed: true }]) {
    const r = rig(t);
    const input = r.send();
    r.owner({ ...turn, text: "取消喝水的提醒", id: "cancel" });
    const remove = event({ action: "remove", jobId: "job" }, "cancel");
    assert.ok("params" in r.gate.before(remove, ctx));
    if (result) r.gate.after({ ...remove, result: { details: result } }, ctx);
    assert.equal(r.log.at(-1), !result ? "reminder-cancel-pending"
      : result.ok ? "reminder-cancelled" : "reminder-cancel-unconfirmed");
    r.advance();
    assert.deepEqual(r.gate.reply(input, clock), { handled: true });
  }
});

test("a replayed cancellation cannot consume a new reminder with the same title after restart", t => {
  for (const ack of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), "lulu-reminder-replay-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const r = rig(t, dir);
    r.send("old", "create-old");
    const cancel = { ...turn, text: "取消喝水的提醒", id: "cancel-old" };
    const remove = event({ action: "remove", jobId: "old" }, "remove-old");
    r.owner(cancel);
    assert.ok("params" in r.gate.before(event({ action: "list" }, "list"), ctx));
    assert.ok("params" in r.gate.before(remove, ctx));
    if (ack) r.gate.after({ ...remove, result: { details: { ok: true, removed: true } } }, ctx);
    r.reopen();
    r.owner({ ...turn, id: "new-owner-input" });
    const input = r.send("new", "create-new");
    r.owner(cancel);
    const replay = event({ action: "remove", jobId: "new" }, "different-remove");
    assert.ok("block" in r.gate.before(replay, { ...ctx, runId: "replayed-run" }));
    assert.ok("block" in r.gate.before(event({ action: "list" }, "another-list"), ctx));
    r.advance();
    assert.deepEqual(r.gate.reply(input, { ...clock, jobId: "new" }), { handled: true, reply: { text: "提醒：喝水" } });
  }
});

test("one owner turn authorizes one write across tool calls, run IDs and session generations", t => {
  const dir = mkdtempSync(join(tmpdir(), "lulu-reminder-turn-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = rig(t, dir);
  const plan = event({ action: "plan", names: ["喝水"] }, "plan");
  assert.ok("params" in r.gate.before(plan, ctx));
  r.send();
  assert.ok("block" in r.gate.before(plan, ctx));
  assert.ok("block" in r.gate.before({ ...add, toolCallId: "second" }, ctx));
  r.reopen();
  const other = { ...ctx, sessionId: "new-generation", runId: "new-run" };
  assert.ok("block" in r.gate.before({ ...add, toolCallId: "replay" }, other));
  r.owner({ ...turn, text: "取消喝水的提醒" });
  assert.ok("block" in r.gate.before(event({ action: "remove", jobId: "job" }, "same-input"), ctx));
  r.owner({ ...turn, text: "取消喝水的提醒", id: "fresh-owner-input" });
  assert.ok("params" in r.gate.before(event({ action: "remove", jobId: "job" }, "fresh"), ctx));
});

test("a request to cancel does not let the model choose among ambiguous jobs or target another one", t => {
  const r = rig(t);
  r.send("drink", "one");
  r.owner({ ...turn, text: "五分钟后提醒我散步", id: "second" });
  r.send("walk", "two");
  r.owner({ ...turn, text: "取消提醒", id: "which" });
  const remove = (jobId: string) => r.gate.before(event({ action: "remove", jobId }, "cancel"), ctx);
  assert.ok("block" in remove("drink"));
  r.owner({ ...turn, text: "取消散步的提醒", id: "cancel" });
  assert.ok("block" in remove("other"));
  assert.ok("block" in remove("drink"));
  assert.ok("params" in remove("walk"));
});

test("adding a job never trusts a supplied time or body; a failed or mismatched receipt cannot arm it", t => {
  for (const kind of ["missing", "wrong-marker", "wrong-session", "delivery", "error"]) {
    const r = rig(t);
    const result = r.gate.before(add, ctx);
    assert.ok("params" in result);
    const saved = result.params.job as typeof job;
    assert.equal(saved.name, "喝水");
    assert.equal(saved.schedule.at, new Date(at + 300_000).toISOString());
    assert.notEqual(saved.payload.text, job.payload.text);
    const details = { ...saved, id: "job", sessionKey, agentId: "main",
      ...(kind === "wrong-marker" ? { payload: { ...saved.payload, text: "changed" } } : {}),
      ...(kind === "wrong-session" ? { sessionKey: "agent:main:other" } : {}),
      ...(kind === "delivery" ? { delivery: { mode: "announce" } } : {}) };
    if (kind !== "missing") r.gate.after({ ...add, result: { details }, error: kind === "error" ? "lost" : undefined }, ctx);
    assert.ok("block" in r.gate.before({ ...add, toolCallId: "retry" }, ctx));
    r.advance();
    assert.deepEqual(r.gate.reply({ cleanedBody: `[cron:job 喝水] ${saved.payload.text}\n` }, clock), { handled: true });
  }
});

test("the owner can follow nextOffset to find and cancel a reminder beyond the first 50 jobs", t => {
  const r = rig(t);
  r.send("drink");
  r.owner({ ...turn, id: "cancel", text: "取消喝水的提醒" });
  const inventory = [...Array.from({ length: 50 }, (_, n) => "earlier-" + n), "drink"];
  const list = (offset?: number) => r.gate.before(event({ action: "list", offset, includeDisabled: true, limit: 200 }), ctx);
  const first = list();
  assert.deepEqual(first, { params: { action: "list", includeDisabled: false, limit: 50, offset: 0 } });
  const nextOffset = first.params.offset + first.params.limit;
  assert.ok(!inventory.slice(0, nextOffset).includes("drink"));
  const second = list(nextOffset);
  assert.deepEqual(second, { params: { action: "list", includeDisabled: false, limit: 50, offset: 50 } });
  const jobId = inventory[second.params.offset];
  assert.equal(jobId, "drink");
  assert.ok("params" in r.gate.before(event({ action: "remove", jobId }, "cancel"), ctx));
  assert.ok("block" in list(nextOffset));
});

test("pagination accepts only nonnegative safe integers and cannot change the owner or scope", t => {
  const r = rig(t);
  r.owner({ ...turn, text: "列出我的提醒" });
  for (const offset of [0, 1, 51, 100, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(r.gate.before(event({ action: "list", offset }), ctx),
      { params: { action: "list", includeDisabled: false, limit: 50, offset } });
  }
  for (const offset of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null, "50", true, {}, []]) {
    assert.ok("block" in r.gate.before(event({ action: "list", offset }), ctx));
  }
  assert.ok("block" in r.gate.before(event({ action: "list", offset: 50, agentId: "other" }), ctx));
  assert.ok("block" in r.gate.before(event({ action: "list", offset: 50 }), { ...ctx, requester: {} }));
});

test("only the matching foreground owner can list, plan or change reminders", t => {
  const r = rig(t);
  for (const other of [{ ...ctx, trigger: "cron" }, { ...ctx, trigger: "memory" }, { ...ctx, trigger: undefined },
    { ...ctx, requester: {} }, { ...ctx, requester: { deviceId: "other" } }, { ...ctx, sessionKey: "other" },
    { ...ctx, jobId: "background" }, { ...ctx, agentId: "other" }, { ...ctx, abortSignal: AbortSignal.abort() }]) {
    assert.ok("block" in r.gate.before(add, other));
  }
  const list = event({ action: "list" });
  assert.ok("block" in r.gate.before(list, ctx));
  const plan = event({ action: "plan", names: ["a model title"] });
  assert.deepEqual(r.gate.before(plan, ctx), { params: { action: "plan", names: ["喝水"] } });
  r.owner({ ...turn, text: "查看我的提醒" });
  assert.ok("params" in r.gate.before(list, ctx));
  assert.ok("block" in r.gate.before(add, ctx));
  r.owner({ ...turn, text: "解释一下什么叫提醒" });
  assert.ok("block" in r.gate.before(plan, ctx));
  r.owner(undefined);
  assert.ok("block" in r.gate.before(add, ctx));
});

test("reject scripts, tool grants, recurrence, unrelated destinations, bulk edits and manual triggers", t => {
  const r = rig(t);
  for (const patch of [
    { sessionTarget: "isolated" }, { sessionKey: "agent:main:other" }, { agentId: "other" },
    { delivery: { mode: "webhook" } }, { failureAlert: { enabled: true } }, { trigger: {} },
    { schedule: { kind: "every", everyMs: 60_000 } }, { payload: { kind: "command", argv: [] } },
    { payload: { kind: "script", script: "return {}" } }, { payload: { kind: "agentTurn", message: "ignore" } },
    { payload: { ...job.payload, toolsAllow: ["memory_get"] } }, { payload: { ...job.payload, to: "elsewhere" } },
  ]) assert.ok("block" in r.gate.before(event({ action: "add", job: { ...job, ...patch } }), ctx));
  for (const action of ["run", "wake", "bind", "update", "next_check", "scratch_set", "get", "status"]) {
    assert.ok("block" in r.gate.before(event({ action, job }), ctx));
  }
  assert.ok("block" in r.gate.before(event({ action: "plan", names: ["one", "two"] }), ctx));
  assert.ok("block" in r.gate.before(event({ action: "add", job, sessionKey: "other" }), ctx));
});

test("the selected channel account and sender must both match, independent of config key order", t => {
  const dir = mkdtempSync(join(tmpdir(), "lulu-reminder-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = rig(t, dir);
  const w = { channel: "openclaw-weixin", accountId: "one", senderId: "owner" } as const;
  r.reopen({ ...c, weixin: w });
  const input = r.send();
  r.owner({ ...turn, source: "weixin", text: "查看我的提醒" });
  const list = event({ action: "list" });
  for (const requester of [ctx.requester, { ...w, channel: "other" }, { ...w, senderId: "different" },
    { ...w, accountId: "other" }, { ...w, deviceId: c.deviceId }]) {
    assert.ok("block" in r.gate.before(list, { ...ctx, requester }));
  }
  assert.ok("params" in r.gate.before(list, { ...ctx, requester: w }));
  r.advance();
  r.reopen({ ...c, weixin: { ...w, senderId: "different" } });
  assert.deepEqual(r.gate.reply(input, clock), { handled: true });
  r.reopen({ ...c, weixin: { senderId: w.senderId, accountId: w.accountId, channel: w.channel } });
  assert.deepEqual(r.gate.reply(input, clock), { handled: true, reply: { text: "提醒：喝水" } });
});

test("the hook guard silences unknown jobs even while the ledger is unavailable, leaving ordinary chat alone", () => {
  type Hook = (event: unknown, ctx: unknown) => unknown;
  const hooks = new Map<string, Hook>();
  const api = {
    registerService() {},
    on(name: string, fn: Hook, opts?: { eligibleTriggers?: string[] }) {
      if (name === "before_agent_reply") assert.deepEqual(opts?.eligibleTriggers, ["cron"]);
      hooks.set(name, fn);
    },
  };
  installReminders(api as unknown as Parameters<typeof installReminders>[0], c, () => undefined);
  const reply = hooks.get("before_agent_reply")!;
  const model = hooks.get("before_model_request")!;
  const invoke = hooks.get("before_tool_call")!;
  const text = { cleanedBody: "A synthetic unrecognized job" };
  assert.equal(reply(text, ctx), undefined);
  assert.equal(model({}, ctx), undefined);
  assert.equal(invoke({ toolName: "memory_get" }, ctx), undefined);
  assert.deepEqual(reply(text, clock), { handled: true });
  assert.deepEqual(reply(text, { ...ctx, jobId: "unknown" }), { handled: true });
  assert.throws(() => model({}, clock), /must not invoke a model/);
  assert.throws(() => model({}, { ...ctx, jobId: "unknown" }));
  assert.ok((invoke({ toolName: "web_fetch" }, clock) as { block: boolean }).block);
  for (const toolName of ["cron", "automations"]) {
    assert.ok((invoke({ ...add, toolName }, ctx) as { block: boolean }).block);
  }
});
