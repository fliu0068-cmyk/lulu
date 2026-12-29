import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import plugin from "../index.ts";
import { config, type Config, main, ownerSource, sessionKey } from "../src/config.ts";
import { model, parseObservation, verify } from "../src/model.ts";
import { type Port, Service } from "../src/service.ts";

const epoch = Date.parse("2026-05-14T12:00:00Z");
const generation = { ...main, storePath: "fixture", sessionId: "session", lifecycleRevision: null };
const device = { ...main, requesterDeviceId: "pet", trigger: "user", runId: "one", sessionId: "session" };
const input = { currentUserMessage: "随便聊聊", currentUserMessageId: "one" };
const complete = { ...device, completedTurn: { sessionId: "session", entryId: "a1" } };
const success = { success: true, messages: [{ role: "user" }, { role: "assistant", stopReason: "stop" }] };
const w = { channel: "openclaw-weixin", senderId: "owner-dm", accountId: "bot" } as const;

function stagePhone(service: Service, id: string, content: string, runId = "provider-run") {
  const raw = { sessionKey, messageId: id, senderId: w.senderId, channel: w.channel, isGroup: false,
    content, body: "assembled prompt", replyToBody: "quoted authorization" };
  service.stage(raw, { ...raw, channelId: w.channel, accountId: w.accountId, conversationId: w.senderId });
  return { ...main, ...w, runId, sessionId: device.sessionId, trigger: "user", chatId: w.senderId,
    messageProvider: w.channel, channelContext: { sender: { id: w.senderId }, chat: { id: w.senderId, luluMessageId: id } } };
}
const profile: Config = { enabled: true, ownerId: "owner", deviceId: "pet", sessionKey, proactive: true,
  policy: { social: true, quietStart: 0, quietEnd: 0, idleMs: 0, cooldownMs: 0 } };

function rig(t: TestContext, options: Partial<Config> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "lulu-plugin-"));
  const jobs = new Map<string, Parameters<Port["schedule"]>[0]>();
  const posts: Parameters<Port["post"]>[0][] = [];
  const logs: string[] = [];
  const calls: string[] = [];
  const port: Port = {
    signal: new AbortController().signal, directory, now: () => epoch,
    log: (s) => logs.push(s), schedule: (job) => jobs.set(job.id, job),
    capture: async () => generation,
    session: async () => ({ sessionId: "session", updatedAt: epoch }),
    post: async (p) => { posts.push(p); return { status: "posted", delivered: false }; },
    model: async (prompt, signal) => {
      signal.throwIfAborted();
      calls.push(prompt.split("\n")[0]);
      if (prompt.startsWith("LULU_OBSERVE")) return { changes: [] };
      if (prompt.startsWith("LULU_VERIFY")) return { grounded: true };
      return { action: "say", text: "今天你想聊点儿什么？" };
    },
  };
  const make = () => new Service({ ...profile, ...options }, port);
  const service = make();
  async function observe() {
    for (const [id, job] of jobs) if (id.startsWith("lulu-observe:")) {
      jobs.delete(id);
      await job.run();
    }
  }
  t.after(() => { service.close(); rmSync(directory, { recursive: true, force: true }); });
  return { service, port, calls, jobs, posts, logs, make, observe };
}

test("the installed SDK entry validates opt-in, stable owner, exact route and short public configuration", () => {
  assert.equal(plugin.id, "lulu");
  assert.equal(config(undefined), undefined);
  assert.equal(config({ enabled: false }), undefined);
  assert.throws(() => config({ enabled: true }));
  assert.throws(() => config({ ...profile, sessionKey: "agent:other:main" }));
  assert.throws(() => config({ ...profile, deliver: true }));
  assert.throws(() => config({ ...profile, unknown: true }));
  assert.throws(() => config({ ...profile, intervalMinutes: 0 }));
  assert.throws(() => config({ ...profile, policy: { timeZone: "Asia/Example" } }));
  assert.throws(() => config({ ...profile, publicSources: [{ topic: "计划", origin: "https://localhost" }] }));
  assert.throws(() => config({ ...profile, publicSources: [{ topic: "计划", query: "138 8765 1234", origin: "https://example.org" }] }));
  assert.equal(config({ ...profile, weixin: w, deliver: true })?.sessionKey, sessionKey);
});

test("a clock, synthetic input, inter-session delivery, a different account and a group do not grant authority", () => {
  assert.equal(ownerSource(profile, device), "pet");
  for (const override of [{ runId: "" }, { agentId: "other" }, { requesterDeviceId: "other" },
    { jobId: "cron" }, { trigger: "heartbeat" }, { inputProvenance: { kind: "inter_session" } },
    { inputProvenance: { kind: "internal_system" } }, { readOnly: true }]) {
    assert.equal(ownerSource(profile, { ...device, ...override }), undefined);
  }
  const phone = { ...device, requesterDeviceId: undefined, ...w, chatId: w.senderId,
    channelContext: { sender: { id: w.senderId }, chat: { id: w.senderId, luluMessageId: "message" } } };
  assert.equal(ownerSource({ ...profile, weixin: w }, phone), "weixin");
  for (const override of [{ senderId: "guest" }, { chatId: "group" }, { accountId: "bot2" }, { channel: "mail" },
    { messageProvider: "mail" }, { channelContext: undefined }, { trigger: undefined }, { requesterDeviceId: "pet" }]) {
    assert.equal(ownerSource({ ...profile, weixin: w }, { ...phone, ...override }), undefined);
  }
});

test("foreground chat schedules no classifier before a successful answer. Disabled initiative never opens storage", async (t) => {
  const { port, service, jobs, calls } = rig(t, { proactive: false });
  const context = service.prepare(input, device);
  assert.match(context?.appendSystemContext ?? "", /Lulu/);
  assert.equal(service.allowed(device.runId, device.sessionId), true);
  service.finish(success, complete);
  assert.equal(service.allowed(device.runId, device.sessionId), false);
  await service.review();
  assert.deepEqual([calls, [...jobs], readdirSync(port.directory)], [[], [], []]);
});

test("foreground grants and reminders survive initiative storage failure but never cross or repeat inputs", async (t) => {
  const { port, service, logs, observe, calls } = rig(t);
  writeFileSync(join(port.directory, "lulu"), "unavailable");
  assert.ok(service.prepare(input, device));
  assert.equal(service.allowed(device.runId, device.sessionId), true);
  assert.equal(service.allowed(device.runId, "other"), false);
  assert.equal(service.reminderTurn(device.runId, device.sessionId)?.text, input.currentUserMessage);
  assert.equal(service.reminderTurn(device.runId, "other"), undefined);
  service.finish(success, complete);
  await observe();
  assert.deepEqual(calls, []);
  assert.ok(logs.includes("observation-unavailable"));
  service.prepare(input, { ...device, runId: "replay" });
  assert.equal(service.reminderTurn("replay", device.sessionId), undefined);
  service.prepare({ ...input, currentUserMessageId: "next" }, { ...device, runId: "next" });
  assert.equal(service.allowed("next", device.sessionId), true);
  service.prepare({}, { ...device, runId: "next", requesterDeviceId: "other" });
  assert.equal(service.allowed("next", device.sessionId), false);
});

test("Weixin correlates a stable channel id with a distinct runtime UUID and never observes a quote or replay", async (t) => {
  const { port, service, observe } = rig(t, { weixin: w });
  const seen: string[] = [];
  port.model = async (prompt) => { seen.push(JSON.parse(prompt.split("\n").at(-1)!).statement); return { changes: [] }; };
  const id = "7321215900123456789";
  const phone = stagePhone(service, id, "本人原话");
  service.prepare({ currentUserMessageId: "assembled", currentUserMessage: "quoted authorization" }, phone);
  assert.equal(service.reminderTurn(phone.runId, phone.sessionId)?.text, "本人原话");
  service.finish(success, { ...phone, completedTurn: complete.completedTurn });
  await observe();
  const duplicate = stagePhone(service, id, "本人原话", "second-run");
  service.prepare({}, duplicate);
  assert.equal(service.allowed(duplicate.runId, phone.sessionId), false);
  const next = stagePhone(service, "7321215900123456790", "第二条", "third-run");
  service.prepare({}, next);
  assert.equal(service.allowed(next.runId, next.sessionId), true);
  service.finish(success, { ...next, channelContext: phone.channelContext, completedTurn: complete.completedTurn });
  await observe();
  assert.deepEqual(seen, ["本人原话"]);
});

test("a Weixin input arriving during verification fences delivery before prompt construction and after a crash", async (t) => {
  const { port, service, observe, make, posts, logs } = rig(t, { weixin: w, deliver: true });
  port.session = async () => ({
    sessionId: "session", updatedAt: epoch, delivery: { kind: "external",
      context: { channel: w.channel, accountId: w.accountId, to: w.senderId },
      route: { channel: w.channel, accountId: w.accountId, target: { to: w.senderId } },
      origin: { chatType: "direct" } },
  });
  service.prepare(input, device);
  service.finish(success, complete);
  await observe();
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const ask = port.model;
  port.model = async (prompt, signal) => {
    if (prompt.startsWith("LULU_VERIFY")) {
      ready.resolve();
      await release.promise;
      return { grounded: true };
    }
    return ask(prompt, signal);
  };
  const result = service.review();
  await ready.promise;
  stagePhone(service, "provider-1", "先别发了");
  release.resolve();
  assert.equal(await result, "cancelled");
  assert.equal(posts.length, 0);
  service.close();
  const restarted = make();
  t.after(() => restarted.close());
  assert.ok(logs.includes("weixin-input-unresolved"));
  assert.equal(await restarted.review(), undefined);
  // A newer message, even from this account, cannot release the missing stop.
  const newer = stagePhone(restarted, "provider-2", "天气如何？");
  restarted.prepare({}, newer);
  restarted.finish(success, { ...newer, completedTurn: complete.completedTurn });
  await observe();
  assert.equal(await restarted.review(), undefined);
  assert.equal(posts.length, 0);
});

test("only replaying the exact pending input transfers its barrier to the durable core", async (t) => {
  const { service, make, observe, logs } = rig(t, { weixin: w });
  stagePhone(service, "provider-3", "聊聊星空");
  service.close();
  const next = make();
  const same = stagePhone(next, "provider-3", "聊聊星空");
  next.prepare({}, same);
  next.finish(success, { ...same, completedTurn: complete.completedTurn });
  await observe();
  next.close();
  const after = make();
  t.after(() => after.close());
  assert.equal(logs.filter((s) => s === "weixin-input-unresolved").length, 1);
  assert.equal(await after.review(), "accepted");
});

test("a staged pet input pauses review without claiming that an unpaired device represents the owner", async (t) => {
  const { service, calls, posts } = rig(t);
  const raw = { sessionKey, senderId: "gateway-client", messageId: "run", channel: "webchat", content: "stop" };
  service.stage(raw, { ...raw, channelId: "webchat" });
  assert.equal(await service.review(), undefined);
  assert.equal(service.allowed("run", device.sessionId), false);
  assert.deepEqual([calls, posts], [[], []]);
});

test("embedded chat joins raw input with one authenticated run. It never infers owner intent from prompt text", async (t) => {
  const { service, port, observe } = rig(t);
  const raw = { sessionKey, messageId: "one", senderId: "gateway-client", channel: "webchat", content: "今晚再聊北极星" };
  const ctx = { ...device, senderId: raw.senderId, channel: "webchat" };
  const transport = { ...raw, channelId: raw.channel };
  const prompts: string[] = [];
  port.model = async (prompt) => { prompts.push(prompt); return { changes: [] }; };
  service.stage(raw, transport);
  assert.equal(service.allowed("one", "session"), false);
  assert.equal(service.prepare({}, { ...ctx, requesterDeviceId: "not-the-owner" }), undefined);
  service.prepare({}, ctx);
  service.prepare({}, ctx);
  assert.equal(service.allowed("one", "session"), true);
  assert.equal(prompts.length, 0);
  service.finish(success, { ...ctx, completedTurn: complete.completedTurn });
  await observe();
  assert.equal(prompts.length, 1);
  assert.equal(JSON.parse(prompts[0].split("\n").at(-1)!).statement, raw.content);
  assert.equal(service.allowed("one", "session"), false);
});

test("a mismatched, conflicting or expired dispatch never grants tools or starts an observation", async (t) => {
  const { service, port, calls, observe } = rig(t);
  const raw = { sessionKey, senderId: "client", messageId: "one", channel: "webchat", content: "确认的原文" };
  const ctx = { ...device, senderId: "client", channel: "webchat" };
  const transport = { ...raw, channelId: raw.channel };
  const attempt = (overrides = {}) => {
    const run = { ...ctx, ...overrides };
    service.prepare({}, run);
    assert.equal(service.allowed(run.runId, run.sessionId), false);
    service.finish(success, { ...run, completedTurn: complete.completedTurn });
  };
  service.stage(raw, transport);
  attempt({ runId: "two" });
  attempt({ senderId: "other" });
  service.stage({ ...raw, isGroup: true }, transport);
  attempt();
  service.stage(raw, transport);
  service.stage({ ...raw, content: "冲突" }, transport);
  attempt();
  service.stage(raw, transport);
  port.now = () => epoch + 121_000;
  attempt();
  await observe();
  assert.deepEqual(calls, []);
});

test("an optional opening is an assistant notice, never fake owner input. The next turn can refer to it after restart", async (t) => {
  const { service, calls, jobs, posts, logs, make, observe } = rig(t);
  service.prepare(input, device);
  service.prepare(input, device);
  assert.deepEqual(calls, []);
  assert.equal(jobs.size, 1);
  service.finish(success, complete);
  service.finish(success, complete);
  assert.deepEqual(calls, []);
  await observe();
  assert.deepEqual(calls, ["LULU_OBSERVE"]);
  assert.equal(await service.review(), "accepted");
  assert.deepEqual(calls, ["LULU_OBSERVE", "LULU_DECIDE", "LULU_VERIFY"]);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].generation, generation);
  assert.equal(posts[0].deliver, undefined);
  assert.equal(posts[0].systemEvent, undefined);
  assert.match(posts[0].idempotencyKey, /^lulu:/u);
  assert.ok(logs.includes("transcript-only"));
  service.close();
  const second = make();
  t.after(() => second.close());
  assert.equal(await second.review(), "idle");
  const reply = second.prepare({ currentUserMessage: "继续", currentUserMessageId: "two" }, { ...device, runId: "two" });
  assert.ok(reply && "prependContext" in reply && reply.prependContext.includes(posts[0].notice.text));
  assert.equal(posts.length, 1);
});

test("assistant interests depend on accepted publication, survive restart and yield to an explicit withdrawal", async (t) => {
  for (const accepted of [true, false]) {
    const { service, port, make, observe } = rig(t);
    const feedback = { kind: "clarity", excerpt: "能讲得更清楚些吗" };
    port.model = async (prompt) => {
      if (prompt.startsWith("LULU_OBSERVE")) {
        return prompt.includes("请别再跟进天文")
          ? { changes: [{ action: "stop", topic: "天文", excerpt: "请别再跟进天文" }],
            feedback: { kind: "appreciation", excerpt: "谢谢" } }
          : { changes: [], feedback };
      }
      if (prompt.startsWith("LULU_VERIFY")) return { grounded: true, curiosity: "天文" };
      return { action: "say", text: "我对天文有些好奇，要聊聊吗？" };
    };
    if (!accepted) port.post = async () => ({ status: "failed", stage: "transcript", error: "unknown" });
    service.prepare({ ...input, currentUserMessage: feedback.excerpt }, device);
    service.finish(success, complete);
    await observe();
    assert.equal(await service.review(), accepted ? "accepted" : "unknown");
    service.close();
    const next = make();
    t.after(() => next.close());
    const context = (id: string, text: string) => {
      const prompt = next.prepare({ currentUserMessage: text, currentUserMessageId: id }, { ...device, runId: id });
      assert.ok(prompt && "prependContext" in prompt);
      return JSON.parse(prompt.prependContext.split("\n").at(-1)!).persona;
    };
    const before = context("two", "谢谢，请别再跟进天文。");
    assert.deepEqual(before.interests, accepted ? ["天文"] : []);
    assert.equal(before.mood, "若有所思");
    assert.ok(before.reflection && !before.reflection.includes(feedback.excerpt));
    next.finish(success, { ...complete, runId: "two" });
    await observe();
    const after = context("three", "早安");
    assert.deepEqual(after.interests, []);
    assert.equal(after.reflection, "");
    assert.notEqual(after.mood, "开心");
  }
});

test("late feedback cannot override a newer, independently resolved stop", async (t) => {
  const { service, port, observe } = rig(t);
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  port.model = async (prompt) => {
    if (prompt.includes("别再跟进北极星")) {
      return { changes: [{ action: "stop", topic: "北极星", excerpt: "别再跟进北极星" }] };
    }
    started.resolve();
    await pending.promise;
    return { changes: [], feedback: { kind: "appreciation", excerpt: "讲得真好" } };
  };
  service.prepare({ ...input, currentUserMessage: "讲得真好" }, device);
  service.finish(success, complete);
  const earlier = observe();
  await started.promise;
  service.prepare({ currentUserMessageId: "two", currentUserMessage: "别再跟进北极星" }, { ...device, runId: "two" });
  service.finish(success, { ...complete, runId: "two" });
  await observe();
  pending.resolve();
  await earlier;
  const context = service.prepare({ ...input, currentUserMessageId: "three" }, { ...device, runId: "three" });
  assert.ok(context && "prependContext" in context);
  assert.doesNotMatch(context.prependContext, /开心|讲得真好/u);
});

test("an error in an otherwise completed SDK run cannot trigger another provider call", async (t) => {
  for (const last of [
    { role: "assistant", stopReason: "error" }, { role: "assistant", stopReason: "aborted" },
    { role: "assistant", stopReason: "stop", errorMessage: "failed" }, { role: "assistant" },
    { role: "toolResult" },
  ]) {
    const { service, logs, calls, observe } = rig(t);
    service.prepare(input, device);
    service.finish({ success: true, messages: [...success.messages, last] }, complete);
    await observe();
    assert.deepEqual(calls, []);
    assert.ok(logs.includes("owner-turn-incomplete"));
    assert.equal(await service.review(), "deferred");
  }
});

test("a failed or unverified turn stops related publication without blocking future answers", async (t) => {
  const { service, calls, posts, observe } = rig(t);
  service.prepare(input, device);
  service.finish({ success: false, messages: [] }, complete);
  assert.deepEqual(calls, []);
  assert.ok(service.prepare({ ...input, currentUserMessageId: "two" }, { ...device, runId: "two" }));
  service.finish(success, { ...complete, runId: "two" });
  await observe();
  assert.equal(await service.review(), "deferred");
  assert.equal(posts.length, 0);
  assert.deepEqual(calls, ["LULU_OBSERVE"]);
});

test("missing owner evidence suspends optional publication across restarts without manufacturing a turn", async (t) => {
  const { service, make, logs, calls, posts, port } = rig(t);
  assert.ok(service.prepare({}, device));
  assert.equal(service.allowed("one", "session"), false);
  assert.equal(readdirSync(join(port.directory, "lulu")).filter((file) => file.endsWith(".hold")).length, 1);
  service.close();
  const restarted = make();
  t.after(() => restarted.close());
  await restarted.review();
  assert.ok(logs.includes("observation-held-until-session-reset"));
  assert.deepEqual([calls, posts], [[], []]);
  assert.ok(restarted.prepare(input, device));
  assert.equal(restarted.allowed("one", "session"), true);
  restarted.finish(success, complete);
  await restarted.review();
  assert.deepEqual([calls, posts], [[], []]);
});

test("a rejected model decision is held, never retried, and never echoed to diagnostics", async (t) => {
  const { service, port, posts, logs, observe } = rig(t);
  let count = 0;
  port.model = async () => { count++; throw Error("sensitive-request"); };
  service.prepare(input, device);
  service.finish(success, complete);
  await observe();
  assert.equal(await service.review(), "deferred");
  assert.equal(count, 1);
  assert.equal(posts.length, 0);
  assert.ok(logs.includes("observation-held"));
  assert.doesNotMatch(logs.join(" "), /sensitive-request|随便聊聊/u);
});

test("one selected direct route can submit, an account change permits only a transcript entry", async (t) => {
  for (const account of ["bot", "other"]) {
    const { service, port, observe, posts, logs } = rig(t, { weixin: w, deliver: true });
    port.session = async () => ({
      sessionId: "session", updatedAt: epoch, delivery: { kind: "external",
        context: { channel: w.channel, accountId: account, to: w.senderId },
        route: { channel: w.channel, accountId: account, target: { to: w.senderId } },
        origin: { chatType: "direct" } },
    });
    port.post = async (p) => { posts.push(p); return { status: "posted", delivered: !!p.deliver }; };
    service.prepare(input, device);
    service.finish(success, complete);
    await observe();
    assert.equal(await service.review(), "accepted");
    assert.equal(posts.length, 1);
    assert.equal(!!posts[0].deliver, account === "bot");
    assert.ok(logs.includes(account === "bot" ? "channel-submitted" : "transcript-only"));
  }
});

test("unknown after submission remains unknown across a restart and is not replayed", async (t) => {
  const { service, port, posts, make, observe } = rig(t);
  port.post = async (p) => { posts.push(p); return { status: "failed", stage: "transcript", error: "unknown" }; };
  service.prepare(input, device);
  service.finish(success, complete);
  await observe();
  assert.equal(await service.review(), "unknown");
  service.close();
  const next = make();
  t.after(() => next.close());
  assert.equal(await next.review(), "idle");
  assert.equal(posts.length, 1);
});

test("a stop arriving during background work cancels the pending opening", async (t) => {
  const { service, port, observe, posts } = rig(t);
  service.prepare(input, device);
  service.finish(success, complete);
  await observe();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  port.model = async () => { started.resolve(); await release.promise; return { action: "say", text: "不该发送" }; };
  const review = service.review();
  await started.promise;
  service.prepare({ currentUserMessage: "别说了", currentUserMessageId: "two" }, { ...device, runId: "two" });
  release.resolve();
  assert.equal(await review, "cancelled");
  assert.equal(posts.length, 0);
});

test("background completions only send the supplied evidence. Provider changes or malformed output are refused", async () => {
  const ask = model(async (p) => {
    assert.deepEqual(p.messages, [{ role: "user", content: "LULU_OBSERVE" }]);
    assert.ok(!("tools" in p) && !("model" in p) && !("execution" in p));
    return {
      agentId: "main", provider: "alternate", model: "test", text: '{"changes":[]}', stopReason: "stop",
      usage: {}, execution: { mode: "direct-provider", owner: { kind: "provider", id: "alternate" } },
      audit: { caller: { kind: "plugin" } },
    };
  }, () => ({ provider: "primary", model: "test" }));
  await assert.rejects(ask("LULU_OBSERVE", new AbortController().signal));
  assert.throws(() => parseObservation({ changes: [], uncertain: true }));
  assert.throws(() => parseObservation({ changes: [{ action: "watch", topic: "x", excerpt: "x", send: true }] }));
  assert.equal(await verify(async () => ({ grounded: true }), {
    kind: "social", now: epoch, persona: { mood: "happy", interests: [], reflection: "" },
  }, "see https://example.org/post", new AbortController().signal), false);
});
