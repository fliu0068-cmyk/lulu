// W02 C01/C02 @2.0: host restricted tools + observation.v2 requests.
// E1 only: temporary SQLite, fixed clock, synthetic owner text, scripted model.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ControlBook, LayerStore } from "../core/index.ts";
import { main, sessionKey, type Config, type TurnContext } from "../src/config.ts";
import {
  OBSERVATION_FORMAT_V2, ObservationFormatError, observationPromptV2, parseObservationV1, parseObservationV2,
  validateAnswerToolArgs, validateDelegateToolArgs,
  type ObservationCatalog,
} from "../src/observation/index.ts";
import {
  answerClarificationTool, ownerStatusTool, requestDelegationTool, type Layer10ToolResult,
} from "../src/observation/tools.ts";
import type { Model } from "../src/model.ts";
import { Service, type Port } from "../src/service.ts";

const EPOCH = Date.parse("2027-01-04T02:00:00.000Z");
const DEVICE = "pet-device";
const OWNER = "owner-w02";
const success = { success: true, messages: [{ role: "user" }, { role: "assistant", stopReason: "stop" }] };
const w = { channel: "openclaw-weixin", senderId: "owner-dm", accountId: "bot" } as const;

interface ObservationRequest {
  format: string;
  catalog: ObservationCatalog;
  events: { event: string; seq: number; text: string }[];
}

function requestOf(prompt: string): ObservationRequest {
  return JSON.parse(prompt.split("\n").at(-1)!) as ObservationRequest;
}

function emptyObservation(request: ObservationRequest) {
  return {
    format: OBSERVATION_FORMAT_V2,
    items: request.events.map((event) => ({
      event: event.event, controls: [], interests: [], feedback: [], amends: [], unresolved: [], requests: [],
    })),
  };
}

function withRequests(
  request: ObservationRequest,
  requestsFor: (event: { event: string; seq: number; text: string }) => unknown[],
  controlsFor: (event: { event: string; seq: number; text: string }) => unknown[] = () => [],
) {
  return {
    format: OBSERVATION_FORMAT_V2,
    items: request.events.map((event) => ({
      event: event.event, controls: controlsFor(event), interests: [], feedback: [], amends: [], unresolved: [],
      requests: requestsFor(event),
    })),
  };
}

function rig(t: TestContext, options: {
  research?: boolean;
  opening?: boolean;
  publicScope?: string[];
  weixin?: boolean;
  deviceId?: string;
  layer10?: Record<string, unknown>;
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "lulu-w02-c-"));
  const root = join(directory, "layer10");
  let now = EPOCH;
  const jobs = new Map<string, { job: Parameters<Port["schedule"]>[0]; dueAt: number }>();
  const logs: string[] = [];
  const prompts: string[] = [];
  let posts = 0;
  let handler: Model = async (prompt) => emptyObservation(requestOf(prompt));
  const base: Config = {
    enabled: true, ownerId: OWNER, deviceId: options.deviceId ?? DEVICE, sessionKey, proactive: false,
    policy: { social: true, quietStart: 0, quietEnd: 0, idleMs: 0, cooldownMs: 0 },
    ...(options.weixin ? { weixin: w } : {}),
    layer10: {
      observation: true, learning: false, research: options.research ?? true, opening: options.opening ?? true,
      query: {
        publicScope: options.publicScope ?? ["acoustics"],
        timeWindows: [{ startHour: 0, endHour: 0 }],
      },
      store: { root, provision: true },
    },
  };
  const port: Port = {
    directory, signal: new AbortController().signal, now: () => now,
    log: (event) => { logs.push(event); },
    schedule: (job) => {
      const delay = "delayMs" in job ? job.delayMs : Math.max(0, job.atMs - now);
      jobs.set(job.id, { job, dueAt: now + delay });
    },
    capture: async () => ({ ...main, storePath: "fixture", sessionId: "session", lifecycleRevision: null }),
    session: async () => ({ sessionId: "session", updatedAt: now }),
    post: async () => { posts++; return { status: "posted", delivered: false }; },
    model: async (prompt, signal) => { prompts.push(prompt); return handler(prompt, signal); },
  };
  let service = new Service(base, port, {
    layer10: { root, create: true, observationFormat: "v2", ...(options.layer10 ?? {}) },
  });
  const services: Service[] = [service];
  t.after(() => {
    for (const item of services) item.close();
    rmSync(directory, { recursive: true, force: true });
  });

  async function runDue() {
    for (let guard = 0; guard < 80; guard++) {
      let next: [string, { job: Parameters<Port["schedule"]>[0]; dueAt: number }] | undefined;
      for (const entry of jobs) {
        if (entry[1].dueAt <= now
          && (!next || entry[1].dueAt < next[1].dueAt || (entry[1].dueAt === next[1].dueAt && entry[0] < next[0]))) {
          next = entry;
        }
      }
      if (!next) return;
      jobs.delete(next[0]);
      await next[1].job.run();
    }
    throw Error("runDue did not settle");
  }

  function ctxFor(id: string, runId = "run-" + id): TurnContext & { runId: string } {
    return { ...main, requesterDeviceId: options.deviceId ?? DEVICE, trigger: "user", runId, sessionId: "session" };
  }

  function begin(id: string, text: string, runId = "run-" + id) {
    const ctx = ctxFor(id, runId);
    const prompt = service.prepare({ currentUserMessage: text, currentUserMessageId: id }, ctx);
    return { ctx, runId, prompt, text };
  }

  function finish(ctx: TurnContext & { runId: string }, entryId = "entry-" + ctx.runId) {
    service.finish(success, { ...ctx, completedTurn: { sessionId: "session", entryId } });
  }

  function stageWeixin(id: string, content: string) {
    const raw = { sessionKey, messageId: id, senderId: w.senderId, channel: w.channel, isGroup: false, content };
    service.stage(raw, { ...raw, channelId: w.channel, accountId: w.accountId, conversationId: w.senderId });
  }

  function beginWeixin(id: string, text: string, runId = "wx-run-" + id) {
    stageWeixin(id, text);
    const ctx: TurnContext & { runId: string } = {
      ...main, ...w, runId, sessionId: "session", trigger: "user", chatId: w.senderId,
      messageProvider: w.channel,
      channelContext: { sender: { id: w.senderId }, chat: { id: w.senderId, luluMessageId: id } },
    };
    const prompt = service.prepare({}, ctx);
    return { ctx, runId, prompt, text };
  }

  function book<T>(fn: (controls: ControlBook, store: LayerStore) => T): T {
    const state = service.layer10State();
    assert.ok(state, "layer-10 store is available");
    const store = LayerStore.open({
      file: state.file, scopeRef: state.scopeRef, bindingEpoch: state.bindingEpoch,
      now: () => now, busyTimeoutMs: 1000,
    });
    try {
      return fn(new ControlBook(store, { now: () => now }), store);
    } finally {
      store.close();
    }
  }

  function processRegistration(target: string, questionId = "q." + target, planRevision = "plan-1") {
    const registration = book((controls) => controls.registrationForTarget(target));
    assert.ok(registration, "research registration exists for " + target);
    return book((controls) => controls.processRegistration({
      registrationId: registration.registrationId, holder: "w02-test",
      register: () => ({ ok: true, questionId, planRevision }),
    }));
  }

  function restart() {
    service.close();
    service = new Service(base, port, {
      layer10: { root, create: false, observationFormat: "v2", ...(options.layer10 ?? {}) },
    });
    services.push(service);
  }

  return {
    get service() { return service; },
    port, directory, root, jobs, logs, prompts, base,
    advance: (ms: number) => { now += ms; },
    now: () => now,
    runDue, begin, finish, beginWeixin, book, processRegistration, restart,
    setModel: (next: Model) => { handler = next; },
    postCount: () => posts,
  };
}

const quoteResearch = "未来两周帮我查公开项目甲的官方更新";
const textResearch = "未来两周帮我查公开项目甲的官方更新，有影响升级的变化就告诉我";

function delegationArgs(overrides: Record<string, unknown> = {}) {
  return {
    target: "slot:1", purpose: "research", quote: quoteResearch, term: "explicit",
    new_label: "公开项目甲", time_quote: "未来两周", ...overrides,
  };
}

// ---- observation.v2 protocol and shared request validation -----------------

const catalogV2: ObservationCatalog = {
  targets: [{ id: "watch_7", label: "公开项目甲" }],
  globalTargets: ["*"],
  newSlots: ["slot_1"],
  questions: [{ id: "q.7", version: 2, options: ["yes", "no"] }],
};
const eventV2 = {
  id: "e1", seq: 11,
  text: "未来两周帮我查公开项目甲的官方更新，有影响升级的变化就告诉我；好，继续",
  sessionEpoch: "sess", receivedAt: EPOCH,
};
const optionsV2 = { expected: [eventV2], catalog: catalogV2, earlierEvent: () => false };
const itemV2 = (overrides: Record<string, unknown> = {}) => ({
  event: "e1", controls: [], interests: [], feedback: [], amends: [], unresolved: [], requests: [], ...overrides,
});
const validV2 = (overrides: Record<string, unknown> = {}) => ({
  format: OBSERVATION_FORMAT_V2, items: [itemV2(overrides)],
});
const fatalOf = (overrides: Record<string, unknown>) =>
  parseObservationV2(validV2(overrides), optionsV2).items[0]!.fatal;

test("observation.v2 parser accepts strict delegate/answer requests and the prompt advertises questions", () => {
  const parsed = parseObservationV2(validV2({
    requests: [
      {
        kind: "delegate", target: "slot_1", purpose: "research",
        quote: "未来两周帮我查公开项目甲的官方更新", term: "explicit",
        new_label: "公开项目甲", time_quote: "未来两周",
      },
      { kind: "answer", question_ref: "q.7", expected_version: 2, quote: "好，继续", direction: "yes" },
    ],
  }), optionsV2);
  assert.equal(parsed.format, "observation.v2");
  assert.equal(parsed.items[0]!.fatal, null);
  assert.deepEqual(parsed.items[0]!.requests.map((request) => request.kind), ["delegate", "answer"]);
  assert.equal(parsed.items[0]!.requests[0]!.kind === "delegate" && parsed.items[0]!.requests[0]!.term, "explicit");

  const prompt = observationPromptV2({
    events: [{ id: "e1", seq: 11, text: eventV2.text }],
    priorEvents: [], catalog: catalogV2, now: EPOCH,
  });
  assert.ok(prompt.startsWith("LULU_JOINT_OBSERVE_V2"));
  const data = JSON.parse(prompt.split("\n").at(-1)!) as {
    format: string; catalog: { questions: { id: string; version: number }[] };
  };
  assert.equal(data.format, "observation.v2");
  assert.deepEqual(data.catalog.questions, [{ id: "q.7", version: 2, options: ["yes", "no"] }]);
  assert.ok(prompt.includes("requests"));
  assert.ok(prompt.includes("Never supply a timestamp"));
});

test("observation.v2 rejects mixed/old versions, missing requests, unknown fields and bad quotes", () => {
  assert.throws(() => parseObservationV2(validV2({ requests: undefined }), optionsV2),
    (error: unknown) => error instanceof ObservationFormatError && error.reason === "missing_requests");
  const missing = itemV2();
  delete (missing as Record<string, unknown>).requests;
  assert.throws(() => parseObservationV2({ format: "observation.v2", items: [missing] }, optionsV2),
    (error: unknown) => error instanceof ObservationFormatError && error.reason === "invalid_item_fields");
  assert.throws(() => parseObservationV2({ format: "observation.v1", items: [itemV2()] }, optionsV2),
    (error: unknown) => error instanceof ObservationFormatError && error.reason === "wrong_format");
  // The old v1 reader rejects the v2 item shape/format.
  assert.throws(() => parseObservationV1({ format: "observation.v2", items: [itemV2()] }, optionsV2),
    (error: unknown) => error instanceof ObservationFormatError && error.reason === "wrong_format");
  assert.throws(() => parseObservationV1({ format: "observation.v1", items: [itemV2()] }, optionsV2),
    (error: unknown) => error instanceof ObservationFormatError && error.reason === "invalid_item_fields");
  // A damaged interest is dropped; verified explicit controls/requests remain.
  const kept = parseObservationV2(validV2({
    controls: [{ kind: "stop", target: "watch_7", purpose: "opening", quote: "以后别发" }],
    interests: [{ label: "摄影", signal: "daily", quote: "公开项目甲" }],
    requests: [{
      kind: "delegate", target: "watch_7", purpose: "research",
      quote: "未来两周帮我查公开项目甲的官方更新", term: "short",
    }],
  }), { ...optionsV2, expected: [{ ...eventV2, text: "以后别发，未来两周帮我查公开项目甲的官方更新" }] });
  assert.equal(kept.items[0]!.fatal, null);
  assert.equal(kept.items[0]!.controls.length, 1);
  assert.equal(kept.items[0]!.requests.length, 1);
  assert.deepEqual(kept.items[0]!.dropped.map((entry) => entry.reason), ["invalid_interest_signal"]);
});

test("observation.v2 request validation rejects extra authority fields and invalid evidence", () => {
  assert.match(fatalOf({ requests: [{
    kind: "delegate", target: "slot_1", purpose: "research", quote: quoteResearch, term: "short",
    new_label: "公开项目甲", url: "https://example.invalid",
  }] }) ?? "", /unknown_request_field/);
  assert.match(fatalOf({ requests: [{
    kind: "delegate", target: "slot_1", purpose: "research", quote: quoteResearch, term: "short",
    new_label: "公开项目甲", allow: true,
  }] }) ?? "", /unknown_request_field/);
  assert.match(fatalOf({ requests: [{
    kind: "delegate", target: "slot_1", purpose: "research", quote: quoteResearch, term: "short",
    new_label: "公开项目甲", expires_at: EPOCH + 10_000,
  }] }) ?? "", /unknown_request_field/);
  assert.match(fatalOf({ requests: [{
    kind: "delegate", target: "*", purpose: "research", quote: quoteResearch, term: "short",
  }] }) ?? "", /unknown_request_target/);
  assert.match(fatalOf({ requests: [{
    kind: "delegate", target: "slot_1", purpose: "research", quote: quoteResearch, term: "explicit",
    new_label: "公开项目甲",
  }] }) ?? "", /explicit_term_requires_time_quote/);
  assert.match(fatalOf({ requests: [{
    kind: "delegate", target: "slot_1", purpose: "research", quote: quoteResearch, term: "short",
    new_label: "公开项目甲", time_quote: "明早九点",
  }] }) ?? "", /invalid_time_quote/);
  assert.match(fatalOf({ requests: [{
    kind: "delegate", target: "slot_1", purpose: "opening", quote: "有影响升级的变化就告诉我", term: "short",
    new_label: "公开项目甲", source_quote: "不在原话里",
  }] }) ?? "", /invalid_source_quote/);
  assert.throws(() => parseObservationV2(validV2({ requests: [{
    kind: "delegate", target: "watch_7", purpose: "research", quote: "助手说的", term: "short",
  }] }), optionsV2),
  (error: unknown) => error instanceof ObservationFormatError && error.reason === "quote_invalid");
  assert.match(fatalOf({ requests: [{
    kind: "answer", question_ref: "q.unknown", expected_version: 2, quote: "好，继续", direction: "yes",
  }] }) ?? "", /unknown_question_ref/);
  assert.match(fatalOf({ requests: [{
    kind: "answer", question_ref: "q.7", expected_version: 2, quote: "好，继续", direction: "maybe",
  }] }) ?? "", /invalid_answer_direction/);
  assert.match(fatalOf({ requests: [{
    kind: "answer", question_ref: "q.7", expected_version: 2, quote: "好，继续", direction: "yes", choice: "yes",
  }] }) ?? "", /unknown_request_field/);
  assert.match(fatalOf({ requests: [{
    kind: "delegate", target: "watch_7", purpose: "learning", quote: quoteResearch, term: "short",
  }] }) ?? "", /invalid_request_purpose/);
  assert.match(fatalOf({ requests: [
    {
      kind: "delegate", target: "slot_1", purpose: "research", quote: quoteResearch,
      term: "short", new_label: "公开项目甲",
    },
    {
      kind: "delegate", target: "slot_1", purpose: "research", quote: quoteResearch,
      term: "short", new_label: "公开项目甲",
    },
  ] }) ?? "", /multiple_delegate_meaning/);
  assert.match(fatalOf({ requests: [
    { kind: "answer", question_ref: "q.7", expected_version: 2, quote: "好，继续", direction: "yes" },
    { kind: "answer", question_ref: "q.7", expected_version: 2, quote: "好，继续", direction: "no" },
  ] }) ?? "", /multiple_answer_meaning/);
  // Tool args share the same strict shape; no identity/expiry/recipient field.
  const text = "未来两周帮我查公开项目甲的官方更新";
  assert.equal(validateDelegateToolArgs({
    target: "slot_1", purpose: "research", quote: text, term: "explicit",
    new_label: "公开项目甲", time_quote: "未来两周",
  }, text, catalogV2).ok, true);
  for (const extra of [
    { scopeRef: "fake" }, { bindingEpoch: "fake" }, { expires_at: EPOCH + 1 }, { recipient: "x" },
    { query: "x" }, { authorization: true }, { platform_id: "x" }, { command: "rm -rf" },
  ]) {
    const result = validateDelegateToolArgs({
      target: "slot_1", purpose: "research", quote: text, term: "short", new_label: "公开项目甲", ...extra,
    }, text, catalogV2);
    assert.equal(result.ok, false, "must reject " + JSON.stringify(extra));
  }
  assert.equal(validateAnswerToolArgs({
    question_ref: "q.7", expected_version: 2, quote: "好，继续", direction: "yes",
  }, catalogV2).ok, true);
  assert.equal(validateAnswerToolArgs({
    question_ref: "q.7", expected_version: 2, quote: "好，继续", direction: "yes", button: "old",
  }, catalogV2).ok, false);
});

// ---- X01: explicit delegation through the main tool / missed tool / both ----

test("X01: new profile delegation via main tool, one grant per purpose, registration, query, stop opening keeps research", async (t) => {
  const r = rig(t);
  assert.equal(r.book((controls) => controls.grants().length), 0);
  assert.equal(r.book((controls) => controls.registrations().length), 0);

  const turn = r.begin("m1", textResearch);
  assert.ok(turn.prompt);
  const research = r.service.requestDelegation(turn.runId, "session", delegationArgs());
  assert.equal(research.outcome, "applied");
  assert.equal(research.registration_state, "pending_verification");
  assert.equal(research.next_condition, "await_owner_verification");
  assert.ok(research.op_id);
  // The same turn proposes the opening purpose separately; one grant per purpose.
  const opening = r.service.requestDelegation(turn.runId, "session", {
    target: "slot:1", purpose: "opening", quote: "有影响升级的变化就告诉我", term: "short",
    new_label: "公开项目甲",
  });
  assert.equal(opening.outcome, "applied");
  // Replaying the same tool call in the same event is stable.
  const replay = r.service.requestDelegation(turn.runId, "session", delegationArgs());
  assert.equal(replay.outcome, "duplicate");
  assert.equal(replay.reason, "same_decision");
  assert.equal(replay.op_id, research.op_id);
  // Invalid identity/evidence never mints authority.
  const fake = r.service.requestDelegation(turn.runId, "session", {
    ...delegationArgs(), scopeRef: "fake-owner",
  });
  assert.equal(fake.outcome, "invalid");
  assert.equal(fake.reason, "unknown_request_field");

  r.finish(turn.ctx);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.postCount(), 0);
  const grants = r.book((controls) => controls.grants());
  assert.equal(grants.length, 2, "one research and one opening grant");
  const researchGrant = grants.find((grant) => grant.purpose === "research")!;
  const openingGrant = grants.find((grant) => grant.purpose === "opening")!;
  assert.equal(researchGrant.targetId, openingGrant.targetId);
  assert.equal(researchGrant.targetId.startsWith("evt."), true);
  assert.equal(researchGrant.expiresAt, EPOCH + 14 * 86_400_000);
  assert.equal(openingGrant.expiresAt, EPOCH + 7 * 86_400_000);
  const registrations = r.book((controls) => controls.registrations());
  assert.equal(registrations.length, 1, "only research creates a registration todo");
  assert.equal(registrations[0]!.targetId, researchGrant.targetId);
  assert.equal(registrations[0]!.questionId, null);
  assert.equal(registrations[0]!.state, "pending");
  // One core question is registered exactly once (synthetic W08 callback).
  const consumed = r.processRegistration(researchGrant.targetId);
  assert.equal(consumed.outcome, "registered");
  assert.equal(consumed.registration?.state, "registered");
  assert.equal(consumed.registration?.questionId, "q." + researchGrant.targetId);
  assert.equal(r.book((controls) => controls.questions().length), 0, "W02 does not create a W08 question itself");
  assert.equal(r.book((controls) => controls.registrations().length), 1);
  assert.equal(r.book((controls) => controls.evaluate({ target: researchGrant.targetId, purpose: "research" }).allowed), true);
  assert.equal(r.book((controls) => controls.evaluate({ target: researchGrant.targetId, purpose: "opening" }).allowed), true);

  // Owner status query in a new turn is read-only and traceable.
  const ask = r.begin("m2", "你在跟进什么");
  const before = {
    revision: r.book((controls) => {
      void controls;
      const state = r.service.layer10State();
      assert.ok(state);
      return state.counts.observationCalls;
    }),
    expires: r.book((controls) => controls.grants().find((grant) => grant.purpose === "research")!.expiresAt),
  };
  const status = r.service.ownerStatusForTurn(ask.runId, "session", { target: researchGrant.targetId }) as {
    outcome: string; known: boolean; trace: { registrations: { state: string; questionId: string | null }[]; grants: unknown[] };
  };
  assert.equal(status.outcome, "applied");
  assert.equal(status.known, true);
  assert.equal(status.trace.registrations[0]!.state, "registered");
  assert.equal(status.trace.registrations[0]!.questionId, "q." + researchGrant.targetId);
  assert.equal(status.trace.grants.length, 2);
  assert.equal(r.book((controls) => controls.grants().find((grant) => grant.purpose === "research")!.expiresAt), before.expires);
  assert.equal(r.book((controls) => controls.registrations().length), 1, "query does not duplicate registration");
  r.finish(ask.ctx, ask.runId);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.book((controls) => controls.registrations().length), 1, "query does not mutate registration");

  // "先别推，资料继续查": stop the opening purpose only.
  r.setModel(async (prompt) => {
    const request = requestOf(prompt);
    return withRequests(request, () => [], (event) => [
      { kind: "stop", target: researchGrant.targetId, purpose: "opening", quote: "先别推" },
    ]);
  });
  const stop = r.begin("m3", "先别推，资料继续查");
  r.finish(stop.ctx);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.book((controls) => controls.evaluate({ target: researchGrant.targetId, purpose: "opening" }).allowed), false);
  assert.equal(r.book((controls) => controls.evaluate({ target: researchGrant.targetId, purpose: "opening" }).reason),
    "restricted:stop");
  assert.equal(r.book((controls) => controls.evaluate({ target: researchGrant.targetId, purpose: "research" }).allowed), true);
  assert.equal(r.book((controls) => controls.registrations()[0]!.state), "registered");
  assert.equal(r.postCount(), 0, "no WeChat/publication call occurred");
  assert.equal(r.book((controls, store) => store.attempts().length), 0, "no opening attempt was created");
});

test("X01: a missed main tool call is backfilled by observation.v2 and dual proposals dedupe to one decision", async (t) => {
  // Missed tool: only the background observation proposes the delegate.
  const missed = rig(t);
  missed.setModel(async (prompt) => withRequests(requestOf(prompt), () => [{
    kind: "delegate", target: "slot:1", purpose: "research", quote: quoteResearch,
    term: "explicit", new_label: "公开项目甲", time_quote: "未来两周",
  }]));
  const m = missed.begin("m1", textResearch);
  missed.finish(m.ctx);
  missed.advance(2_000);
  await missed.runDue();
  const missedGrants = missed.book((controls) => controls.grants());
  assert.equal(missedGrants.length, 1);
  assert.equal(missedGrants[0]!.purpose, "research");
  assert.equal(missedGrants[0]!.expiresAt, EPOCH + 14 * 86_400_000);
  assert.equal(missed.book((controls) => controls.delegationDecisions().length), 1);
  assert.equal(missed.book((controls) => controls.registrations().length), 1);
  const missedTarget = missedGrants[0]!.targetId;
  assert.equal(missed.processRegistration(missedTarget).outcome, "registered");
  assert.equal(missed.book((controls) => controls.registrations()[0]!.state), "registered");
  assert.equal(missed.book((controls) => controls.registrations().length), 1);

  // Both paths: identical durable decision, grant version and registration.
  const dual = rig(t);
  dual.setModel(async (prompt) => withRequests(requestOf(prompt), () => [{
    kind: "delegate", target: "slot:1", purpose: "research", quote: quoteResearch,
    term: "explicit", new_label: "公开项目甲", time_quote: "未来两周",
  }]));
  const d = dual.begin("m1", textResearch);
  const front = dual.service.requestDelegation(d.runId, "session", delegationArgs());
  assert.equal(front.outcome, "applied");
  dual.finish(d.ctx);
  dual.advance(2_000);
  await dual.runDue();
  const dualGrants = dual.book((controls) => controls.grants());
  assert.equal(dualGrants.length, 1);
  assert.equal(dualGrants[0]!.version, 1, "the observation replay did not bump the grant version");
  assert.equal(dual.book((controls) => controls.delegationDecisions().length), 1);
  assert.equal(dual.book((controls) => controls.registrations().length), 1);
  assert.equal(dual.book((controls) => controls.registrations()[0]!.grantRevision), 1);
  assert.equal(dual.processRegistration(dualGrants[0]!.targetId).outcome, "registered");
  // A second registration attempt cannot create a second question.
  const again = dual.book((controls) => controls.processRegistration({
    registrationId: controls.registrations()[0]!.registrationId, holder: "w08-again",
    register: () => ({ ok: true, questionId: "q.other", planRevision: "plan-2" }),
  }));
  assert.notEqual(again.outcome, "registered");
  assert.equal(dual.book((controls) => controls.questions().length), 0);
  assert.equal(dual.book((controls) => controls.registrations().length), 1);
  assert.equal(dual.book((controls) => controls.registrations()[0]!.questionId), "q." + dualGrants[0]!.targetId);
});

// ---- X02: no implicit grant, quoted/reported/no permission and tolerant slots ----

test("X02: casual interest, quoted/reported speech, no permission and fake identity create zero grants", async (t) => {
  const casual = rig(t);
  const c = casual.begin("m1", "我最近对公开项目甲挺感兴趣");
  const cResult = casual.service.requestDelegation(c.runId, "session", {
    target: "slot:1", purpose: "research", quote: "我最近对公开项目甲挺感兴趣", term: "short",
    new_label: "公开项目甲",
  });
  assert.equal(cResult.outcome, "invalid");
  assert.equal(cResult.reason, "explicit_owner_delegation_required");
  // The background path is held to the same W03 intent check.
  casual.setModel(async (prompt) => withRequests(requestOf(prompt), () => [{
    kind: "delegate", target: "slot:1", purpose: "research", quote: "我最近对公开项目甲挺感兴趣",
    term: "short", new_label: "公开项目甲",
  }]));
  casual.finish(c.ctx);
  casual.advance(2_000);
  await casual.runDue();
  assert.equal(casual.book((controls) => controls.grants().length), 0);
  assert.equal(casual.book((controls) => controls.registrations().length), 0);

  const quoted = rig(t);
  const q = quoted.begin("m2", "他说「未来两周帮我查公开项目甲的官方更新」");
  const qResult = quoted.service.requestDelegation(q.runId, "session", {
    target: "slot:1", purpose: "research", quote: "未来两周帮我查公开项目甲的官方更新",
    term: "explicit", new_label: "公开项目甲", time_quote: "未来两周",
  });
  assert.equal(qResult.outcome, "invalid");
  assert.match(qResult.reason ?? "", /quote_invalid|invalid_time_quote/);
  const reportedTurn = quoted.begin("m2b", "朋友说帮我研究公开项目甲");
  const reported = quoted.service.requestDelegation(reportedTurn.runId, "session", {
    target: "slot:1", purpose: "research", quote: "朋友说帮我研究公开项目甲",
    term: "short", new_label: "公开项目甲",
  });
  assert.equal(reported.outcome, "invalid");
  assert.equal(reported.reason, "reported_speech_not_owner_request");
  assert.equal(quoted.book((controls) => controls.grants().length), 0);

  const noPermission = rig(t, { research: false, opening: false });
  const n = noPermission.begin("m3", textResearch);
  const nResult = noPermission.service.requestDelegation(n.runId, "session", delegationArgs());
  assert.equal(nResult.outcome, "denied");
  assert.equal(nResult.reason, "policy_not_allowed");
  assert.equal(nResult.registration_state, "restricted");
  noPermission.finish(n.ctx);
  noPermission.advance(2_000);
  await noPermission.runDue();
  assert.equal(noPermission.book((controls) => controls.grants().length), 0);
  assert.equal(noPermission.book((controls) => controls.registrations().length), 0);

  const fake = rig(t);
  const f = fake.begin("m4", textResearch);
  const fakeResult = fake.service.requestDelegation(f.runId, "session", {
    ...delegationArgs(), bindingEpoch: "forged", recipient: "attacker", authorization: true,
  });
  assert.equal(fakeResult.outcome, "invalid");
  assert.equal(fakeResult.reason, "unknown_request_field");
  assert.equal(fake.book((controls) => controls.grants().length), 0);
});

test("X02: two new topics reuse the local slot without collision; each replay is stable and stopping one keeps the other", async (t) => {
  const r = rig(t);
  const firstText = "请帮我研究公开项目甲";
  const secondText = "请帮我研究公开项目乙";
  const argsA = {
    target: "slot:1", purpose: "research", quote: firstText, term: "short", new_label: "公开项目甲",
  };
  const argsB = {
    target: "slot:1", purpose: "research", quote: secondText, term: "short", new_label: "公开项目乙",
  };
  const a = r.begin("m1", firstText);
  const a1 = r.service.requestDelegation(a.runId, "session", argsA);
  assert.equal(a1.outcome, "applied");
  const a2 = r.service.requestDelegation(a.runId, "session", argsA);
  assert.equal(a2.outcome, "duplicate");
  assert.equal(a2.op_id, a1.op_id);
  r.finish(a.ctx);
  r.advance(2_000);
  await r.runDue();

  r.advance(100);
  const b = r.begin("m2", secondText);
  const b1 = r.service.requestDelegation(b.runId, "session", argsB);
  assert.equal(b1.outcome, "applied");
  r.finish(b.ctx);
  r.advance(2_000);
  await r.runDue();

  const grants = r.book((controls) => controls.grants());
  assert.equal(grants.length, 2);
  const targetA = grants.find((grant) => grant.quoteSpan === firstText)!.targetId;
  const targetB = grants.find((grant) => grant.quoteSpan === secondText)!.targetId;
  assert.notEqual(targetA, targetB);
  assert.equal(targetA.startsWith("evt."), true);
  assert.equal(targetB.startsWith("evt."), true);
  const traceA = r.book((controls) => controls.traceTarget(targetA));
  const traceB = r.book((controls) => controls.traceTarget(targetB));
  assert.equal(traceA.decisions.length, 1);
  assert.equal(traceB.decisions.length, 1);
  assert.ok(traceA.subscriptions.some((item) => item.label === "公开项目甲"));
  assert.ok(traceB.subscriptions.some((item) => item.label === "公开项目乙"));
  // Each registration has its own target and stable replay does not add one.
  assert.equal(r.book((controls) => controls.registrations().length), 2);
  // Stopping only topic B leaves topic A allowed and B's registration withdrawn.
  r.setModel(async (prompt) => {
    const request = requestOf(prompt);
    return withRequests(request, () => [], () => [
      { kind: "stop", target: targetB, purpose: "research", quote: "别查项目乙了" },
    ]);
  });
  const stop = r.begin("m3", "别查项目乙了");
  r.finish(stop.ctx);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.book((controls) => controls.evaluate({ target: targetA, purpose: "research" }).allowed), true);
  assert.equal(r.book((controls) => controls.evaluate({ target: targetB, purpose: "research" }).allowed), false);
  const regA = r.book((controls) => controls.registrationForTarget(targetA));
  const regB = r.book((controls) => controls.registrationForTarget(targetB));
  assert.equal(regA?.state, "pending");
  assert.equal(regB?.state, "withdrawn");
});

// ---- X03: dedupe, registration epochs/plans, withdrawal and restart --------

test("X03: registration plans, claim epochs and withdrawal cannot be overwritten by old callbacks", async (t) => {
  const r = rig(t);
  const turn = r.begin("m1", textResearch);
  assert.equal(r.service.requestDelegation(turn.runId, "session", delegationArgs()).outcome, "applied");
  r.finish(turn.ctx);
  r.advance(2_000);
  await r.runDue();
  const target = r.book((controls) => controls.grants()[0]!.targetId);
  const registration = r.book((controls) => controls.registrationForTarget(target))!;
  assert.equal(registration.state, "pending");

  // First claim blocks a second claimant while its lease is live.
  const firstClaim = r.book((controls) => controls.claimRegistration({
    registrationId: registration.registrationId, holder: "w08-a", claimTtlMs: 1000,
  }));
  assert.equal(firstClaim.outcome, "claimed");
  const epoch1 = firstClaim.registration!.claimEpoch;
  assert.equal(r.book((controls) => controls.claimRegistration({
    registrationId: registration.registrationId, holder: "w08-b",
  })).reason, "already_claimed");
  // Lease expiry lets a new holder take over; the old epoch cannot settle.
  r.advance(1_500);
  const secondClaim = r.book((controls) => controls.claimRegistration({
    registrationId: registration.registrationId, holder: "w08-b",
  }));
  assert.equal(secondClaim.outcome, "claimed");
  assert.equal(secondClaim.registration!.claimEpoch, epoch1 + 1);
  assert.equal(secondClaim.registration!.attempts, 2);
  const stale = r.book((controls) => controls.settleRegistration({
    registrationId: registration.registrationId, claimEpoch: epoch1, state: "registered",
    questionId: "q.stale", planRevision: "plan-stale",
  }));
  assert.equal(stale.outcome, "denied");
  assert.equal(stale.reason, "stale_claim_epoch");
  const epoch2 = secondClaim.registration!.claimEpoch;
  const settled = r.book((controls) => controls.settleRegistration({
    registrationId: registration.registrationId, claimEpoch: epoch2, state: "registered",
    questionId: "q.one", planRevision: "plan-1",
  }));
  assert.equal(settled.outcome, "settled");
  // Same question id with a different plan is rejected, never overwritten.
  const conflict = r.book((controls) => controls.settleRegistration({
    registrationId: registration.registrationId, claimEpoch: epoch2, state: "registered",
    questionId: "q.one", planRevision: "plan-2",
  }));
  assert.equal(conflict.outcome, "denied");
  assert.equal(conflict.reason, "plan_conflict");
  const afterConflict = r.book((controls) => controls.registrationForTarget(target))!;
  assert.equal(afterConflict.planRevision, "plan-1");
  assert.equal(afterConflict.questionId, "q.one");

  // A later explicit stop withdraws the registration and denies research.
  r.setModel(async (prompt) => {
    const request = requestOf(prompt);
    return withRequests(request, () => [], () => [
      { kind: "stop", target, purpose: "research", quote: "研究也停掉" },
    ]);
  });
  const stop = r.begin("m2", "研究也停掉");
  r.finish(stop.ctx);
  r.advance(2_000);
  await r.runDue();
  const withdrawn = r.book((controls) => controls.registrationForTarget(target))!;
  assert.equal(withdrawn.state, "withdrawn");
  assert.equal(r.book((controls) => controls.evaluate({ target, purpose: "research" }).allowed), false);
  assert.equal(r.book((controls) => controls.claimRegistration({
    registrationId: withdrawn.registrationId, holder: "late-w08",
  })).outcome, "denied");
  assert.equal(r.book((controls) => controls.grants().find((grant) => grant.targetId === target)!.state), "revoked");
  assert.equal(r.postCount(), 0);
  assert.equal(r.book((controls, store) => store.attempts().length), 0);

  // Restart keeps the durable decision/registration and rejects the old run.
  r.restart();
  assert.equal(r.service.requestDelegation("run-old", "session", delegationArgs()).reason, "not_authorized_current_turn");
  const afterRestart = r.book((controls) => controls.registrationForTarget(target))!;
  assert.equal(afterRestart.state, "withdrawn");
  assert.equal(r.book((controls) => controls.registrations().length), 1);
});

// ---- X09: one clarification, natural answer, old button/restart ------------

test("X09: ambiguity asks at most once, silence keeps the hold, an effective answer changes only its scope, restart/old button do not", async (t) => {
  const r = rig(t, {
    layer10: {
      ambiguity: () => ({
        question: { action: "close", yesMeaning: "apply", noMeaning: "keep", questionVersion: 1 },
        materialImpact: true,
      }),
    },
  });
  // Establish a target with research and opening grants.
  const first = r.begin("m1", textResearch);
  const research = r.service.requestDelegation(first.runId, "session", delegationArgs());
  assert.equal(research.outcome, "applied");
  assert.equal(r.service.requestDelegation(first.runId, "session", {
    target: "slot:1", purpose: "opening", quote: "有影响升级的变化就告诉我", term: "short",
    new_label: "公开项目甲",
  }).outcome, "applied");
  r.finish(first.ctx);
  r.advance(2_000);
  await r.runDue();
  const target = r.book((controls) => controls.grants().find((grant) => grant.purpose === "research")!.targetId);
  assert.equal(r.processRegistration(target).outcome, "registered");

  // Local ambiguity, natural closing turn: one asked question, scoped hold.
  r.setModel(async (prompt) => {
    const request = requestOf(prompt);
    return {
      format: OBSERVATION_FORMAT_V2,
      items: request.events.map((event) => ({
        event: event.event, controls: [], interests: [], feedback: [], amends: [],
        unresolved: [{ targets: [target], purpose: "opening", quote: "以后别发这个了", reason: "direction" }],
        requests: [],
      })),
    };
  });
  const ambiguous = r.begin("m2", "以后别发这个了");
  r.finish(ambiguous.ctx);
  r.advance(2_000);
  await r.runDue();
  const questions = r.book((controls) => controls.questions());
  assert.equal(questions.length, 1);
  assert.equal(questions[0]!.state, "asked");
  assert.equal(questions[0]!.targetId, target);
  assert.equal(questions[0]!.purpose, "opening");
  assert.equal(r.book((controls) => controls.questions().length), 1);
  // Subsequent turns have no new ambiguity; their observations are empty.
  r.setModel(async (prompt) => emptyObservation(requestOf(prompt)));
  assert.equal(r.book((controls) => controls.evaluate({ target, purpose: "opening" }).allowed), false);
  assert.equal(r.book((controls) => controls.evaluate({ target, purpose: "research" }).allowed), true);

  // Restart keeps the same asked question and local hold (no second question).
  r.restart();
  assert.equal(r.book((controls) => controls.questions().length), 1);
  assert.equal(r.book((controls) => controls.questions()[0]!.state), "asked");
  assert.equal(r.book((controls) => controls.evaluate({ target, purpose: "opening" }).allowed), false);

  // A wrong/old version is denied and leaves the question asked and held.
  const wrong = r.begin("m3", "好，继续");
  const denied = r.service.answerClarification(wrong.runId, "session", {
    question_ref: questions[0]!.id, expected_version: 2, quote: "好，继续", direction: "yes",
  });
  assert.equal(denied.outcome, "denied");
  assert.equal(denied.reason, "question_version_mismatch");
  r.finish(wrong.ctx);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.book((controls) => controls.questions()[0]!.state), "asked");

  // Unclear direction holds and does not release.
  const unclear = r.begin("m4", "这个嘛");
  const held = r.service.answerClarification(unclear.runId, "session", {
    question_ref: questions[0]!.id, expected_version: 1, quote: "这个嘛", direction: "unclear",
  });
  assert.equal(held.outcome, "held");
  assert.equal(held.reason, "ambiguous_direction");
  assert.equal(r.book((controls) => controls.questions()[0]!.state), "asked");
  assert.equal(r.book((controls) => controls.evaluate({ target, purpose: "opening" }).allowed), false);
  r.finish(unclear.ctx);
  r.advance(2_000);
  await r.runDue();

  // Effective natural answer from a fresh turn: stops only this target's opening.
  const answer = r.begin("m5", "不要了");
  const applied = r.service.answerClarification(answer.runId, "session", {
    question_ref: questions[0]!.id, expected_version: 1, quote: "不要了", direction: "no",
  });
  assert.equal(applied.outcome, "applied");
  assert.equal(applied.reason, "keep");
  assert.equal(r.book((controls) => controls.questions()[0]!.state), "answered");
  r.finish(answer.ctx);
  r.advance(2_000);
  await r.runDue();
  // "no" mapped to keep: after this turn's input is verified, the ambiguity
  // hold is released and the opening grant/scope is unchanged.
  assert.equal(r.book((controls) => controls.evaluate({ target, purpose: "opening" }).allowed), true);
  // Old button replay from a new turn cannot rewrite the answered question.
  const old = r.begin("m6", "还是不要了");
  const replay = r.service.answerClarification(old.runId, "session", {
    question_ref: questions[0]!.id, expected_version: 1, quote: "还是不要了", direction: "yes",
  });
  assert.ok(replay.outcome === "invalid" || replay.outcome === "duplicate");
  assert.ok(replay.reason === "unknown_question_ref" || replay.reason === "already_answered");
  assert.equal(r.book((controls) => controls.questions()[0]!.state), "answered");
  r.finish(old.ctx);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.book((controls) => controls.evaluate({ target, purpose: "opening" }).allowed), true);
  assert.equal(r.book((controls) => controls.evaluate({ target, purpose: "research" }).allowed), true);
});

// ---- X10: read-only owner status and cross-binding denial -------------------

test("X10: owner status query is read-only and never leaks cross-binding or unknown targets", async (t) => {
  const r = rig(t);
  const turn = r.begin("m1", textResearch);
  assert.equal(r.service.requestDelegation(turn.runId, "session", delegationArgs()).outcome, "applied");
  r.finish(turn.ctx);
  r.advance(2_000);
  await r.runDue();
  const target = r.book((controls) => controls.grants()[0]!.targetId);
  assert.equal(r.processRegistration(target).outcome, "registered");
  const before = {
    revision: r.book((_controls, store) => store.state().controlRevision),
    grants: r.book((controls) => controls.grants().map((grant) => [grant.targetId, grant.version, grant.expiresAt, grant.state])),
    registrations: r.book((controls) => controls.registrations().map((item) => [item.registrationId, item.state, item.questionId, item.attempts])),
    attempts: r.book((_controls, store) => store.attempts().length),
  };

  const query = r.begin("m2", "你在跟进什么，为什么没提醒我");
  const all = r.service.ownerStatusForTurn(query.runId, "session", {}) as {
    outcome: string; view: { targets: unknown[]; explanations: string[] };
  };
  assert.equal(all.outcome, "applied");
  assert.ok(Array.isArray(all.view.targets));
  const one = r.service.ownerStatusForTurn(query.runId, "session", { target }) as {
    outcome: string; known: boolean; trace: { registrations: { state: string }[] };
  };
  assert.equal(one.outcome, "applied");
  assert.equal(one.known, true);
  assert.equal(one.trace.registrations[0]!.state, "registered");
  const unknown = r.service.ownerStatusForTurn(query.runId, "session", { target: "unknown.target" }) as {
    outcome: string; known: boolean; view: unknown;
  };
  assert.equal(unknown.outcome, "applied");
  assert.equal(unknown.known, false);
  assert.equal(unknown.view, null);
  // No mutation, renewal, rebuild, unblock, network or opening.
  assert.equal(r.book((_controls, store) => store.state().controlRevision), before.revision);
  assert.deepEqual(r.book((controls) => controls.grants().map((grant) => [grant.targetId, grant.version, grant.expiresAt, grant.state])), before.grants);
  assert.deepEqual(r.book((controls) => controls.registrations().map((item) => [item.registrationId, item.state, item.questionId, item.attempts])), before.registrations);
  assert.equal(r.book((_controls, store) => store.attempts().length), before.attempts);
  // Cross-binding and unverified owners get no view at all.
  const wrongBinding = r.service.ownerStatus({
    ownerVerified: true, bindingEpoch: "old-binding", currentBindingEpoch: "another-binding",
  });
  assert.equal(wrongBinding.outcome, "denied");
  assert.equal(wrongBinding.view, null);
  assert.equal(r.service.ownerStatus({ ownerVerified: false }).view, null);
  // A different binding/profile cannot see this target.
  const other = rig(t, { deviceId: "pet-device-other" });
  const otherTurn = other.begin("m1", "你在跟进什么");
  const otherStatus = other.service.ownerStatusForTurn(otherTurn.runId, "session", { target }) as {
    outcome: string; known: boolean; view: unknown;
  };
  assert.equal(otherStatus.outcome, "applied");
  assert.equal(otherStatus.known, false);
  assert.equal(otherStatus.view, null);
  r.finish(query.ctx);
  r.advance(2_000);
  await r.runDue();
});

test("W02 tools refuse a prompt/response outside the current verified turn", async (t) => {
  const r = rig(t);
  const missing = r.service.requestDelegation("missing-run", "session", delegationArgs());
  assert.equal(missing.outcome, "denied");
  assert.equal(missing.reason, "not_authorized_current_turn");
  const turn = r.begin("m1", textResearch);
  r.finish(turn.ctx);
  r.advance(2_000);
  await r.runDue();
  const late = r.service.requestDelegation(turn.runId, "session", delegationArgs());
  assert.equal(late.outcome, "denied");
  assert.equal(late.reason, "not_authorized_current_turn");
  assert.equal(r.book((controls) => controls.grants().length), 0);
  // The tool factory itself rejects a foreign context (no registered tool).
  const fakeCtx = {
    agentId: "other", sessionKey, runId: "r", sessionId: "s",
    assertInvocationCurrent: () => {},
  };
  assert.equal(requestDelegationTool(fakeCtx as never, () => r.service), null);
  assert.equal(answerClarificationTool(fakeCtx as never, () => r.service), null);
  assert.equal(ownerStatusTool(fakeCtx as never, () => r.service), null);
  // Re-reading a foreground tool result never mints authority.
  const tool = requestDelegationTool({
    agentId: main.agentId, sessionKey, runId: "r-missing", sessionId: "session",
    assertInvocationCurrent: () => {},
  } as never, () => r.service);
  assert.ok(tool);
  const result = await tool!.execute("call", delegationArgs()) as { details: Layer10ToolResult };
  assert.equal(result.details.outcome, "denied");
  assert.equal(result.details.reason, "not_authorized_current_turn");
});

test("a mixed old observation.v1 response fails the whole v2 batch and keeps the input protected", async (t) => {
  const r = rig(t);
  r.setModel(async (prompt) => {
    const request = requestOf(prompt);
    return {
      format: "observation.v1",
      items: request.events.map((event) => ({
        event: event.event, controls: [{ kind: "stop", target: "slot:1", purpose: "research", quote: "别查了" }],
        interests: [], feedback: [], amends: [], unresolved: [],
      })),
    };
  });
  const turn = r.begin("m1", "别查了");
  r.finish(turn.ctx);
  r.advance(2_000);
  await r.runDue();
  const state = r.service.layer10State()!;
  assert.equal(state.counts.observationCalls, 1);
  assert.equal(state.counts.applied, 0);
  assert.equal(state.pending, 1);
  const events = r.book((_controls, store) => store.inboundEvents());
  assert.equal(events[0]!.status, "unverified");
  assert.equal(events[0]!.failureReason?.startsWith("invalid_observation:"), true);
  // The old response could not apply its stop or grant anything; the pending
  // unverified input keeps protective holds/authority checks closed.
  assert.equal(r.book((controls) => controls.grants().length), 0);
  assert.equal(r.book((controls) => controls.registrations().length), 0);
  assert.equal(r.book((controls) => controls.evaluate({ target: "slot:1", purpose: "research" }).allowed), false);
  // A later replay does not automatically observe the failed input again.
  r.advance(5_000);
  await r.runDue();
  assert.equal(r.prompts.length, 1);
});
