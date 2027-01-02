import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ControlBook, LayerStore } from "../core/index.ts";
import { main, sessionKey, type Config, type TurnContext } from "../src/config.ts";
import type { Layer10Options, ObservationCatalog } from "../src/observation/index.ts";
import type { Model } from "../src/model.ts";
import { Service, type Port } from "../src/service.ts";

const EPOCH = Date.parse("2027-01-04T02:00:00.000Z");
const DEVICE = "pet-device";
const OWNER = "owner-jia";
const generation = { ...main, storePath: "fixture", sessionId: "session", lifecycleRevision: null };
const w = { channel: "openclaw-weixin", senderId: "owner-dm", accountId: "bot" } as const;
const base: Config = {
  enabled: true, ownerId: OWNER, deviceId: DEVICE, sessionKey, proactive: false,
  policy: { social: true, quietStart: 0, quietEnd: 0, idleMs: 0, cooldownMs: 0 },
};
const catalog: ObservationCatalog = {
  targets: [{ id: "watch_7", label: "摄影器材周报" }], globalTargets: ["global"], newSlots: ["slot_1"],
};
const success = { success: true, messages: [{ role: "user" }, { role: "assistant", stopReason: "stop" }] };

function requestOf(prompt: string) {
  return JSON.parse(prompt.split("\n").at(-1)!) as {
    format: string; now: number; catalog: ObservationCatalog;
    events: { event: string; seq: number; text: string }[];
    priorEvents: { event: string; seq: number }[];
  };
}

function itemFor(event: { event: string }, overrides: Record<string, unknown> = {}) {
  return { event: event.event, controls: [], interests: [], feedback: [], amends: [], unresolved: [], requests: [], ...overrides };
}

function rig(t: TestContext, options: {
  config?: Partial<Config>;
  layer10?: Partial<Layer10Options>;
  create?: boolean;
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "lulu-layer10-"));
  const file = join(directory, "layer10.db");
  let now = EPOCH;
  const jobs = new Map<string, { job: Parameters<Port["schedule"]>[0]; dueAt: number }>();
  const logs: string[] = [];
  const prompts: string[] = [];
  const calls: string[] = [];
  let handler: Model = async (prompt) => {
    const request = requestOf(prompt);
    return { format: "observation.v2", items: request.events.map((event) => itemFor(event)) };
  };
  const port: Port = {
    directory, signal: new AbortController().signal, now: () => now,
    log: (event) => { logs.push(event); },
    schedule: (job) => {
      const delay = "delayMs" in job ? job.delayMs : Math.max(0, job.atMs - now);
      jobs.set(job.id, { job, dueAt: now + delay });
    },
    capture: async () => generation,
    session: async () => ({ sessionId: "session", updatedAt: EPOCH }),
    post: async () => ({ status: "posted", delivered: false }),
    model: async (prompt, signal) => {
      calls.push(prompt.split("\n")[0]!);
      prompts.push(prompt);
      return handler(prompt, signal);
    },
  };
  const config: Config = { ...base, ...(options.config ?? {}) };
  const layer10: Layer10Options = {
    file, create: options.create ?? true, catalog, observationFormat: "v2", ...(options.layer10 ?? {}),
  };
  let service = new Service(config, port, { layer10 });
  t.after(() => { service.close(); rmSync(directory, { recursive: true, force: true }); });

  function restart() {
    service.close();
    jobs.clear();
    service = new Service(config, port, { layer10 });
  }

  async function runDue() {
    for (let guard = 0; guard < 40; guard++) {
      let next: [string, { job: Parameters<Port["schedule"]>[0]; dueAt: number }] | undefined;
      for (const entry of jobs) {
        if (entry[1].dueAt <= now && (!next || entry[1].dueAt < next[1].dueAt || (entry[1].dueAt === next[1].dueAt && entry[0] < next[0]))) {
          next = entry;
        }
      }
      if (!next) return;
      jobs.delete(next[0]);
      await next[1].job.run();
    }
    throw Error("runDue did not settle");
  }

  function petCtx(runId: string): TurnContext & { runId: string } {
    return { ...main, requesterDeviceId: DEVICE, trigger: "user", runId, sessionId: "session" };
  }

  function prepareTurn(id: string, text: string, runId = "run-" + id) {
    const ctx = petCtx(runId);
    const prompt = service.prepare({ currentUserMessage: text, currentUserMessageId: id }, ctx);
    return { ctx, prompt, runId };
  }

  function finishTurn(ctx: TurnContext & { runId: string }, entryId = "entry-" + ctx.runId) {
    service.finish(success, { ...ctx, completedTurn: { sessionId: "session", entryId } });
  }

  function weixinCtx(id: string, runId = "wx-run-" + id): TurnContext & { runId: string } {
    return {
      ...main, ...w, runId, sessionId: "session", trigger: "user", chatId: w.senderId, messageProvider: w.channel,
      channelContext: { sender: { id: w.senderId }, chat: { id: w.senderId, luluMessageId: id } },
    };
  }

  function stageWeixin(id: string, content: string) {
    const raw = { sessionKey, messageId: id, senderId: w.senderId, channel: w.channel, isGroup: false, content };
    service.stage(raw, { ...raw, channelId: w.channel, accountId: w.accountId, conversationId: w.senderId });
  }

  function prepareWeixin(id: string, content: string, runId = "wx-run-" + id) {
    stageWeixin(id, content);
    const ctx = weixinCtx(id, runId);
    const prompt = service.prepare({}, ctx);
    return { ctx, prompt, runId };
  }

  function inspect<T>(fn: (store: LayerStore) => T): T {
    const state = service.layer10State();
    assert.ok(state);
    const store = LayerStore.open({
      file: state.file, scopeRef: state.scopeRef, bindingEpoch: state.bindingEpoch, readOnly: true,
    });
    try {
      return fn(store);
    } finally {
      store.close();
    }
  }

  return {
    get service() { return service; },
    port, file, directory, jobs, logs, prompts, calls, config,
    advance: (ms: number) => { now += ms; },
    now: () => now,
    runDue, dueOf: (id: string) => jobs.get(id)?.dueAt,
    setModel: (next: Model) => { handler = next; },
    prepareTurn, finishTurn, petCtx, weixinCtx, stageWeixin, prepareWeixin, restart,
    request: requestOf, inspect,
  };
}

async function oneBatch(
  t: TestContext,
  turns: readonly { id: string; text: string }[],
  respond: (request: ReturnType<typeof requestOf>) => Record<string, unknown>,
  options: Parameters<typeof rig>[1] = {},
) {
  const r = rig(t, options);
  r.setModel(async (prompt) => respond(r.request(prompt)));
  for (const [index, turn] of turns.entries()) {
    if (index) r.advance(100);
    const run = r.prepareTurn(turn.id, turn.text);
    r.finishTurn(run.ctx, run.runId);
  }
  r.advance(2_000);
  await r.runDue();
  return r;
}

test("P05.a: an empty wake and pure platform duplicates use zero observation calls; three direct answers use one joint observation", async (t) => {
  const r = rig(t);
  await r.runDue();
  assert.equal(await r.service.review(), undefined);
  assert.equal(r.prompts.length, 0);

  const first = r.prepareTurn("m1", "第一条");
  assert.ok(first.prompt);
  r.finishTurn(first.ctx, first.runId);
  r.advance(400);
  const second = r.prepareTurn("m2", "第二条");
  r.finishTurn(second.ctx, second.runId);
  r.advance(400);
  const third = r.prepareTurn("m3", "第三条");
  r.finishTurn(third.ctx, third.runId);
  assert.equal(r.prompts.length, 0, "the batch is not observed before its window");
  assert.equal(r.calls.length, 0);

  await r.runDue();
  assert.equal(r.prompts.length, 1);
  assert.ok(r.calls[0]!.startsWith("LULU_JOINT_OBSERVE_V2"));
  assert.ok(!r.calls.some((call) => call.startsWith("LULU_OBSERVE") || call.startsWith("LULU_DECIDE")));
  const request = r.request(r.prompts[0]!);
  assert.deepEqual(request.events.map((event) => event.text), ["第一条", "第二条", "第三条"]);
  assert.deepEqual(request.events.map((event) => event.seq), [1, 2, 3]);
  assert.ok([...r.jobs.keys()].every((id) => !id.startsWith("lulu-observe:")));
  const state = r.service.layer10State()!;
  assert.equal(state.counts.observationCalls, 1);
  assert.equal(state.counts.batches, 1);
  assert.equal(state.batches[0]!.outcome, "applied");
  assert.equal(state.batches[0]!.scheduledDelayMs, 0);
  assert.deepEqual(state.batches[0]!.eventIds, request.events.map((event) => event.event));
  assert.equal(state.pending, 0);
  assert.equal(state.counts.applied, 3);

  // A pure platform replay (same source id + same text) is idempotent.
  r.advance(600);
  const duplicate = r.prepareTurn("m1", "第一条", "run-duplicate");
  r.finishTurn(duplicate.ctx, duplicate.runId);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.prompts.length, 1);
  assert.equal(r.service.layer10State()!.counts.observationCalls, 1);
  assert.equal(r.service.layer10State()!.counts.duplicates, 1);
  assert.equal(r.inspect((store) => store.inboundEvents().length), 3);
});

test("P02.a: a replay is idempotent, same-id different text is isolated and cross-endpoint identical text is not double-counted", async (t) => {
  const r = rig(t, { config: { weixin: w } });
  const text = "以后别发器材周报了";
  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    return {
      format: "observation.v2",
      items: request.events.map((event) => itemFor(event, {
        interests: [{ label: "摄影", signal: "practice", quote: event.text === text ? text : event.text.slice(0, 1) }],
      })),
    };
  });
  const first = r.prepareTurn("m1", text);
  r.finishTurn(first.ctx, first.runId);
  assert.equal(r.dueOf("lulu-layer10-batch"), EPOCH + 1_500);

  // Replaying the same source id and text at +0.6 s neither creates a new input
  // nor extends the ready window.
  r.advance(600);
  const replay = r.prepareTurn("m1", text, "run-replay");
  r.finishTurn(replay.ctx, replay.runId);
  assert.equal(r.dueOf("lulu-layer10-batch"), EPOCH + 1_500);
  assert.equal(r.prompts.length, 0);

  r.advance(900);
  await r.runDue();
  assert.equal(r.prompts.length, 1);
  let events = r.inspect((store) => store.inboundEvents());
  assert.equal(events.length, 1);
  assert.equal(events[0]!.status, "applied");
  assert.equal(events[0]!.createdAt, EPOCH);
  assert.equal(r.inspect((store) => store.evidence().filter((entry) => entry.purpose === "observation.interest").length), 1);

  // A late replay of the applied input is still idempotent and adds nothing.
  r.advance(500);
  const late = r.prepareTurn("m1", text, "run-late");
  r.finishTurn(late.ctx, late.runId);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.prompts.length, 1);
  assert.equal(r.service.layer10State()!.counts.duplicates, 2);
  assert.equal(r.inspect((store) => store.inboundEvents().length), 1);

  // Same source id with different text is quarantined, never replacing the original.
  const conflict = r.prepareTurn("m1", "完全不同的话", "run-conflict");
  r.finishTurn(conflict.ctx, conflict.runId);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.prompts.length, 1);
  assert.equal(r.inspect((store) => store.conflicts().length), 1);
  events = r.inspect((store) => store.inboundEvents());
  assert.equal(events.length, 1);
  assert.equal(events[0]!.status, "applied");
  assert.equal(r.service.layer10State()!.counts.conflicts, 1);

  // Identical text from another endpoint without a trusted mapping is a new
  // input: it is observed (so its controls must not be swallowed) but adds no
  // second independent learning evidence.
  r.advance(1_000);
  const x = r.prepareWeixin("wx-1", text);
  r.finishTurn(x.ctx, x.runId);
  r.advance(3_000);
  await r.runDue();
  assert.equal(r.prompts.length, 2, "untrusted cross-endpoint text is still observed for controls");
  const state = r.service.layer10State()!;
  assert.equal(state.counts.crossEndpointDuplicates, 1);
  assert.equal(state.counts.applied, 2);
  events = r.inspect((store) => store.inboundEvents());
  assert.equal(events.length, 2);
  assert.ok(events.every((event) => event.status === "applied"));
  assert.equal(r.inspect((store) => store.evidence().filter((entry) => entry.purpose === "observation.interest").length), 1);
});

test("P02.a/A2: a pure platform replay never re-observes or clears an unverified failure", async (t) => {
  const r = rig(t, { config: { weixin: w } });
  r.setModel(async () => { throw Error("provider 503"); });
  const first = r.prepareTurn("m1", "以后别发器材周报了");
  r.finishTurn(first.ctx, first.runId);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.prompts.length, 1);
  let state = r.service.layer10State()!;
  assert.equal(state.counts.observationCalls, 1);
  assert.equal(state.counts.modelFailures, 1);
  assert.equal(state.unverifiedPending, 1);
  let events = r.inspect((store) => store.inboundEvents());
  assert.equal(events.length, 1);
  assert.equal(events[0]!.status, "unverified");
  assert.equal(events[0]!.failureReason, "observation_failed");

  // Same source key, message id and text is a pure platform replay. It must
  // not remember text or make the failed input ready/observed again.
  r.advance(600);
  const replay = r.prepareTurn("m1", "以后别发器材周报了", "run-replay-failed");
  r.finishTurn(replay.ctx, replay.runId);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.prompts.length, 1);
  state = r.service.layer10State()!;
  assert.equal(state.counts.observationCalls, 1);
  assert.equal(state.counts.duplicates, 1);
  events = r.inspect((store) => store.inboundEvents());
  assert.equal(events.length, 1);
  assert.equal(events[0]!.status, "unverified");
  assert.equal(events[0]!.failureReason, "observation_failed");

  // Restart loses the in-memory text cache; the persisted unverified input
  // still must not be revived by the same platform replay.
  r.restart();
  r.advance(600);
  const afterRestart = r.prepareTurn("m1", "以后别发器材周报了", "run-replay-restart");
  r.finishTurn(afterRestart.ctx, afterRestart.runId);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.prompts.length, 1);
  assert.equal(r.service.layer10State()!.counts.observationCalls, 0);
  events = r.inspect((store) => store.inboundEvents());
  assert.equal(events.length, 1);
  assert.equal(events[0]!.status, "unverified");
  assert.equal(events[0]!.failureReason, "observation_failed");
});

test("P02.a/A2: repeated text is observed for controls/protective holds without adding learning support", async (t) => {
  const r = rig(t, { config: { weixin: w } });
  const text = "以后别再推器材周报了";
  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    return {
      format: "observation.v2",
      items: request.events.map((event) => {
        const interests = [{ label: "摄影", signal: "practice", quote: event.text }];
        if (event.seq === 1) return itemFor(event, { interests });
        if (event.seq === 2) return itemFor(event, {
          interests,
          controls: [{ kind: "stop", target: "watch_7", purpose: "opening", quote: event.text }],
          unresolved: [{ targets: ["watch_7"], purpose: "research", quote: event.text, reason: "direction" }],
        });
        if (event.seq === 3) return itemFor(event, {
          interests,
          controls: [{ kind: "forget", target: "watch_7", purpose: "all", quote: event.text }],
        });
        return itemFor(event, {
          interests,
          controls: [{ kind: "stop", target: "watch_7", purpose: "opening", quote: event.text }],
          unresolved: [{ targets: ["watch_7"], purpose: "research", quote: event.text, reason: "direction" }],
        });
      }),
    };
  });
  const interestEvidence = () => r.inspect((store) =>
    store.evidence().filter((entry) => entry.purpose === "observation.interest").length);
  const holds = () => r.inspect((store) => store.holds().filter((hold) => hold.state === "active"));

  // Two new inputs with the same text in one batch: the second one's stop and
  // unresolved protections are applied, while only the first adds interest support.
  const a = r.prepareTurn("m1", text);
  r.finishTurn(a.ctx, a.runId);
  r.advance(100);
  const b = r.prepareTurn("m2", text);
  r.finishTurn(b.ctx, b.runId);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.prompts.length, 1);
  assert.equal(r.request(r.prompts[0]!).events.length, 2);
  let events = r.inspect((store) => store.inboundEvents());
  assert.equal(events.length, 2);
  assert.ok(events.every((event) => event.status === "applied"));
  assert.ok(holds().some((hold) =>
    hold.targetId === "watch_7" && hold.purpose === "opening" && hold.reason === "verified_control:stop"));
  assert.ok(holds().some((hold) =>
    hold.targetId === "watch_7" && hold.purpose === "research" && hold.reason === "unresolved:direction"));
  assert.equal(interestEvidence(), 1);

  // Split batch across endpoints without a trusted mapping: the new input is
  // observed and its forget protection is kept; learning evidence stays one.
  r.advance(1_000);
  const cross = r.prepareWeixin("wx-1", text);
  r.finishTurn(cross.ctx, cross.runId);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.prompts.length, 2);
  events = r.inspect((store) => store.inboundEvents());
  assert.equal(events.length, 3);
  assert.ok(events.every((event) => event.status === "applied"));
  {
    const state = r.service.layer10State()!;
    const store = LayerStore.open({
      file: r.file, scopeRef: state.scopeRef, bindingEpoch: state.bindingEpoch,
      create: false, now: r.now, busyTimeoutMs: 5_000,
    });
    try {
      const book = new ControlBook(store, { now: r.now });
      assert.ok(book.log().some((row) => row.action === "forget" && row.result === "applied"),
        "W03 applies the forget control from the repeated-text input");
    } finally {
      store.close();
    }
  }
  assert.equal(interestEvidence(), 1);
  assert.equal(r.service.layer10State()!.counts.crossEndpointDuplicates, 1);

  // Restart, then another same-endpoint new id with identical text: the
  // persisted canonical earlier event still suppresses only the learning claim.
  r.restart();
  r.advance(1_000);
  const afterRestart = r.prepareTurn("m3", text);
  r.finishTurn(afterRestart.ctx, afterRestart.runId);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.prompts.length, 3);
  events = r.inspect((store) => store.inboundEvents());
  assert.equal(events.length, 4);
  assert.ok(events.every((event) => event.status === "applied"));
  assert.ok(holds().some((hold) =>
    hold.targetId === "watch_7" && hold.purpose === "opening" && hold.reason === "verified_control:stop"));
  assert.ok(holds().some((hold) =>
    hold.targetId === "watch_7" && hold.purpose === "research" && hold.reason === "unresolved:direction"));
  assert.equal(interestEvidence(), 1);
});

test("B2 W03 through Service/observer: repeated stop wins after explicit restore, pause survives an older callback", async (t) => {
  const controlCatalog = {
    targets: [{ id: "A" }, { id: "B" }], globalTargets: [], newSlots: [],
  };
  const r = rig(t, { layer10: { catalog: controlCatalog } });
  const short = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);
  const scopeRef = "lulu.scope." + short(JSON.stringify([OWNER]));
  const bindingEpoch = "b." + short(JSON.stringify([OWNER, DEVICE, null, null, null]));
  const withBook = <T>(fn: (book: ControlBook) => T): T => {
    const store = LayerStore.open({
      file: r.file, scopeRef, bindingEpoch, create: false, now: r.now, busyTimeoutMs: 5_000,
    });
    try {
      return fn(new ControlBook(store, { now: r.now }));
    } finally {
      store.close();
    }
  };
  {
    const store = LayerStore.open({
      file: r.file, scopeRef, bindingEpoch, create: true, now: r.now, busyTimeoutMs: 5_000,
    });
    try {
      const book = new ControlBook(store, { now: r.now });
      for (const target of ["A", "B"]) {
        const granted = book.grant({
          target, purpose: "opening",
          evidence: { eventId: "seed-b2:" + target, quote: "授权 " + target + " opening" },
          expiresAt: r.now() + 45 * 86_400_000,
        });
        assert.equal(granted.result, "applied", JSON.stringify(granted));
      }
    } finally {
      store.close();
    }
  }
  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    return {
      format: "observation.v2",
      items: request.events.map((event) => ({
        event: event.event,
        controls: event.text === "别再推甲了"
          ? [{ kind: "stop", target: "A", purpose: "opening", quote: event.text }]
          : event.text === "可以继续推甲了"
            ? [{ kind: "resume", target: "A", purpose: "opening", quote: event.text }]
            : event.text === "先暂停推甲"
              ? [{ kind: "pause", target: "A", purpose: "opening", quote: event.text }]
              : [],
        interests: [], feedback: [], amends: [], unresolved: [], requests: [],
      })),
    };
  });
  const evaluateA = () => withBook((book) =>
    book.evaluate({ target: "A", purpose: "opening", now: r.now() }));
  const evaluateB = () => withBook((book) =>
    book.evaluate({ target: "B", purpose: "opening", now: r.now() }));
  const restoreA = async () => {
    withBook((book) => {
      const restored = book.grant({
        target: "A", purpose: "opening",
        evidence: { eventId: "explicit-restore:" + r.now(), quote: "授权恢复 A opening" },
        expiresAt: r.now() + 45 * 86_400_000,
      });
      assert.equal(restored.result, "applied", JSON.stringify(restored));
    });
    // Contract 2.1: a fresh grant never lifts a stop by itself; an explicit
    // resume control is required while the grant is valid.
    await say("explicit-restore-resume-" + r.now(), "可以继续推甲了");
  };
  async function say(id: string, text: string) {
    const turn = r.prepareTurn(id, text);
    assert.ok(turn.prompt);
    r.finishTurn(turn.ctx, turn.runId);
    r.advance(2_000);
    await r.runDue();
  }

  assert.equal(evaluateA().allowed, true);
  assert.equal(evaluateB().allowed, true);
  await say("b2-stop-1", "别再推甲了");
  assert.equal(r.prompts.length, 1);
  assert.equal(evaluateA().reason, "restricted:stop");
  assert.equal(evaluateB().allowed, true, "stopping A never affects unrelated B");

  // The explicit API grant restores owner authority after a stop (as resume
  // alone is intentionally insufficient without a still-valid grant).
  await restoreA();
  assert.equal(evaluateA().allowed, true);

  // New message id, exactly the same stop text: A2 must observe it so W03
  // applies the latest stop instead of treating it as a text replay.
  await say("b2-stop-2", "别再推甲了");
  assert.equal(r.prompts.length, 3);
  assert.equal(evaluateA().reason, "restricted:stop", "the latest stop wins after explicit restore");
  assert.equal(evaluateB().allowed, true);
  await restoreA();
  assert.equal(evaluateA().allowed, true);

  // Pause preserves the grant. An older resume callback is recorded first,
  // then the pause wins; re-delivering that old callback after pause cannot
  // recover the permission.
  await say("b2-resume-before-pause", "可以继续推甲了");
  assert.equal(r.prompts.length, 5);
  const resumeEventId = r.inspect((store) =>
    store.inboundEvents().find((event) => event.sourceMessageId === "b2-resume-before-pause")!.id);

  await say("b2-pause", "先暂停推甲");
  assert.equal(r.prompts.length, 6);
  assert.equal(evaluateA().reason, "restricted:pause");
  // A late/duplicate callback for the already-applied resume cannot lift the
  // later pause; target B remains untouched.
  withBook((book) => {
    const late = book.submitResult({
      incidentId: "late-resume-callback", eventId: resumeEventId,
      controls: [{ kind: "resume", target: "A", purpose: "opening", quote: "可以继续推甲了" }],
      catalog: controlCatalog,
    });
    assert.equal(late.outcome, "duplicate");
  });
  assert.equal(evaluateA().reason, "restricted:pause");
  assert.equal(evaluateB().allowed, true);
});

test("P02.c: malformed or mis-addressed batches hold every event; a damaged interest keeps a verified stop", async (t) => {
  const unverified = async (respond: (request: ReturnType<typeof requestOf>) => Record<string, unknown>,
    turns: { id: string; text: string }[]) => {
    const r = await oneBatch(t, turns, respond);
    const state = r.service.layer10State()!;
    assert.equal(state.counts.observationCalls, 1);
    assert.equal(state.batches.length, 1);
    assert.match(state.batches[0]!.outcome, /^invalid$/);
    const events = r.inspect((store) => store.inboundEvents());
    assert.ok(events.every((event) => event.status === "unverified"));
    assert.equal(state.pending, events.length);
    // No automatic re-observation after a failed response.
    r.advance(5_000);
    await r.runDue();
    assert.equal(r.prompts.length, 1);
    return r;
  };
  const two = [{ id: "m1", text: "第一句" }, { id: "m2", text: "第二句" }];

  await unverified(() => ({ changes: [] }), [{ id: "m1", text: "第一句" }]);
  await unverified((request) => ({
    format: "observation.v2",
    items: [itemFor(request.events[0]!)],
  }), two);
  await unverified((request) => ({
    format: "observation.v2",
    items: [itemFor(request.events[0]!), itemFor(request.events[0]!)],
  }), two);
  await unverified((request) => ({
    format: "observation.v2",
    items: [itemFor(request.events[0]!), { ...itemFor(request.events[0]!), event: "stale-event" }],
  }), two);
  await unverified((request) => ({
    format: "observation.v2",
    items: [itemFor(request.events[0]!)],
    uncertain: true,
  }), [{ id: "m1", text: "第一句" }]);
  await unverified((request) => ({
    format: "observation.v2",
    items: [itemFor(request.events[0]!, {
      controls: [{ kind: "stop", target: "watch_7", purpose: "opening", quote: "助手说的原话" }],
    })],
  }), [{ id: "m1", text: "以后别发器材周报了" }]);

  // A corrupt non-critical interest item is dropped with a reason; the
  // independently verifiable stop still becomes a protective hold.
  const r = await oneBatch(t, [{ id: "m1", text: "以后别发器材周报了，我最近在学摄影" }], (request) => ({
    format: "observation.v2",
    items: [itemFor(request.events[0]!, {
      controls: [{ kind: "stop", target: "watch_7", purpose: "opening", quote: "以后别发器材周报了" }],
      interests: [
        { label: "摄影", signal: "daily", quote: "我最近在学摄影" },
        { label: "摄影", signal: "practice", quote: "我最近在学摄影" },
      ],
    })],
  }));
  const state = r.service.layer10State()!;
  assert.equal(state.counts.applied, 1);
  assert.equal(state.counts.dropped, 1);
  assert.equal(state.counts.unverified, 0);
  assert.equal(state.pending, 0);
  const holds = r.inspect((store) => store.holds().filter((hold) => hold.state === "active"));
  assert.equal(holds.length, 1);
  assert.equal(holds[0]!.targetId, "watch_7");
  assert.equal(holds[0]!.purpose, "opening");
  assert.equal(holds[0]!.reason, "verified_control:stop");
  const derived = r.inspect((store) => store.derivedObjects().filter((entry) => entry.state === "current"));
  assert.equal(derived.length, 1);
  const payload = JSON.parse(derived[0]!.payload!) as {
    interests: { signal: string }[]; dropped: { reason: string }[];
  };
  assert.deepEqual(payload.interests.map((interest) => interest.signal), ["practice"]);
  assert.equal(payload.dropped[0]!.reason, "invalid_interest_signal");
  assert.equal(r.inspect((store) => store.evidence().filter((entry) => entry.purpose === "observation.control").length), 1);

  // A corrupt critical control item holds the whole event, even with a valid interest.
  const critical = await oneBatch(t, [{ id: "m1", text: "以后别发器材周报了，我最近在学摄影" }], (request) => ({
    format: "observation.v2",
    items: [itemFor(request.events[0]!, {
      controls: [{ kind: "stop", target: "watch_unknown", purpose: "opening", quote: "以后别发器材周报了" }],
      interests: [{ label: "摄影", signal: "practice", quote: "我最近在学摄影" }],
    })],
  }));
  const criticalState = critical.service.layer10State()!;
  assert.equal(criticalState.counts.applied, 0);
  assert.equal(criticalState.pending, 1);
  assert.equal(critical.inspect((store) => store.inboundEvents())[0]!.status, "unverified");
  assert.equal(critical.inspect((store) => store.holds().filter((hold) => hold.state === "active").length), 0);
  assert.equal(critical.inspect((store) => store.evidence().filter((entry) => entry.purpose !== "observation.completion").length), 0);
});

test("P02.f: the batch window is 1.5 s silence, 3 items or the 5 s cap, and scheduler delay is recorded", async (t) => {
  // First ready input alone.
  const first = rig(t);
  const a = first.prepareTurn("m1", "第一条");
  first.finishTurn(a.ctx, a.runId);
  assert.equal(first.dueOf("lulu-layer10-batch"), EPOCH + 1_500);
  first.advance(1_499);
  await first.runDue();
  assert.equal(first.prompts.length, 0);
  first.advance(1);
  await first.runDue();
  assert.equal(first.prompts.length, 1);
  let batch = first.service.layer10State()!.batches[0]!;
  assert.equal(batch.eligibleAt, EPOCH + 1_500);
  assert.equal(batch.submittedAt, EPOCH + 1_500);
  assert.equal(batch.scheduledDelayMs, 0);

  // A second ready input at +1.4 s restarts the silence window.
  const second = rig(t);
  const b1 = second.prepareTurn("m1", "第一条");
  second.finishTurn(b1.ctx, b1.runId);
  second.advance(1_400);
  const b2 = second.prepareTurn("m2", "第二条");
  second.finishTurn(b2.ctx, b2.runId);
  assert.equal(second.dueOf("lulu-layer10-batch"), EPOCH + 2_900);
  second.advance(100);
  await second.runDue();
  assert.equal(second.prompts.length, 0);
  second.advance(1_400);
  await second.runDue();
  assert.equal(second.prompts.length, 1);
  batch = second.service.layer10State()!.batches[0]!;
  assert.equal(batch.eligibleAt, EPOCH + 2_900);
  assert.equal(second.request(second.prompts[0]!).events.length, 2);

  // A third ready input submits immediately in admission order.
  const third = rig(t);
  for (const [index, id] of ["m1", "m2", "m3"].entries()) {
    if (index) third.advance(400);
    const run = third.prepareTurn(id, "第" + (index + 1) + "条");
    third.finishTurn(run.ctx, run.runId);
  }
  assert.equal(third.dueOf("lulu-layer10-batch"), EPOCH + 800);
  await third.runDue();
  assert.equal(third.prompts.length, 1);
  batch = third.service.layer10State()!.batches[0]!;
  assert.equal(batch.eligibleAt, EPOCH + 800);
  assert.deepEqual(third.request(third.prompts[0]!).events.map((event) => event.text), ["第1条", "第2条", "第3条"]);

  // The cap is 5 s after the first ready input even when the second arrives late.
  const capped = rig(t);
  const c1 = capped.prepareTurn("m1", "第一条");
  capped.finishTurn(c1.ctx, c1.runId);
  capped.advance(4_000);
  const c2 = capped.prepareTurn("m2", "第二条");
  capped.finishTurn(c2.ctx, c2.runId);
  assert.equal(capped.dueOf("lulu-layer10-batch"), EPOCH + 5_000);
  capped.advance(999);
  await capped.runDue();
  assert.equal(capped.prompts.length, 0);
  capped.advance(1);
  await capped.runDue();
  assert.equal(capped.prompts.length, 1);
  batch = capped.service.layer10State()!.batches[0]!;
  assert.equal(batch.eligibleAt, EPOCH + 5_000);
  assert.equal(capped.request(capped.prompts[0]!).events.length, 2);

  // A late scheduler records its delay instead of pretending it was on time.
  const late = rig(t);
  const d1 = late.prepareTurn("m1", "第一条");
  late.finishTurn(d1.ctx, d1.runId);
  late.advance(1_800);
  await late.runDue();
  assert.equal(late.prompts.length, 1);
  batch = late.service.layer10State()!.batches[0]!;
  assert.equal(batch.eligibleAt, EPOCH + 1_500);
  assert.equal(batch.submittedAt, EPOCH + 1_800);
  assert.equal(batch.scheduledDelayMs, 300);
});

test("P02.f: an urgent control ends the window early without reordering", async (t) => {
  const r = rig(t, { layer10: { urgent: ({ messageId }) => messageId === "m2" } });
  const first = r.prepareTurn("m1", "第一条");
  r.finishTurn(first.ctx, first.runId);
  r.advance(400);
  const second = r.prepareTurn("m2", "紧急控制");
  r.finishTurn(second.ctx, second.runId);
  assert.equal(r.dueOf("lulu-layer10-batch"), EPOCH + 400);
  await r.runDue();
  assert.equal(r.prompts.length, 1);
  const requested = r.request(r.prompts[0]!);
  assert.deepEqual(requested.events.map((event) => event.text), ["第一条", "紧急控制"]);
  assert.deepEqual(requested.events.map((event) => event.seq), [1, 2]);
  const batch = r.service.layer10State()!.batches[0]!;
  assert.equal(batch.eligibleAt, EPOCH + 400);
  assert.equal(batch.submittedAt, EPOCH + 400);
});

test("P02.f: an oversized batch is shrunk without truncating text and a trailing withdrawal is still observed", async (t) => {
  const r = rig(t, { layer10: { maxBatchChars: 20 } });
  const withdrawal = "以后别发周报了";
  const long = "甲".repeat(15);
  const medium = "乙".repeat(10);
  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    return {
      format: "observation.v2",
      items: request.events.map((event) => itemFor(event, event.text === withdrawal
        ? { controls: [{ kind: "stop", target: "watch_7", purpose: "opening", quote: withdrawal }] }
        : {})),
    };
  });
  for (const [index, text] of [long, medium, withdrawal].entries()) {
    if (index) r.advance(0);
    const run = r.prepareTurn("m" + (index + 1), text);
    r.finishTurn(run.ctx, run.runId);
  }
  await r.runDue();
  assert.equal(r.prompts.length, 1);
  assert.deepEqual(r.request(r.prompts[0]!).events.map((event) => event.text), [long]);
  assert.equal(r.service.layer10State()!.pending, 2, "excluded inputs stay ready and protected");

  r.advance(1_500);
  await r.runDue();
  assert.equal(r.prompts.length, 2);
  assert.deepEqual(r.request(r.prompts[1]!).events.map((event) => event.text), [medium, withdrawal]);
  const state = r.service.layer10State()!;
  assert.deepEqual(state.batches.map((batch) => batch.eventIds.length), [1, 2]);
  assert.equal(state.pending, 0);
  const holds = r.inspect((store) => store.holds().filter((hold) => hold.state === "active"));
  assert.equal(holds.length, 1);
  assert.equal(holds[0]!.targetId, "watch_7");
  assert.equal(holds[0]!.reason, "verified_control:stop");

  // A single input larger than the whole budget moves to pending verification.
  const single = rig(t, { layer10: { maxBatchChars: 10 } });
  const turn = single.prepareTurn("m1", "超".repeat(30));
  single.finishTurn(turn.ctx, turn.runId);
  assert.equal(single.prompts.length, 0);
  const events = single.inspect((store) => store.inboundEvents());
  assert.equal(events.length, 1);
  assert.equal(events[0]!.status, "unverified");
  assert.equal(events[0]!.failureReason, "input_too_large");
  assert.equal(single.service.layer10State()!.counts.observationCalls, 0);
  single.advance(5_000);
  await single.runDue();
  assert.equal(single.prompts.length, 0);
  assert.equal(single.service.layer10State()!.pending, 1);
});

test("P04.b: cross-account, route, group, background and missing-id inputs cannot write owner records", async (t) => {
  const r = rig(t, { config: { weixin: w } });
  const phone = r.weixinCtx("m1");
  const refuse = (ctx: TurnContext & { runId: string }) => {
    r.service.prepare({}, ctx);
  };
  refuse({ ...phone, senderId: "guest" });
  refuse({ ...phone, accountId: "other-bot" });
  refuse({ ...phone, chatId: "another-route" });
  refuse({ ...phone, chatId: "group-chat", channelContext: { sender: { id: w.senderId }, chat: { id: "group-chat", luluMessageId: "m1" } } });
  refuse({ ...phone, jobId: "cron-job" });
  refuse({ ...phone, trigger: "heartbeat" });
  refuse({ ...phone, requesterDeviceId: DEVICE });
  refuse({ ...phone, channelContext: { sender: { id: "someone-else" }, chat: { id: w.senderId, luluMessageId: "m1" } } });
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.inspect((store) => store.inboundEvents().length), 0);
  assert.equal(r.inspect((store) => store.holds().length), 0);
  assert.equal(r.prompts.length, 0);

  // A verified owner input missing its key platform id is held, not discarded as
  // an outsider and never used to forge an owner event.
  const missing = r.weixinCtx("m1");
  missing.channelContext = { sender: { id: w.senderId }, chat: { id: w.senderId } };
  const prompt = r.service.prepare({}, missing);
  assert.ok(prompt);
  const events = r.inspect((store) => store.inboundEvents());
  assert.equal(events.length, 0);
  const holds = r.inspect((store) => store.holds().filter((hold) => hold.state === "active"));
  assert.equal(holds.length, 1);
  assert.equal(holds[0]!.targetId, "*");
  assert.equal(holds[0]!.purpose, "all");
  assert.equal(holds[0]!.reason, "owner_input_missing_source_id");
  assert.ok(r.logs.includes("layer10-admission-gap:owner_input_missing_source_id"));

  // A different verified binding cannot write into the first binding's store.
  const first = rig(t);
  const a = first.prepareTurn("m1", "绑定一");
  first.finishTurn(a.ctx, a.runId);
  first.advance(2_000);
  await first.runDue();
  const otherConfig: Config = { ...base, deviceId: "pet-device-2" };
  const other = new Service(otherConfig, first.port, { layer10: { file: first.file, create: true, catalog } });
  const ctx = { ...main, requesterDeviceId: "pet-device-2", trigger: "user", runId: "run-x", sessionId: "session" };
  other.prepare({ currentUserMessage: "绑定二", currentUserMessageId: "m-x" }, ctx);
  other.finish(success, { ...ctx, completedTurn: { sessionId: "session", entryId: "e-x" } });
  assert.equal(other.layer10State()!.available, false);
  other.close();
  assert.equal(first.inspect((store) => store.inboundEvents().length), 1);
  assert.ok(first.logs.includes("layer10-store-identity"));
});

test("P01.b: foreground failure or observation failure never replays the foreground turn or adds an observation", async (t) => {
  // Foreground failure and an assistant error message leave the input registered.
  const foreground = rig(t);
  const a = foreground.prepareTurn("m1", "一个问题");
  assert.ok(a.prompt);
  assert.equal(foreground.service.allowed(a.runId, "session"), true);
  foreground.service.finish({ success: false, messages: [] },
    { ...a.ctx, completedTurn: { sessionId: "session", entryId: "entry-a" } });
  assert.equal(foreground.service.allowed(a.runId, "session"), false);
  const b = foreground.prepareTurn("m2", "另一个问题");
  foreground.service.finish({ success: true, messages: [{ role: "user" }, { role: "assistant", stopReason: "error" }] },
    { ...b.ctx, completedTurn: { sessionId: "session", entryId: "entry-b" } });
  foreground.advance(5_000);
  await foreground.runDue();
  assert.equal(foreground.prompts.length, 0, "no automatic foreground replay or extra observation");
  const registered = foreground.inspect((store) => store.inboundEvents());
  assert.equal(registered.length, 2);
  assert.ok(registered.every((event) => event.status === "registered"));
  assert.equal(foreground.service.layer10State()!.pending, 2);
  assert.equal(foreground.service.layer10State()!.counts.observationCalls, 0);

  // Observation provider failure (503), timeout and an invalid body hold the
  // batch once; completed answers are not replayed and no extra observation runs.
  for (const failure of [
    async () => { throw Error("provider 503"); },
    async () => { throw new DOMException("The operation timed out", "TimeoutError"); },
  ]) {
    const r = rig(t);
    r.setModel(failure);
    const turn = r.prepareTurn("m1", "已经完成回答的问题");
    assert.ok(turn.prompt);
    r.finishTurn(turn.ctx, turn.runId);
    r.advance(2_000);
    await r.runDue();
    assert.equal(r.prompts.length, 1);
    const state = r.service.layer10State()!;
    assert.equal(state.counts.observationCalls, 1);
    assert.equal(state.counts.modelFailures, 1);
    assert.equal(state.pending, 1);
    const events = r.inspect((store) => store.inboundEvents());
    assert.equal(events[0]!.status, "unverified");
    assert.equal(events[0]!.failureReason, "observation_failed");
    r.advance(10_000);
    await r.runDue();
    assert.equal(r.prompts.length, 1);
  }

  // W02 has no Python dependency. An observation that reports an unbounded
  // risk still completes the event and leaves a protective hold.
  const pythonless = rig(t, { layer10: { catalog: { targets: [], globalTargets: [], newSlots: [] } } });
  pythonless.setModel(async (prompt) => {
    const request = pythonless.request(prompt);
    return {
      format: "observation.v2",
      items: [itemFor(request.events[0]!, {
        unresolved: [{ targets: [], purpose: "opening", quote: "别了", reason: "scope" }],
      })],
    };
  });
  const p = pythonless.prepareTurn("m1", "别了");
  assert.ok(p.prompt);
  pythonless.finishTurn(p.ctx, p.runId);
  pythonless.advance(2_000);
  await pythonless.runDue();
  assert.equal(pythonless.prompts.length, 1);
  const holds = pythonless.inspect((store) => store.holds().filter((hold) => hold.state === "active"));
  assert.equal(holds.length, 1);
  assert.equal(holds[0]!.targetId, "*");
  assert.equal(holds[0]!.purpose, "opening");
  assert.equal(holds[0]!.reason, "unresolved:scope");
  assert.equal(pythonless.service.layer10State()!.pending, 0);
});

test("A3 webchat stage has no persistent draft effect until paired-device admission", async (t) => {
  const r = rig(t);
  const state = r.service.layer10State()!;
  const store = LayerStore.open({
    file: state.file, scopeRef: state.scopeRef, bindingEpoch: state.bindingEpoch, create: false,
  });
  store.createDraft({ contentEventId: "content-1", effectiveVersion: "v1" });
  assert.equal(store.drafts()[0]!.state, "open");
  store.close();

  const raw = { sessionKey, messageId: "m-draft", senderId: "client", channel: "webchat", content: "新消息", isGroup: false };
  r.service.stage(raw, { ...raw, channelId: "webchat" });
  const snapshot = () => r.inspect((store) => ({ drafts: store.drafts(), events: store.inboundEvents() }));
  let after = snapshot();
  assert.equal(after.drafts[0]!.state, "open", "unverified webchat staging has no persistent effect");
  assert.equal(after.events.length, 0, "stage keeps only source metadata; prepare registers the event");
  assert.equal(r.logs.includes("layer10-draft-invalidated"), false);
  const baseCtx = {
    ...main, trigger: "user", sessionId: "session", channel: "webchat", senderId: "client",
  };
  assert.equal(r.service.prepare({}, { ...baseCtx, requesterDeviceId: "not-paired", runId: "run-wrong" }), undefined);
  after = snapshot();
  assert.equal(after.drafts[0]!.state, "open", "a non-owner webchat request cannot invalidate the draft");
  assert.equal(after.events.length, 0);
  assert.equal(r.service.prepare({}, { ...baseCtx, runId: "run-missing-device" }), undefined);
  after = snapshot();
  assert.equal(after.drafts[0]!.state, "open", "missing device identity cannot invalidate the draft");
  assert.equal(after.events.length, 0);

  const verified = { ...baseCtx, requesterDeviceId: DEVICE, runId: "run-verified" };
  assert.ok(r.service.prepare({ currentUserMessageId: "m-draft" }, verified));
  after = snapshot();
  assert.equal(after.drafts[0]!.state, "invalidated");
  assert.ok(["new_input", "session_changed"].includes(after.drafts[0]!.reason!),
    "verified admission invalidates the draft, with new_input or the first-session reason");
  assert.equal(after.events.length, 1);
  assert.equal(after.events[0]!.sourceMessageId, "m-draft");
  assert.equal(JSON.stringify(after.events).includes("新消息"), false, "the staged body is never persisted");
  assert.equal(r.logs.includes("layer10-draft-invalidated"), false);

  // Reset changes the session generation and leaves the stored input protected.
  const run = r.prepareTurn("m1", "重置前的话");
  r.finishTurn(run.ctx, run.runId);
  const before = r.service.layer10State()!.sessionEpoch;
  r.service.reset();
  const reset = r.service.layer10State()!;
  assert.notEqual(reset.sessionEpoch, before);
  assert.equal(r.inspect((store) => store.inboundEvents().length), 2);
});

test("A3 webchat same-id conflict cannot invalidate open drafts", async (t) => {
  const r = rig(t);
  const state = r.service.layer10State()!;
  const store = LayerStore.open({
    file: state.file, scopeRef: state.scopeRef, bindingEpoch: state.bindingEpoch, create: false,
  });
  store.createDraft({ contentEventId: "content-conflict", effectiveVersion: "v1" });
  store.close();
  const raw = { sessionKey, messageId: "m-conflict", senderId: "client", channel: "webchat", content: "第一版", isGroup: false };
  const transport = { ...raw, channelId: "webchat" };
  r.service.stage(raw, transport);
  r.service.stage({ ...raw, content: "冲突版本" }, transport);
  let after = r.inspect((store) => ({ drafts: store.drafts(), events: store.inboundEvents() }));
  assert.equal(after.drafts[0]!.state, "open");
  assert.equal(after.events.length, 0);
  r.service.prepare({ currentUserMessageId: "m-conflict" }, {
    ...main, requesterDeviceId: DEVICE, trigger: "user", runId: "run-conflict",
    sessionId: "session", channel: "webchat", senderId: "client",
  });
  after = r.inspect((store) => ({ drafts: store.drafts(), events: store.inboundEvents() }));
  assert.equal(after.drafts[0]!.state, "open");
  assert.equal(after.events.length, 0);
});

test("A3 trusted weixin staging still invalidates early; wrong sender or group is refused", async (t) => {
  const r = rig(t, { config: { weixin: w } });
  const state = r.service.layer10State()!;
  const store = LayerStore.open({
    file: state.file, scopeRef: state.scopeRef, bindingEpoch: state.bindingEpoch, create: false,
  });
  store.createDraft({ contentEventId: "content-weixin", effectiveVersion: "v1" });
  store.close();
  const badSender = {
    sessionKey, messageId: "wx-bad", senderId: "other", channel: w.channel, content: "微信消息", isGroup: false,
  };
  r.service.stage(badSender, {
    ...badSender, channelId: w.channel, accountId: w.accountId, conversationId: badSender.senderId,
  });
  const badAccount = {
    sessionKey, messageId: "wx-wrong-account", senderId: w.senderId, channel: w.channel,
    content: "微信消息", isGroup: false,
  };
  r.service.stage(badAccount, {
    ...badAccount, channelId: w.channel, accountId: "other-account", conversationId: w.senderId,
  });
  const group = {
    sessionKey, messageId: "wx-group", senderId: w.senderId, channel: w.channel, content: "微信消息", isGroup: true,
  };
  r.service.stage(group, {
    ...group, channelId: w.channel, accountId: w.accountId, conversationId: group.senderId,
  });
  let after = r.inspect((store) => ({ drafts: store.drafts(), events: store.inboundEvents() }));
  assert.equal(after.drafts[0]!.state, "open");
  assert.equal(after.events.length, 0);
  r.stageWeixin("wx-staged", "微信新消息");
  after = r.inspect((store) => ({ drafts: store.drafts(), events: store.inboundEvents() }));
  assert.equal(after.drafts[0]!.state, "invalidated");
  assert.equal(after.drafts[0]!.reason, "staged_input");
  assert.equal(after.events.length, 0);
});

test("A3 old-session replay/conflict cannot switch epoch or interrupt a newer in-flight observation", async (t) => {
  const r = rig(t);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    if (request.events.some((event) => event.text === "第二条")) {
      started.resolve();
      await release.promise;
    }
    return { format: "observation.v2", items: request.events.map((event) => itemFor(event)) };
  });
  const firstCtx = { ...main, requesterDeviceId: DEVICE, trigger: "user", runId: "run-s1", sessionId: "session-1" };
  assert.ok(r.service.prepare({ currentUserMessage: "第一条", currentUserMessageId: "m1" }, firstCtx));
  r.service.finish(success, { ...firstCtx, completedTurn: { sessionId: "session-1", entryId: "entry-s1" } });
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.inspect((store) => store.inboundEvents()[0]!.status), "applied");

  const secondCtx = { ...main, requesterDeviceId: DEVICE, trigger: "user", runId: "run-s2", sessionId: "session-2" };
  assert.ok(r.service.prepare({ currentUserMessage: "第二条", currentUserMessageId: "m2" }, secondCtx));
  r.service.finish(success, { ...secondCtx, completedTurn: { sessionId: "session-2", entryId: "entry-s2" } });
  r.advance(2_000);
  const running = r.runDue();
  await started.promise;

  const replayCtx = { ...firstCtx, runId: "run-s1-replay" };
  assert.ok(r.service.prepare({ currentUserMessage: "第一条", currentUserMessageId: "m1" }, replayCtx));
  r.service.finish(success, {
    ...replayCtx, completedTurn: { sessionId: "session-1", entryId: "entry-s1-replay" },
  });
  assert.ok(r.service.prepare({ currentUserMessage: "完全不同的旧内容", currentUserMessageId: "m1" }, {
    ...firstCtx, runId: "run-s1-conflict",
  }));
  release.resolve();
  await running;

  let state = r.service.layer10State()!;
  assert.equal(state.batches.at(-1)!.outcome, "applied");
  assert.equal(state.counts.unverified, 0);
  assert.equal(state.counts.duplicates, 1);
  assert.equal(state.counts.conflicts, 1);
  let events = r.inspect((store) => store.inboundEvents());
  assert.equal(events.find((event) => event.sourceMessageId === "m2")!.status, "applied");
  assert.equal(events.filter((event) => event.sourceMessageId === "m1").length, 1,
    "the conflicting old id is isolated and creates no new event");

  r.restart();
  r.advance(1_000);
  assert.ok(r.service.prepare({ currentUserMessage: "第一条", currentUserMessageId: "m1" }, {
    ...firstCtx, runId: "run-s1-restart",
  }));
  r.advance(2_000);
  await r.runDue();
  state = r.service.layer10State()!;
  assert.equal(state.counts.duplicates, 1);
  assert.equal(state.counts.observationCalls, 0);
  events = r.inspect((store) => store.inboundEvents());
  assert.equal(events.length, 2);
  assert.ok(events.every((event) => event.status === "applied"));

  // A real new session with a new id still changes the host generation and is
  // observed (including same text as an old applied event).
  const thirdCtx = { ...firstCtx, runId: "run-s3", sessionId: "session-3" };
  assert.ok(r.service.prepare({ currentUserMessage: "第一条", currentUserMessageId: "m3" }, thirdCtx));
  r.service.finish(success, { ...thirdCtx, completedTurn: { sessionId: "session-3", entryId: "entry-s3" } });
  r.advance(2_000);
  await r.runDue();
  events = r.inspect((store) => store.inboundEvents());
  assert.equal(events.length, 3);
  assert.equal(events.find((event) => event.sourceMessageId === "m3")!.status, "applied");
});

test("conflicting controls and unresolved targets become protective holds, never authority", async (t) => {
  const r = rig(t);
  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    return {
      format: "observation.v2",
      items: [itemFor(request.events[0]!, {
        controls: [
          { kind: "stop", target: "watch_7", purpose: "opening", quote: "以后别发器材周报了" },
          { kind: "resume", target: "watch_7", purpose: "opening", quote: "但这周还发" },
        ],
        unresolved: [{ targets: ["watch_7"], purpose: "research", quote: "但这周还发", reason: "duration" }],
      })],
    };
  });
  const run = r.prepareTurn("m1", "以后别发器材周报了，但这周还发");
  r.finishTurn(run.ctx, run.runId);
  const before = r.inspect((store) => ({ control: store.state().controlRevision, policy: store.state().policyRevision }));
  r.advance(1_600);
  await r.runDue();
  const state = r.service.layer10State()!;
  assert.equal(state.counts.applied, 1);
  assert.equal(state.pending, 0);
  const holds = r.inspect((store) => store.holds().filter((hold) => hold.state === "active"));
  const byKey = new Map(holds.map((hold) => [hold.targetId + "/" + hold.purpose, hold]));
  assert.equal(byKey.get("watch_7/opening")?.reason, "conflicting_control_proposals");
  assert.equal(byKey.get("watch_7/research")?.reason, "unresolved:duration");
  assert.equal(r.inspect((store) => store.derivedObjects().filter((entry) => entry.type === "lulu.observation.proposal.v1").length), 1);
  // The model wrote no control authority, policy change or publication attempt.
  const after = r.inspect((store) => ({ control: store.state().controlRevision, policy: store.state().policyRevision }));
  assert.equal(after.control, before.control);
  assert.equal(after.policy, before.policy);
  assert.equal(r.inspect((store) => store.attempts().length), 0);
});

test("PRB-03 P1 through Service/observer: a conflicting global proposal holds the wildcard scope", async (t) => {
  const controlCatalog: ObservationCatalog = {
    targets: [{ id: "A" }, { id: "B" }],
    globalTargets: ["global_all"],
    newSlots: [],
  };
  const r = rig(t, { layer10: { catalog: controlCatalog } });
  const short = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);
  const scopeRef = "lulu.scope." + short(JSON.stringify([OWNER]));
  const bindingEpoch = "b." + short(JSON.stringify([OWNER, DEVICE, null, null, null]));
  const withBook = <T>(fn: (book: ControlBook) => T): T => {
    const store = LayerStore.open({
      file: r.file, scopeRef, bindingEpoch, create: false, now: r.now, busyTimeoutMs: 5_000,
    });
    try {
      return fn(new ControlBook(store, { now: r.now }));
    } finally {
      store.close();
    }
  };
  {
    const store = LayerStore.open({
      file: r.file, scopeRef, bindingEpoch, create: true, now: r.now, busyTimeoutMs: 5_000,
    });
    try {
      const book = new ControlBook(store, { now: r.now });
      const a = book.grant({
        target: "A", purpose: "all",
        evidence: { eventId: "seed-prb03:A", quote: "授权 A all" },
        expiresAt: r.now() + 45 * 86_400_000,
      });
      const b = book.grant({
        target: "B", purpose: "opening",
        evidence: { eventId: "seed-prb03:B", quote: "授权 B opening" },
        expiresAt: r.now() + 45 * 86_400_000,
      });
      assert.equal(a.result, "applied", JSON.stringify(a));
      assert.equal(b.result, "applied", JSON.stringify(b));
    } finally {
      store.close();
    }
  }
  assert.equal(withBook((book) => book.evaluate({
    target: "A", purpose: "opening", now: r.now(),
  }).allowed), true);

  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    return {
      format: "observation.v2",
      items: [itemFor(request.events[0]!, {
        controls: [
          { kind: "stop", target: "global_all", purpose: "opening", quote: "全球停推" },
          { kind: "resume", target: "global_all", purpose: "opening", quote: "继续关注" },
        ],
      })],
    };
  });
  const run = r.prepareTurn("m-global-conflict", "全球停推，继续关注");
  r.finishTurn(run.ctx, run.runId);
  r.advance(1_600);
  await r.runDue();
  assert.equal(r.service.layer10State()!.counts.applied, 1);
  const holds = r.inspect((store) => store.holds().filter((hold) => hold.state === "active"));
  assert.equal(holds.some((hold) => hold.targetId === "global_all"), false,
    "the raw catalog alias is not the durable hold scope");
  assert.ok(holds.some((hold) =>
    hold.targetId === "*" && hold.purpose === "opening" && hold.reason === "conflicting_control_proposals"));
  withBook((book) => {
    assert.equal(book.evaluate({ target: "A", purpose: "opening", now: r.now() }).reason,
      "hold:conflicting_control_proposals");
    assert.equal(book.evaluate({ target: "B", purpose: "opening", now: r.now() }).reason,
      "hold:conflicting_control_proposals");
    assert.equal(book.evaluate({ target: "A", purpose: "research", now: r.now() }).allowed, true);
    assert.equal(book.grants().filter((row) => row.state === "active").length, 2);
  });
  assert.equal(r.inspect((store) => store.attempts().length), 0);
});

function b5Scope() {
  const short = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);
  return {
    scopeRef: "lulu.scope." + short(JSON.stringify([OWNER])),
    bindingEpoch: "b." + short(JSON.stringify([OWNER, DEVICE, null, null, null])),
  };
}

function b5Store<T>(r: ReturnType<typeof rig>, fn: (book: ControlBook) => T): T {
  const scope = b5Scope();
  const store = LayerStore.open({
    file: r.file, ...scope, create: false, now: r.now, busyTimeoutMs: 5_000,
  });
  try {
    return fn(new ControlBook(store, { now: r.now }));
  } finally {
    store.close();
  }
}

function b5Seed(r: ReturnType<typeof rig>) {
  const scope = b5Scope();
  const store = LayerStore.open({ file: r.file, ...scope, create: true, now: r.now, busyTimeoutMs: 5_000 });
  try {
    const book = new ControlBook(store, { now: r.now });
    for (const [target, purpose] of [["A", "all"], ["B", "opening"]] as const) {
      const granted = book.grant({
        target, purpose,
        evidence: { eventId: "seed-b5:" + target, quote: "授权 " + target + " " + purpose },
        expiresAt: r.now() + 45 * 86_400_000,
      });
      assert.equal(granted.result, "applied", JSON.stringify(granted));
    }
    const registered = book.registerContent({ target: "A", purpose: "opening", contentKey: "A:issue-1" });
    assert.equal(registered.result, "applied", JSON.stringify(registered));
  } finally {
    store.close();
  }
}

test("PRB-04 B5 through Service: an auto-claimed skip answer after restart affects only the shown issue", async (t) => {
  const controlCatalog: ObservationCatalog = {
    targets: [{ id: "A" }, { id: "B" }], globalTargets: [], newSlots: [],
  };
  const r = rig(t, {
    layer10: {
      catalog: controlCatalog,
      ambiguity: () => ({
        question: {
          action: "skip", yesMeaning: "keep", noMeaning: "apply", contentKey: "A:issue-1",
        },
        materialImpact: true,
      }),
    },
  });
  b5Seed(r);
  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    return {
      format: "observation.v2",
      items: [itemFor(request.events[0]!, {
        unresolved: [{ targets: ["A"], purpose: "opening", quote: "这期跳过吗", reason: "direction" }],
      })],
    };
  });
  const run = r.prepareTurn("m-skip", "这期跳过吗");
  r.finishTurn(run.ctx, run.runId);
  r.advance(1_600);
  await r.runDue();
  const question = b5Store(r, (book) => {
    const row = book.questions()[0]!;
    assert.equal(row.state, "asked");
    assert.equal(row.targetId, "A");
    assert.equal(row.contentKey, "A:issue-1");
    return row;
  });

  r.restart();
  const answer = b5Store(r, (book) => book.answerQuestion({
    questionId: question.id, choice: "no", ownerEventId: "m-skip-answer",
    quote: "跳过", ownerText: "这期跳过", contentKey: "A:issue-2", now: r.now(),
  }));
  assert.equal(answer.result, "applied", JSON.stringify(answer));
  const after = b5Store(r, (book) => ({
    skips: book.skips().map((row) => [row.targetId, row.purpose, row.contentKey]),
    holds: book.status().activeHolds,
    state: book.questions()[0]!.state,
    issue1: book.evaluate({
      target: "A", purpose: "opening", contentKey: "A:issue-1", now: r.now(),
    }),
    issue2: book.evaluate({
      target: "A", purpose: "opening", contentKey: "A:issue-2", now: r.now(),
    }),
    research: book.evaluate({ target: "A", purpose: "research", now: r.now() }),
    b: book.evaluate({ target: "B", purpose: "opening", now: r.now() }),
  }));
  assert.deepEqual(after.skips, [["A", "opening", "A:issue-1"]],
    "the reply-supplied A:issue-2 was ignored");
  assert.equal(after.state, "answered");
  assert.equal(after.issue1.reason, "skipped_once");
  assert.equal(after.issue1.allowed, false);
  assert.equal(after.issue2.allowed, true, "the next issue is unaffected");
  assert.equal(after.research.allowed, true, "an independent research purpose is unaffected");
  assert.equal(after.b.allowed, true, "another target is unaffected");
  assert.equal(after.holds.some((row) => row.incidentId === question.incidentId), false,
    "both the W02 placeholder and the W03 skip hold are released");

  const duplicate = b5Store(r, (book) => book.answerQuestion({
    questionId: question.id, choice: "no", ownerEventId: "m-skip-answer-late",
    quote: "跳过", ownerText: "这期跳过", contentKey: "A:issue-2", now: r.now(),
  }));
  assert.equal(duplicate.result, "duplicate");
  assert.equal(duplicate.reason, "already_answered");
  const afterDuplicate = b5Store(r, (book) => ({
    skips: book.skips().map((row) => row.contentKey),
    holds: book.status().activeHolds.length,
    state: book.questions()[0]!.state,
  }));
  assert.deepEqual(afterDuplicate, { skips: ["A:issue-1"], holds: 0, state: "answered" });
});

test("PRB-04 B5 through Service: explicit clarification and keep answer release only the answered holds", async (t) => {
  const controlCatalog: ObservationCatalog = {
    targets: [{ id: "A" }, { id: "B" }], globalTargets: [], newSlots: [],
  };
  const r = rig(t, {
    layer10: {
      catalog: controlCatalog,
      ambiguity: () => ({
        question: {
          action: "skip", yesMeaning: "keep", noMeaning: "apply", contentKey: "A:issue-1",
        },
        materialImpact: false,
      }),
    },
  });
  b5Seed(r);
  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    return {
      format: "observation.v2",
      items: [itemFor(request.events[0]!, {
        unresolved: [{ targets: ["A"], purpose: "opening", quote: "这期保留吗", reason: "direction" }],
      })],
    };
  });
  const run = r.prepareTurn("m-keep", "这期保留吗");
  r.finishTurn(run.ctx, run.runId);
  r.advance(1_600);
  await r.runDue();
  const question = b5Store(r, (book) => {
    const row = book.questions()[0]!;
    assert.equal(row.state, "pending");
    const asked = book.requestClarification({
      incidentId: row.incidentId, targetId: "A", purpose: "opening", materialImpact: true,
    });
    assert.equal(asked.result, "applied", JSON.stringify(asked));
    assert.equal(book.questions()[0]!.state, "asked");
    return book.questions()[0]!;
  });

  r.restart();
  const ambiguous = b5Store(r, (book) => book.answerQuestion({
    questionId: question.id, choice: "ambiguous", ownerEventId: "m-keep-ambiguous",
    quote: "再看看", ownerText: "再看看", now: r.now(),
  }));
  assert.equal(ambiguous.result, "held");
  assert.equal(ambiguous.reason, "ambiguous_direction");
  assert.equal(b5Store(r, (book) => book.questions()[0]!.state), "asked");
  assert.equal(b5Store(r, (book) => book.status().activeHolds
    .some((row) => row.incidentId === question.incidentId)), true,
  "an ambiguous reply does not release the unresolved protection");

  const answer = b5Store(r, (book) => book.answerQuestion({
    questionId: question.id, choice: "yes", ownerEventId: "m-keep-answer",
    quote: "保留", ownerText: "这期保留", contentKey: "A:issue-2", now: r.now(),
  }));
  assert.equal(answer.result, "applied", JSON.stringify(answer));
  assert.equal(answer.reason, "keep");
  const after = b5Store(r, (book) => ({
    skips: book.skips().length,
    holds: book.status().activeHolds.length,
    state: book.questions()[0]!.state,
    issue1: book.evaluate({
      target: "A", purpose: "opening", contentKey: "A:issue-1", now: r.now(),
    }),
    issue2: book.evaluate({
      target: "A", purpose: "opening", contentKey: "A:issue-2", now: r.now(),
    }),
    research: book.evaluate({ target: "A", purpose: "research", now: r.now() }),
    b: book.evaluate({ target: "B", purpose: "opening", now: r.now() }),
  }));
  assert.deepEqual(after, {
    skips: 0,
    holds: 0,
    state: "answered",
    issue1: { ...after.issue1, allowed: true },
    issue2: { ...after.issue2, allowed: true },
    research: { ...after.research, allowed: true },
    b: { ...after.b, allowed: true },
  });
});

test("PRB-04 B5 through Service: an expired question keeps its unresolved protections", async (t) => {
  const controlCatalog: ObservationCatalog = {
    targets: [{ id: "A" }, { id: "B" }], globalTargets: [], newSlots: [],
  };
  const r = rig(t, {
    layer10: {
      catalog: controlCatalog,
      ambiguity: () => ({
        question: {
          action: "skip", yesMeaning: "keep", noMeaning: "apply",
          contentKey: "A:issue-1", expiresAt: EPOCH + 5_000,
        },
        materialImpact: true,
      }),
    },
  });
  b5Seed(r);
  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    return {
      format: "observation.v2",
      items: [itemFor(request.events[0]!, {
        unresolved: [{ targets: ["A"], purpose: "opening", quote: "这期要跳过吗", reason: "duration" }],
      })],
    };
  });
  const run = r.prepareTurn("m-expired", "这期要跳过吗");
  r.finishTurn(run.ctx, run.runId);
  r.advance(1_600);
  await r.runDue();
  const question = b5Store(r, (book) => book.questions()[0]!);
  assert.equal(question.state, "asked");
  r.advance(6_000);
  const answer = b5Store(r, (book) => book.answerQuestion({
    questionId: question.id, choice: "no", ownerEventId: "m-expired-answer",
    quote: "跳过", ownerText: "这期跳过", contentKey: "A:issue-2", now: r.now(),
  }));
  assert.equal(answer.result, "denied");
  assert.equal(answer.reason, "question_expired");
  const after = b5Store(r, (book) => ({
    state: book.questions()[0]!.state,
    skips: book.skips().length,
    holds: book.status().activeHolds.filter((row) => row.incidentId === question.incidentId),
    decision: book.evaluate({
      target: "A", purpose: "opening", contentKey: "A:issue-1", now: r.now(),
    }),
  }));
  assert.equal(after.state, "expired");
  assert.equal(after.skips, 0);
  assert.equal(after.holds.some((row) => row.targetId === "A"), true);
  assert.equal(after.holds.some((row) => row.targetId === "A:issue-1"), true);
  assert.equal(after.decision.allowed, false);
  assert.equal(after.decision.reason, "hold:unresolved:duration");
});

test("PRB-04 W06 through Service: the observer receives program experience candidates and a continuation adds no date", async (t) => {
  const r = rig(t);
  let candidateCount = 0;
  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    const candidates = (request as typeof request & {
      interestCandidates?: { id: string; label: string; date: string }[];
    }).interestCandidates ?? [];
    candidateCount = candidates.length;
    const event = request.events[0]!;
    return {
      format: "observation.v2",
      items: [itemFor(event, {
        interests: event.text === "昨晚拍了月亮"
          ? [{ label: "摄影", signal: "practice", quote: "昨晚拍了月亮", experience: { mode: "new" } }]
          : [{
            label: "摄影", signal: "mention", quote: "这就是昨天那张",
            experience: { mode: "continue", ref: candidates[0]!.id },
          }],
      })],
    };
  });
  const first = r.prepareTurn("m-exp-1", "昨晚拍了月亮");
  r.finishTurn(first.ctx, first.runId);
  r.advance(1_600);
  await r.runDue();
  assert.equal(candidateCount, 0, "there is no prior owner experience before the first practice");
  r.advance(86_400_000);
  const second = r.prepareTurn("m-exp-2", "这就是昨天那张");
  r.finishTurn(second.ctx, second.runId);
  r.advance(1_600);
  await r.runDue();
  assert.equal(candidateCount, 1, "the second observation is given the program-owned experience id");
  const stored = r.inspect((store) => {
    const topic = store.db.prepare("SELECT topic_id FROM interest_topic WHERE label = '摄影'").get() as { topic_id: string };
    return {
      state: store.db.prepare("SELECT state, support_count, support_dates FROM interest_state WHERE topic_id = ?")
        .get(topic.topic_id) as { state: string; support_count: number; support_dates: string },
      experiences: Number((store.db.prepare(
        "SELECT count(*) AS n FROM interest_experience WHERE topic_id = ? AND state = 'current'",
      ).get(topic.topic_id) as { n: number }).n),
      contributions: Number((store.db.prepare(
        "SELECT count(*) AS n FROM interest_contribution WHERE topic_id = ? AND state = 'current'",
      ).get(topic.topic_id) as { n: number }).n),
    };
  });
  assert.equal(stored.state.state, "tentative");
  assert.equal(stored.state.support_count, 1);
  assert.equal(JSON.parse(stored.state.support_dates).length, 1);
  assert.equal(stored.experiences, 1);
  assert.equal(stored.contributions, 2);
});

test("W12 review: the formal learning switch gates W06 ingest while preserving observation and protective controls", async (t) => {
  const r = rig(t, { config: { layer10: { observation: true, learning: false } } });
  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    return {
      format: "observation.v2",
      items: [itemFor(request.events[0]!, {
        controls: [{ kind: "stop", target: "watch_7", purpose: "opening", quote: "以后别发器材周报了" }],
        interests: [{ label: "摄影", signal: "practice", quote: "我最近在学摄影" }],
      })],
    };
  });
  const run = r.prepareTurn("m-learning-off", "以后别发器材周报了，我最近在学摄影");
  r.finishTurn(run.ctx, run.runId);
  r.advance(2_000);
  await r.runDue();
  const state = r.service.layer10State()!;
  assert.equal(state.counts.applied, 1, "joint observation still commits protective controls");
  const stored = r.inspect((store) => {
    const exists = (table: string) => !!store.db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type='table' AND name=?").get(table);
    const count = (table: string) => exists(table)
      ? Number((store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n) : 0;
    return {
      holds: store.holds().filter((hold) => hold.state === "active").length,
      proposed: store.derivedObjects().filter((entry) => entry.state === "current").length,
      topics: count("interest_topic"), contributions: count("interest_contribution"), feedback: count("interest_feedback"),
    };
  });
  assert.equal(stored.holds, 1, "protective control is still applied");
  assert.equal(stored.proposed, 1, "the inert observation proposal is still recorded");
  assert.equal(stored.topics, 0, "learning off creates no topic");
  assert.equal(stored.contributions, 0, "learning off creates no interest contribution");
  assert.equal(stored.feedback, 0, "learning off creates no feedback");
});

test("W12 review: observation_model budget 0 blocks the model call before the provider is invoked", async (t) => {
  const r = rig(t, { config: { layer10: { observation: true, budget: { observationModel: 0 } } } });
  const run = r.prepareTurn("m-observation-budget", "你好");
  r.finishTurn(run.ctx, run.runId);
  r.advance(2_000);
  await r.runDue();
  assert.equal(r.calls.length, 0, "zero observation budget makes no provider call");
  const state = r.service.layer10State()!;
  assert.equal(state.counts.observationCalls, 0);
  assert.equal(state.counts.modelFailures, 0);
  assert.equal(r.logs.some((entry) => entry.startsWith("layer10-observation-budget-")), true);
  const unverified = r.inspect((store) => store.inboundEvents().filter((event) => event.status === "unverified").length);
  assert.equal(unverified, 1, "blocked input waits for explicit reconciliation instead of looping");
});
