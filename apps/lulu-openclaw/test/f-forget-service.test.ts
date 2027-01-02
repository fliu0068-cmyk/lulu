import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { InterestBook, LayerStore } from "../core/index.ts";
import { main, sessionKey, type Config, type TurnContext } from "../src/config.ts";
import type { Layer10Options, ObservationCatalog } from "../src/observation/index.ts";
import type { Model } from "../src/model.ts";
import { Service, type Port } from "../src/service.ts";
import { readIncrements } from "../src/migration/index.ts";

const EPOCH = Date.parse("2027-01-05T02:00:00.000Z");
const DEVICE = "pet-device";
const OWNER = "owner-jia";
const generation = { ...main, storePath: "fixture", sessionId: "session", lifecycleRevision: null };
const base: Config = {
  enabled: true, ownerId: OWNER, deviceId: DEVICE, sessionKey, proactive: true, layer10: { observation: true, learning: true, research: false, opening: false, reflection: false, weixin_delivery: false } as any,
  policy: { social: true, quietStart: 0, quietEnd: 0, idleMs: 0, cooldownMs: 0 },
};
const catalog: ObservationCatalog = {
  targets: [{ id: "watch_7", label: "摄影器材周报" }, { id: "watch_8", label: "小说周报" }],
  globalTargets: ["global"], newSlots: ["slot_1"],
};
const success = { success: true, messages: [{ role: "user" }, { role: "assistant", stopReason: "stop" }] };
const LAYER = { observation: true, learning: true, research: false, opening: false, reflection: false, weixin_delivery: false };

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

function rig(t: TestContext, options: { config?: Partial<Config>; layer10?: Partial<Layer10Options> } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "lulu-f-forget-service-"));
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
  const layer10: Layer10Options = { file, create: true, catalog, observationFormat: "v2", ...(options.layer10 ?? {}) };
  const service = new Service(config, port, { layer10 });
  t.after(() => { service.close(); rmSync(directory, { recursive: true, force: true }); });
  async function runDue() {
    for (let guard = 0; guard < 60; guard++) {
      let next: [string, { job: Parameters<Port["schedule"]>[0]; dueAt: number }] | undefined;
      for (const entry of jobs) {
        if (entry[1].dueAt <= now && (!next || entry[1].dueAt < next[1].dueAt || (entry[1].dueAt === next[1].dueAt && entry[0] < next[0]))) next = entry;
      }
      if (!next) return;
      jobs.delete(next[0]);
      await next[1].job.run();
    }
    throw Error("runDue did not settle");
  }
  function prepareTurn(id: string, text: string) {
    const ctx: TurnContext & { runId: string } = { ...main, requesterDeviceId: DEVICE, trigger: "user", runId: "run-" + id, sessionId: "session" };
    const prompt = service.prepare({ currentUserMessage: text, currentUserMessageId: id }, ctx);
    return { ctx, prompt };
  }
  function finishTurn(ctx: TurnContext & { runId: string }) {
    service.finish(success, { ...ctx, completedTurn: { sessionId: "session", entryId: "entry-" + ctx.runId } });
  }
  function inspect<T>(fn: (store: LayerStore) => T): T {
    const state = service.layer10State();
    assert.ok(state);
    const store = LayerStore.open({ file: state.file, scopeRef: state.scopeRef, bindingEpoch: state.bindingEpoch, readOnly: true });
    try { return fn(store); } finally { store.close(); }
  }
  return {
    service, logs, prompts,
    advance: (ms: number) => { now += ms; },
    runDue, setModel: (next: Model) => { handler = next; }, prepareTurn, finishTurn, request: requestOf, inspect,
  };
}

/** Synthetic E1: two targets甲/乙 + independent interest, scripted observation.v2. */
async function harness(t: TestContext) {
  const r = rig(t);
  const batch = async (key: string, text: string, select: (event: { event: string; text: string }) => Record<string, unknown>) => {
    r.setModel(async (prompt) => {
      const req = r.request(prompt);
      return { format: "observation.v2" as const, items: req.events.map((event) => itemFor(event, select(event))) };
    });
    const run = r.prepareTurn(key, text);
    r.finishTurn(run.ctx);
    r.advance(2200);
    await r.runDue();
    return r.service.layer10State()!.batches.at(-1)?.outcome;
  };
  await batch("like", "我一直喜欢摄影。", (event) => ({ interests: [{ label: "摄影", signal: "explicit", quote: event.text }] }));
  await batch("style", "摄影器材周报以后请先说结论。", (event) => ({ feedback: [{ target: "watch_7", axis: "style", value: "correction", quote: event.text }] }));
  await batch("other", "小说周报的写法我很喜欢。", (event) => ({ feedback: [{ target: "watch_8", axis: "style", value: "positive", quote: event.text }] }));
  return { r, batch };
}

function read(r: ReturnType<typeof rig>) {
  return r.inspect((store) => {
    const book = new InterestBook(store, { now: () => EPOCH + 1_000_000, timeZone: "Asia/Shanghai" });
    const view = book.readPersonalization({ now: EPOCH + 1_000_000 });
    const feedback: [string, string, number][] = view.feedback.map((row) => [row.targetId, row.value, row.count]);
    const exists = (table: string) => !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    const control = exists("control_log") ? (store.db.prepare("SELECT action, result FROM control_log ORDER BY id").all() as { action: string; result: string }[]).map((x) => [x.action, x.result]) : [];
    const forgetRuns = exists("w12_cleanup_run") ? (store.db.prepare("SELECT kind, state FROM w12_cleanup_run WHERE kind='forget'").all() as { kind: string; state: string }[]).map((x) => [x.kind, x.state]) : [];
    return { feedback, feedbackInExpression: view.feedback.length, control, forgetRuns };
  });
}

test("R2 inbound observation forget immediately refuses甲 feedback and creates W12 run", async (t) => {
  const { r, batch } = await harness(t);
  const before = read(r);
  assert.deepEqual(before.feedback.map((x) => x[0]), ["watch_7", "watch_8"]);
  await batch("control", "忘记关于摄影器材周报的全部记录，包括我给过的表达反馈。", (event) => ({
    controls: [{ kind: "forget", target: "watch_7", purpose: "all", quote: event.text }],
  }));
  const afterRead = read(r);
  assert.deepEqual(afterRead.control.at(-1), ["forget", "applied"]);
  assert.ok(!afterRead.feedback.some((x) => x[0] === "watch_7"), "forgotten target feedback is never readable");
  assert.ok(afterRead.feedback.some((x) => x[0] === "watch_8"), "independent target feedback survives");
  assert.equal(afterRead.feedbackInExpression, 1);
  assert.ok(afterRead.forgetRuns.length >= 1, "the applied forget starts a W12 run");
  const interests = r.inspect((store) => new InterestBook(store, { now: () => EPOCH + 1_000_000, timeZone: "Asia/Shanghai" }).readPersonalization({ now: EPOCH + 1_000_000 }).interests.map((x) => x.label));
  assert.deepEqual(interests, ["摄影"], "independent interest survives");
});

test("R4 Service.forget(targetId only) scopes feedback and creates a real forget run", async (t) => {
  const { r } = await harness(t);
  const result = r.service.forget({ targetId: "watch_7" });
  assert.ok(result);
  assert.ok(result.revokedRoots >= 1, "target-only forget resolves affected feedback roots");
  const afterRead = read(r);
  assert.ok(!afterRead.feedback.some((x) => x[0] === "watch_7"), "forgotten target feedback is gone after target-only Service.forget");
  assert.ok(afterRead.feedback.some((x) => x[0] === "watch_8"), "other target feedback survives");
  assert.equal(afterRead.feedbackInExpression, 1);
  assert.ok(afterRead.forgetRuns.length >= 1);
});

test("R5 distinct-root extra evidenceRoot still removes only甲 and preserves乙", async (t) => {
  const { r } = await harness(t);
  const root = r.inspect((store) => (store.db.prepare("SELECT root_id FROM interest_feedback WHERE target_id='watch_7' LIMIT 1").get() as { root_id: string } | undefined)?.root_id);
  assert.ok(root);
  const result = r.service.forget({ targetId: "watch_7", evidenceRoots: [root] });
  assert.ok(result);
  const afterRead = read(r);
  assert.ok(!afterRead.feedback.some((x) => x[0] === "watch_7"));
  assert.ok(afterRead.feedback.some((x) => x[0] === "watch_8"));
  assert.equal(afterRead.feedbackInExpression, 1);
});

test("R9 shared message inbound forget removes only甲 and preserves乙 evidence/feedback", async (t) => {
  const r = rig(t);
  const batch = async (key: string, text: string, select: (event: { event: string; text: string }) => Record<string, unknown>) => {
    r.setModel(async (prompt) => {
      const req = r.request(prompt);
      return { format: "observation.v2" as const, items: req.events.map((event) => itemFor(event, select(event))) };
    });
    const run = r.prepareTurn(key, text);
    r.finishTurn(run.ctx);
    r.advance(2200);
    await r.runDue();
  };
  await batch("like", "我一直喜欢摄影。", (event) => ({ interests: [{ label: "摄影", signal: "explicit", quote: event.text }] }));
  await batch("both", "摄影器材周报以后请先说结论。小说周报的写法我很喜欢。", (event) => ({
    feedback: [
      { target: "watch_7", axis: "style", value: "correction", quote: "摄影器材周报以后请先说结论。" },
      { target: "watch_8", axis: "style", value: "positive", quote: "小说周报的写法我很喜欢。" },
    ],
  }));
  const distinct = r.inspect((store) => Number((store.db.prepare("SELECT count(DISTINCT root_id) AS n FROM interest_feedback").get() as { n: number }).n));
  assert.equal(distinct, 1);
  const root = r.inspect((store) => (store.db.prepare("SELECT root_id FROM interest_feedback WHERE target_id='watch_7' LIMIT 1").get() as { root_id: string }).root_id);
  await batch("control", "忘记关于摄影器材周报的全部记录，包括我给过的表达反馈。", (event) => ({
    controls: [{ kind: "forget", target: "watch_7", purpose: "all", quote: event.text }],
  }));
  const afterRead = read(r);
  assert.deepEqual(afterRead.control.at(-1), ["forget", "applied"]);
  assert.ok(!afterRead.feedback.some((x) => x[0] === "watch_7"));
  assert.ok(afterRead.feedback.some((x) => x[0] === "watch_8"), "shared message keeps乙's feedback");
  assert.equal(afterRead.feedbackInExpression, 1);
  const rootStill = r.inspect((store) => !!store.db.prepare("SELECT 1 FROM interest_feedback WHERE target_id='watch_8' AND root_id = ?").get(root));
  assert.equal(rootStill, true, "the shared message root remains for乙");
});

test("R10 shared message Service.forget(targetId only) removes only甲", async (t) => {
  const r = rig(t);
  const batch = async (key: string, text: string, select: (event: { event: string; text: string }) => Record<string, unknown>) => {
    r.setModel(async (prompt) => {
      const req = r.request(prompt);
      return { format: "observation.v2" as const, items: req.events.map((event) => itemFor(event, select(event))) };
    });
    const run = r.prepareTurn(key, text);
    r.finishTurn(run.ctx);
    r.advance(2200);
    await r.runDue();
  };
  await batch("like", "我一直喜欢摄影。", (event) => ({ interests: [{ label: "摄影", signal: "explicit", quote: event.text }] }));
  await batch("both", "摄影器材周报以后请先说结论。小说周报的写法我很喜欢。", (event) => ({
    feedback: [
      { target: "watch_7", axis: "style", value: "correction", quote: "摄影器材周报以后请先说结论。" },
      { target: "watch_8", axis: "style", value: "positive", quote: "小说周报的写法我很喜欢。" },
    ],
  }));
  const result = r.service.forget({ targetId: "watch_7" });
  assert.ok(result);
  const afterRead = read(r);
  assert.ok(!afterRead.feedback.some((x) => x[0] === "watch_7"));
  assert.ok(afterRead.feedback.some((x) => x[0] === "watch_8"));
  assert.equal(afterRead.feedbackInExpression, 1);
});

test("R11 shared-root extra evidenceRoot is target-scoped:乙 survives", async (t) => {
  const r = rig(t);
  const batch = async (key: string, text: string, select: (event: { event: string; text: string }) => Record<string, unknown>) => {
    r.setModel(async (prompt) => {
      const req = r.request(prompt);
      return { format: "observation.v2" as const, items: req.events.map((event) => itemFor(event, select(event))) };
    });
    const run = r.prepareTurn(key, text);
    r.finishTurn(run.ctx);
    r.advance(2200);
    await r.runDue();
  };
  await batch("like", "我一直喜欢摄影。", (event) => ({ interests: [{ label: "摄影", signal: "explicit", quote: event.text }] }));
  await batch("both", "摄影器材周报以后请先说结论。小说周报的写法我很喜欢。", (event) => ({
    feedback: [
      { target: "watch_7", axis: "style", value: "correction", quote: "摄影器材周报以后请先说结论。" },
      { target: "watch_8", axis: "style", value: "positive", quote: "小说周报的写法我很喜欢。" },
    ],
  }));
  const root = r.inspect((store) => (store.db.prepare("SELECT root_id FROM interest_feedback WHERE target_id='watch_7' LIMIT 1").get() as { root_id: string }).root_id);
  const result = r.service.forget({ targetId: "watch_7", evidenceRoots: [root] });
  assert.ok(result);
  const afterRead = read(r);
  assert.ok(!afterRead.feedback.some((x) => x[0] === "watch_7"), "甲 is removed");
  assert.ok(afterRead.feedback.some((x) => x[0] === "watch_8"), "extra root must not delete乙");
  assert.equal(afterRead.feedbackInExpression, 1);
});

test("F/W03 batch: forget followed by a new research delegation keeps the later authority", async (t) => {
  const journalDir = mkdtempSync(join(tmpdir(), "lulu-f-safety-journal-"));
  const journalFile = join(journalDir, "journal.sqlite");
  t.after(() => rmSync(journalDir, { recursive: true, force: true }));
  const r = rig(t, {
    config: { layer10: {
      ...(base.layer10 as Record<string, unknown>), research: true,
      query: { publicScope: ["watch_7"], timeWindows: [] },
    } as any },
    layer10: { journalFile },
  });
  const forgetText = "忘记关于摄影器材周报的记录";
  const delegateText = "重新帮我查摄影器材周报的公开更新";
  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    return {
      format: "observation.v2" as const,
      items: request.events.map((event) => itemFor(event, event.text === forgetText
        ? { controls: [{ kind: "forget", target: "watch_7", purpose: "all", quote: forgetText }] }
        : { requests: [{ kind: "delegate", target: "watch_7", purpose: "research", quote: delegateText, term: "short" }] })),
    };
  });
  const first = r.prepareTurn("m-forget-batch", forgetText);
  r.finishTurn(first.ctx);
  r.advance(100);
  const second = r.prepareTurn("m-delegate-batch", delegateText);
  r.finishTurn(second.ctx);
  r.advance(2_500);
  await r.runDue();

  assert.equal(r.prompts.length, 1, "both events are observed in one batch");
  assert.equal(r.request(r.prompts[0]!).events.length, 2);
  assert.equal(r.service.layer10State()!.batches.at(-1)?.outcome, "applied");
  const log = r.inspect((store) => (store.db.prepare(
    "SELECT event_id, action, result, target_id FROM control_log ORDER BY id").all() as { event_id: string | null; action: string; result: string; target_id: string | null }[]));
  const forget = log.find((row) => row.action === "forget");
  const delegate = log.find((row) => row.action === "delegate");
  assert.equal(forget?.result, "applied");
  assert.equal(delegate?.result, "applied");
  const grant = r.inspect((store) => store.db.prepare(
    "SELECT state FROM control_grant WHERE target_id = 'watch_7' AND purpose = 'research'").get() as { state: string } | undefined);
  assert.equal(grant?.state, "active", "the newer delegation in the same batch survives post-commit cleanup");
  const forgetRoot = forget?.event_id;
  assert.ok(forgetRoot, "the applied forget has a control log event");
  assert.equal(r.inspect((store) => Number((store.db.prepare(
    "SELECT count(*) AS n FROM evidence_use WHERE root_id = ? AND signal = 'forget' AND quote_span = ? AND state = 'current'"
  ).get(forgetRoot, forgetText) as { n: number }).n)), 0,
  "the forget command's own observation.control quote is no longer current");
  assert.equal(r.inspect((store) => Number((store.db.prepare(
    "SELECT count(*) AS n FROM w12_cleanup_run WHERE kind = 'forget'").get() as { n: number }).n)), 1,
  "the applied forget still starts one durable W12 cleanup run");
  const deletion = readIncrements(journalFile).find((increment) => increment.kind === "deletion");
  const payload = deletion?.payload as { targetId?: string; purpose?: string; reason?: string } | undefined;
  assert.equal(payload?.targetId, "watch_7", "the safety journal records the natural-chat forget target");
  assert.equal(payload?.purpose, "all", "the safety journal preserves the applied forget purpose");
  assert.equal(payload?.reason, "owner_control_forget");
});

test("F/W03 backups: a safety-journal failure aborts the forget commit instead of accepting an unjournaled deletion", async (t) => {
  const invalidJournal = mkdtempSync(join(tmpdir(), "lulu-f-invalid-journal-"));
  t.after(() => rmSync(invalidJournal, { recursive: true, force: true }));
  const r = rig(t, { layer10: { journalFile: invalidJournal } });
  const feedbackText = "摄影器材周报以后请先说结论。";
  const forgetText = "忘记关于摄影器材周报的全部记录";
  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    return {
      format: "observation.v2" as const,
      items: request.events.map((event) => itemFor(event, event.text === feedbackText
        ? { feedback: [{ target: "watch_7", axis: "style", value: "correction", quote: event.text }] }
        : { controls: [{ kind: "forget", target: "watch_7", purpose: "all", quote: event.text }] })),
    };
  });
  const send = async (id: string, text: string) => {
    const run = r.prepareTurn(id, text);
    r.finishTurn(run.ctx);
    r.advance(2_500);
    await r.runDue();
  };
  await send("m-journal-feedback", feedbackText);
  const before = read(r);
  assert.deepEqual(before.feedback.map((row) => row[0]), ["watch_7"]);
  await send("m-journal-forget-failure", forgetText);
  const after = read(r);
  assert.deepEqual(after.feedback.map((row) => row[0]), ["watch_7"],
    "the journal write-ahead failure rolls back the W03 forget so learning remains current");
  const state = r.inspect((store) => ({
    forgetLogs: Number((store.db.prepare("SELECT count(*) AS n FROM control_log WHERE action = 'forget'").get() as { n: number }).n),
    forgetRuns: Number((store.db.prepare("SELECT count(*) AS n FROM w12_cleanup_run WHERE kind = 'forget'").get() as { n: number }).n),
  }));
  assert.equal(state.forgetLogs, 0, "no forget control log was committed without the journal record");
  assert.equal(state.forgetRuns, 0, "no cleanup run was committed without the journal record");
});

test("F/W03 delegation evidence: forgetting the target revokes the delegation request quote", async (t) => {
  const r = rig(t, { config: { layer10: {
    ...(base.layer10 as Record<string, unknown>), research: true,
    query: { publicScope: ["watch_7"], timeWindows: [] },
  } as any } });
  const delegateText = "帮我查摄影器材周报的公开更新";
  const forgetText = "忘记关于摄影器材周报的全部记录";
  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    return {
      format: "observation.v2" as const,
      items: request.events.map((event) => itemFor(event, event.text === delegateText
        ? { requests: [{ kind: "delegate", target: "watch_7", purpose: "research", quote: delegateText, term: "short" }] }
        : { controls: [{ kind: "forget", target: "watch_7", purpose: "all", quote: forgetText }] })),
    };
  });
  const delegated = r.prepareTurn("m-delegate-evidence", delegateText);
  r.finishTurn(delegated.ctx);
  r.advance(2_500);
  await r.runDue();
  const before = r.inspect((store) => store.evidence().filter((row) =>
    row.purpose === "observation.request" && row.quoteSpan === delegateText));
  assert.equal(before.length, 1, "the delegation request records owner quote evidence");
  assert.equal(before[0]!.state, "current");
  const rootId = String(before[0]!.rootId);
  const ignored = r.prepareTurn("m-forget-evidence", forgetText);
  r.finishTurn(ignored.ctx);
  r.advance(2_500);
  await r.runDue();
  const after = r.inspect((store) => ({
    current: Number((store.db.prepare(
      "SELECT count(*) AS n FROM evidence_use WHERE root_id = ? AND purpose = 'observation.request' AND state = 'current'"
    ).get(rootId) as { n: number }).n),
    quote: Number((store.db.prepare(
      "SELECT count(*) AS n FROM evidence_use WHERE root_id = ? AND quote_span = ? AND state = 'current'"
    ).get(rootId, delegateText) as { n: number }).n),
    links: Number((store.db.prepare(
      "SELECT count(*) AS n FROM control_evidence_link WHERE target_id = 'watch_7'"
    ).get() as { n: number }).n),
  }));
  assert.equal(after.current, 0, "forgetting the target revokes the delegation request evidence");
  assert.equal(after.quote, 0, "the owner's delegation quote is no longer current");
  assert.equal(after.links, 0, "the target's control evidence link is removed");
});

test("F/W03 unresolved evidence: forgetting the target revokes the unresolved quote and derived proposal", async (t) => {
  const r = rig(t);
  const unresolvedText = "先别推，可能吧";
  const forgetText = "忘记关于摄影器材周报的全部记录";
  r.setModel(async (prompt) => {
    const request = r.request(prompt);
    return {
      format: "observation.v2" as const,
      items: request.events.map((event) => itemFor(event, event.text === unresolvedText
        ? { unresolved: [{ targets: ["watch_7"], purpose: "opening", quote: unresolvedText, reason: "direction" }] }
        : { controls: [{ kind: "forget", target: "watch_7", purpose: "all", quote: forgetText }] })),
    };
  });
  const first = r.prepareTurn("m-unresolved-evidence", unresolvedText);
  r.finishTurn(first.ctx);
  r.advance(2_500);
  await r.runDue();
  const before = r.inspect((store) => store.evidence().filter((row) =>
    row.purpose === "observation.unresolved" && row.quoteSpan === unresolvedText));
  assert.equal(before.length, 1);
  assert.equal(before[0]!.state, "current");
  const rootId = String(before[0]!.rootId);
  const ignored = r.prepareTurn("m-forget-unresolved", forgetText);
  r.finishTurn(ignored.ctx);
  r.advance(2_500);
  await r.runDue();
  const after = r.inspect((store) => ({
    currentEvidence: Number((store.db.prepare(
      "SELECT count(*) AS n FROM evidence_use WHERE root_id = ? AND purpose = 'observation.unresolved' AND state = 'current'"
    ).get(rootId) as { n: number }).n),
    currentQuote: Number((store.db.prepare(
      "SELECT count(*) AS n FROM evidence_use WHERE root_id = ? AND quote_span = ? AND state = 'current'"
    ).get(rootId, unresolvedText) as { n: number }).n),
    currentProposal: Number((store.db.prepare(
      "SELECT count(*) AS n FROM derived_object WHERE id = ? AND state = 'current'"
    ).get(rootId) as { n: number }).n),
  }));
  assert.equal(after.currentEvidence, 0, "target forget revokes the linked observation.unresolved evidence");
  assert.equal(after.currentQuote, 0, "the unresolved owner quote is no longer current");
  assert.equal(after.currentProposal, 0, "the observation proposal derived from that evidence is invalidated");
});

test("stop-only contrast: stopping a push preserves both feedbacks and creates no forget run", async (t) => {
  const { r, batch } = await harness(t);
  await batch("control", "以后别主动推摄影器材周报了。", (event) => ({
    controls: [{ kind: "stop", target: "watch_7", purpose: "opening", quote: event.text }],
  }));
  const afterRead = read(r);
  assert.ok(afterRead.feedback.some((x) => x[0] === "watch_7"), "normal stop preserves learning");
  assert.ok(afterRead.feedback.some((x) => x[0] === "watch_8"));
  assert.equal(afterRead.forgetRuns.length, 0);
});
