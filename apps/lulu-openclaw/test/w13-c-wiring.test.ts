// W13 final C wiring (E1, synthetic only): host-built W08 registration plan /
// W07 full-text source provider and W03 registration consumption. No network,
// no model, no personal data; fixed clock and temporary SQLite.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import {
  ControlBook, InterestBook, LayerStore, OpeningBook, ResearchBook, type ControlCatalog,
} from "../core/index.ts";
import { OPENINGS_SCHEMA } from "../core/openings/schema.ts";
import { ensureBudget } from "../core/budget/index.ts";
import { fixedClock, newStore } from "../core/test/store-support.ts";
import { main, sessionKey, type Config, type TurnContext } from "../src/config.ts";
import type { Model } from "../src/model.ts";
import { Service, type Port } from "../src/service.ts";
import {
  hostRegistrationPlan, hostResearchProvider, hostSourceRegistry,
  syntheticFullTextRead, syntheticHostSearch,
} from "../index.ts";

const CATALOG: ControlCatalog = {
  targets: [{ id: "project-a", label: "公开项目甲" }],
  globalTargets: [], newSlots: [],
};
const TEXT = "未来两周帮我查公开项目甲的官方更新，有影响升级的变化就告诉我";
const QUOTE = "未来两周帮我查公开项目甲的官方更新";

const config = {
  publicSources: [{ topic: "alpha", query: "alpha", origin: "https://alpha.example" }],
} as unknown as Config;
const PUBLIC_TERMS = ["alpha"];

function rig(t: TestContext, options: { excerptOnly?: boolean } = {}) {
  const env = newStore(t, { clock: fixedClock() });
  const controls = new ControlBook(env.store, { now: env.now });
  const interests = new InterestBook(env.store, { now: env.now });
  env.store.transaction((tx) => ensureBudget(tx, {
    timeZone: "Asia/Shanghai", limits: { externalRead: 12, researchModel: 60 },
    maxClockAdvanceMs: 60 * 86_400_000,
  }));
  const registry = hostSourceRegistry(config);
  const read = options.excerptOnly
    ? async (url: string) => ({ url, title: "Excerpt only", excerpt: "A short summary, not the full text." })
    : syntheticFullTextRead(registry.metadata);
  const registrationPlan = hostRegistrationPlan(PUBLIC_TERMS, registry, controls);
  const book = new ResearchBook(env.store, {
    now: env.now, controls, interests, registrationPlan, registrationHolder: "lulu-host",
    sources: hostResearchProvider(
      env.store, controls, syntheticHostSearch(), read, registry, env.now,
    ),
  });
  return { ...env, controls, interests, registry, registrationPlan, book };
}

function delegate(controls: ControlBook, now: number) {
  return controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m1", contentFingerprint: "fp1",
    receivedAt: now, text: TEXT, incidentId: "inc1", catalog: CATALOG,
    delegations: [{
      target: "project-a", purpose: "research", quote: QUOTE, term: "explicit", time_quote: "未来两周",
    }],
  });
}

test("X01 host wiring: W03 registration → host public plan → W08 question/research cycle (local synthetic full text)", async (t) => {
  const r = rig(t);
  const at = r.now();
  assert.equal(delegate(r.controls, at).outcome, "applied");
  const registration = r.controls.registrationForTarget("project-a");
  assert.ok(registration, "W03 created the research registration todo");
  assert.equal(registration.state, "pending");

  const consumed = r.book.processRegistrations({ plan: r.registrationPlan, holder: "lulu-host" });
  assert.equal(consumed.length, 1);
  assert.equal(consumed[0]!.outcome, "registered", JSON.stringify(consumed[0]));
  assert.equal(r.controls.registrationForTarget("project-a")!.state, "registered");
  const questionId = r.book.delegationQuestionId("project-a");
  const question = r.book.question(questionId);
  assert.ok(question, "W08 created the stable owner_watch question");
  assert.equal(question.subjectKind, "owner_watch");
  assert.equal(question.sourcePlan.terms.includes("alpha"), true);
  assert.equal(question.sourcePlan.origins.includes("https://alpha.example"), true);
  assert.equal(JSON.stringify(question).includes(QUOTE), false, "the owner quote never enters the public question");

  // A normal W08 wake consumes nothing new and runs the authorized research
  // with the host W07 provider; no model/network is involved.
  const cycle = await r.book.cycle();
  assert.equal(cycle.wake === "idle", false, JSON.stringify(cycle.reasons));
  const rows = r.store.db.prepare(
    "SELECT record_json FROM research_document WHERE question_id = ? AND state = 'current'",
  ).all(questionId) as { record_json: string }[];
  assert.equal(rows.length, 1, "one full-body source record was stored");
  const record = JSON.parse(rows[0]!.record_json) as {
    completeness: string; integrity: string; parserVersion: string; version: string;
    normalizedText: string; excerpt: string;
  };
  assert.equal(record.completeness, "complete");
  assert.equal(record.integrity, "verified");
  assert.ok(record.parserVersion, "parser version is recorded");
  assert.ok(record.version.includes(record.parserVersion), "version is parser+fingerprint");
  assert.ok(record.normalizedText.length > record.excerpt.length, "full text (not just the excerpt) is stored");
});

test("X08 host wiring: an excerpt-only reader is incomplete and never produces a source record", async (t) => {
  const r = rig(t, { excerptOnly: true });
  const at = r.now();
  assert.equal(delegate(r.controls, at).outcome, "applied");
  assert.equal(r.book.processRegistrations({ plan: r.registrationPlan, holder: "lulu-host" })[0]!.outcome, "registered");
  const questionId = r.book.delegationQuestionId("project-a");
  const cycle = await r.book.cycle();
  assert.ok(cycle.steps.length >= 1, "the research step ran and reported an incomplete result");
  const documents = r.store.db.prepare(
    "SELECT count(*) AS n FROM research_document WHERE question_id = ? AND state = 'current'",
  ).get(questionId) as { n: number };
  assert.equal(Number(documents.n), 0, "no complete record is fabricated from an excerpt");
  const states = r.store.db.prepare(
    "SELECT outcome, COUNT(*) AS n FROM research_round WHERE question_id = ? GROUP BY outcome",
  ).all(questionId) as { outcome: string; n: number }[];
  assert.equal(states.some((row) => row.outcome === "found" || row.outcome === "unchanged"), false,
    "a summary-only read is never found/unchanged");
});

test("X16 host wiring: an owner stop withdraws the stale W10 proposal through W11; host withdraw entry delegates", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lulu-w13-c-cancel-"));
  const root = join(directory, "layer10");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
  const owner = "owner-cancel";
  const device = "device-cancel";
  const scopeRef = "lulu.scope." + sha([owner]);
  const bindingEpoch = "b." + sha([owner, device, null, null, null]);
  const file = join(root, bindingEpoch + ".db");
  const at = 1_700_000_000_000;
  // Seed an authorized opening target and an active W10 proposal.
  const seed = LayerStore.open({
    file, scopeRef, bindingEpoch, create: true, now: () => at, timeZone: "Asia/Shanghai",
  });
  try {
    const controls = new ControlBook(seed, { now: () => at });
    assert.equal(controls.grant({
      target: "A", purpose: "opening", evidence: { eventId: "seed-grant:A", quote: "授权 A" },
      expiresAt: at + 45 * 86_400_000,
    }).result, "applied");
    // The program-issued observation catalog is derived from active
    // subscriptions, so seed A's watch as the F1 baseline does.
    assert.equal(controls.observe({
      sourceNamespace: "pet", sourceMessageId: "seed-watch:A",
      contentFingerprint: createHash("sha256").update("seed-watch:A").digest("hex"),
      receivedAt: at, text: "关注 A", incidentId: "seed-watch:A",
      controls: [{ kind: "watch", target: "A", purpose: "opening", quote: "关注 A" }],
      catalog: { targets: [{ id: "A", label: "摄影器材周报" }], globalTargets: ["*"], newSlots: [] },
    }).outcome, "applied");
  } finally {
    seed.close();
  }

  const after: { now: number } = { now: at };
  const jobs = new Map<string, { job: Parameters<PluginServiceSchedulerV1["schedule"]>[0]; dueAt: number }>();
  const withdrawals: unknown[] = [];
  let handler: Model = async (prompt) => {
    const request = JSON.parse(prompt.split("\n").at(-1)!) as { events: { event: string }[] };
    return {
      format: "observation.v2",
      items: request.events.map((event) => ({
        event: event.event, controls: [], interests: [], feedback: [], amends: [], unresolved: [], requests: [],
      })),
    };
  };
  const port: Port = {
    directory, signal: new AbortController().signal, now: () => after.now,
    log: () => {},
    schedule: (job) => {
      const delay = "delayMs" in job ? job.delayMs : Math.max(0, job.atMs - after.now);
      jobs.set(job.id, { job, dueAt: after.now + delay });
    },
    capture: async () => ({ ...main, storePath: "fixture", sessionId: "session", lifecycleRevision: null }),
    session: async () => ({ sessionId: "session", updatedAt: after.now }),
    post: async () => ({ status: "posted", delivered: false }),
    model: async (prompt, signal) => { return handler(prompt, signal); },
  };
  const base: Config = {
    enabled: true, ownerId: owner, deviceId: device, sessionKey, proactive: true,
    policy: { social: true, quietStart: 0, quietEnd: 0, idleMs: 0, cooldownMs: 0 },
    layer10: { observation: true, learning: false, opening: true, store: { root, provision: true } },
  };
  const openings = {
    cycle: async () => ({ outcome: "silent", reason: null, now: after.now, decisionId: null }),
    abort: () => {}, sessionReset: () => ({ proposalsWithdrawn: 0 }),
    proposals: () => [{
      proposalId: "prop-A", target: "A", purpose: "opening", state: "proposed", contentEventId: "ce:A",
    }],
    attempts: () => [],
  };
  const publisher = {
    publish: async () => ({ outcome: "blocked", reason: "test" }),
    reconcile: async () => undefined,
    resolveReference: () => ({ tier: "none", attributable: false, attemptId: null }),
    withdraw: (input: { contentEventId?: string }) => {
      withdrawals.push({ ...input, at: after.now });
      return { outcome: "applied", reason: null, cancelled: 0, invitationsWithdrawn: 1, referencesRevoked: 0 };
    },
    abort: () => {},
  };
  const service = new Service(base, port, {
    layer10: { root, create: true, observationFormat: "v2" },
    publication: {
      intervalMinutes: 30,
      create: () => ({ openings: openings as never, publisher: publisher as never }),
    },
  });
  t.after(() => { service.close(); rmSync(directory, { recursive: true, force: true }); });

  async function runDue() {
    for (let guard = 0; guard < 40; guard++) {
      let next: [string, { job: Parameters<PluginServiceSchedulerV1["schedule"]>[0]; dueAt: number }] | undefined;
      for (const entry of jobs) {
        if (entry[1].dueAt <= after.now && (!next || entry[1].dueAt < next[1].dueAt)) next = entry;
      }
      if (!next) return;
      jobs.delete(next[0]);
      await next[1].job.run();
    }
    throw Error("runDue did not settle");
  }
  function turn(id: string, text: string, runId: string) {
    const ctx: TurnContext & { runId: string } = {
      ...main, requesterDeviceId: device, trigger: "user", runId, sessionId: "session",
    };
    service.prepare({ currentUserMessage: text, currentUserMessageId: id }, ctx);
    service.finish({ success: true, messages: [{ role: "user" }, { role: "assistant", stopReason: "stop" }] },
      { ...ctx, completedTurn: { sessionId: "session", entryId: "entry-" + runId } });
  }
  // Owner says "stop opening A": W03 revokes the scoped authority, then the
  // host onApplied hook asks W11 to withdraw the stale proposal.
  handler = async (prompt) => {
    const request = JSON.parse(prompt.split("\n").at(-1)!) as { events: { event: string }[] };
    return {
      format: "observation.v2",
      items: request.events.map((event) => ({
        event: event.event, controls: [{ kind: "stop", target: "A", purpose: "opening", quote: "先别推" }],
        interests: [], feedback: [], amends: [], unresolved: [], requests: [],
      })),
    };
  };
  turn("m1", "先别推", "run-1");
  after.now += 5_000;
  await runDue();
  assert.equal(withdrawals.length, 1, "the stop triggered exactly one W11 withdrawal");
  assert.equal((withdrawals[0] as { contentEventId?: string }).contentEventId, "ce:A");
  assert.equal((withdrawals[0] as { reason?: string }).reason, "withdrawn");

  // The explicit host entry also reaches W11 (handed-off attempts are not
  // re-sent; this test only asserts the call shape).
  const direct = service.withdrawInvitation({ attemptId: "att-1", reason: "skip_once" });
  assert.equal(direct.outcome, "applied");
  assert.equal(withdrawals.length, 2);
  assert.equal((withdrawals[1] as { attemptId?: string }).attemptId, "att-1");
  assert.equal((withdrawals[1] as { reason?: string }).reason, "skip_once");
});

test("X16 host wiring: natural forget withdraws a linked W11 attempt before cleanup removes its W10 proposal mapping", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lulu-w13-c-forget-withdraw-"));
  const root = join(directory, "layer10");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
  const owner = "owner-forget-withdraw";
  const device = "device-forget-withdraw";
  const scopeRef = "lulu.scope." + sha([owner]);
  const bindingEpoch = "b." + sha([owner, device, null, null, null]);
  const file = join(root, bindingEpoch + ".db");
  const at = 1_700_000_000_000;
  const DAY = 86_400_000;
  const seed = LayerStore.open({ file, scopeRef, bindingEpoch, create: true, now: () => at, timeZone: "Asia/Shanghai" });
  try {
    const controls = new ControlBook(seed, { now: () => at });
    assert.equal(controls.grant({
      target: "B", purpose: "opening", evidence: { eventId: "seed-grant:B", quote: "授权 B" },
      expiresAt: at + 45 * DAY,
    }).result, "applied");
    assert.equal(controls.observe({
      sourceNamespace: "pet", sourceMessageId: "seed-watch:B",
      contentFingerprint: createHash("sha256").update("seed-watch:B").digest("hex"),
      receivedAt: at, text: "关注 B", incidentId: "seed-watch:B",
      controls: [{ kind: "watch", target: "B", purpose: "opening", quote: "关注 B" }],
      catalog: { targets: [{ id: "B", label: "公开项目 B" }], globalTargets: ["*"], newSlots: [] },
    }).outcome, "applied");
    seed.transaction((tx) => {
      tx.db.exec(OPENINGS_SCHEMA);
      tx.db.prepare(`INSERT INTO opening_candidate
        (candidate_id, version, content_event_id, content_key, origin, purpose, target, class_id,
         valid_until, source_versions, support_groups, required_grants, required_reads, value,
         binding_epoch, session_epoch, registered_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        "cand-B", "v1", "ce:B", "ck:B", "owner_update", "opening", "B", "owner_update",
        at + 5 * DAY, "[]", "[]", "[]", "[]", "1", bindingEpoch, "s1", at, at,
      );
      const snapshot = JSON.stringify({
        candidate: { candidateId: "cand-B", purpose: "opening", target: "B", bindingEpoch, sessionEpoch: "s1" },
      });
      tx.db.prepare(`INSERT INTO opening_proposal
        (proposal_id, decision_id, candidate_id, content_event_id, version, content_key, origin,
         class_id, text, created_at, expires_at, state, revision, snapshot_json, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        "prop-B", "dec-B", "cand-B", "ce:B", "v1", "ck:B", "owner_update",
        "owner_update", "内容 B", at, at + 5 * 60_000, "proposed", 1, snapshot, at,
      );
      tx.db.prepare(`INSERT INTO opening_attempt_link
        (attempt_id, proposal_id, candidate_id, content_event_id, version, content_key, class_id,
         origin, social, attempted_at, day_id, state, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        "att-B", "prop-B", "cand-B", "ce:B", "v1", "ck:B", "owner_update",
        "owner_update", 0, at, "2023-11-14", "claimed", at, at,
      );
    });
  } finally {
    seed.close();
  }

  const after: { now: number } = { now: at };
  const jobs = new Map<string, { job: Parameters<PluginServiceSchedulerV1["schedule"]>[0]; dueAt: number }>();
  const withdrawals: unknown[] = [];
  let handler: Model = async () => ({ format: "observation.v2", items: [] });
  const port: Port = {
    directory, signal: new AbortController().signal, now: () => after.now,
    log: () => {},
    schedule: (job) => {
      const delay = "delayMs" in job ? job.delayMs : Math.max(0, job.atMs - after.now);
      jobs.set(job.id, { job, dueAt: after.now + delay });
    },
    capture: async () => ({ ...main, storePath: "fixture", sessionId: "session", lifecycleRevision: null }),
    session: async () => ({ sessionId: "session", updatedAt: after.now }),
    post: async () => ({ status: "posted", delivered: false }),
    model: async (prompt, signal) => { return handler(prompt, signal); },
  };
  const base: Config = {
    enabled: true, ownerId: owner, deviceId: device, sessionKey, proactive: true,
    policy: { social: true, quietStart: 0, quietEnd: 0, idleMs: 0, cooldownMs: 0 },
    layer10: { observation: true, learning: false, opening: true, store: { root, provision: true } },
  };
  let openingBook: OpeningBook | undefined;
  const publisher = {
    publish: async () => ({ outcome: "blocked", reason: "test" }),
    reconcile: async () => undefined,
    resolveReference: () => ({ tier: "none", attributable: false, attemptId: null }),
    withdraw: (input: { contentEventId?: string }) => {
      withdrawals.push({ ...input, at: after.now });
      return { outcome: "applied", reason: null, cancelled: 1, invitationsWithdrawn: 0, referencesRevoked: 0 };
    },
    abort: () => {},
  };
  const service = new Service(base, port, {
    layer10: { root, create: true, observationFormat: "v2" },
    publication: {
      intervalMinutes: 30,
      create: (env) => {
        openingBook = new OpeningBook({
          store: env.store, now: env.now, controls: env.controls,
          rules: { timeZone: "Asia/Shanghai" },
        });
        return { openings: openingBook as never, publisher: publisher as never };
      },
    },
  });
  t.after(() => { service.close(); rmSync(directory, { recursive: true, force: true }); });

  async function runDue() {
    for (let guard = 0; guard < 40; guard++) {
      let next: [string, { job: Parameters<PluginServiceSchedulerV1["schedule"]>[0]; dueAt: number }] | undefined;
      for (const entry of jobs) {
        if (entry[1].dueAt <= after.now && (!next || entry[1].dueAt < next[1].dueAt)) next = entry;
      }
      if (!next) return;
      jobs.delete(next[0]);
      await next[1].job.run();
    }
    throw Error("runDue did not settle");
  }
  handler = async (prompt) => {
    const request = JSON.parse(prompt.split("\n").at(-1)!) as { events: { event: string }[] };
    return {
      format: "observation.v2",
      items: request.events.map((event) => ({
        event: event.event, controls: [{ kind: "forget", target: "B", purpose: "all", quote: "忘记 B" }],
        interests: [], feedback: [], amends: [], unresolved: [], requests: [],
      })),
    };
  };
  const ctx: TurnContext & { runId: string } = {
    ...main, requesterDeviceId: device, trigger: "user", runId: "run-forget", sessionId: "session",
  };
  service.prepare({ currentUserMessage: "忘记 B", currentUserMessageId: "m-forget" }, ctx);
  service.finish({ success: true, messages: [{ role: "user" }, { role: "assistant", stopReason: "stop" }] },
    { ...ctx, completedTurn: { sessionId: "session", entryId: "entry-run-forget" } });
  after.now += 5_000;
  await runDue();

  assert.equal(withdrawals.length, 1, "forget triggers one W11 withdrawal before cleanup deletes the proposal mapping");
  assert.equal((withdrawals[0] as { contentEventId?: string }).contentEventId, "ce:B");
  assert.equal((withdrawals[0] as { reason?: string }).reason, "withdrawn");
  assert.ok(openingBook, "the real OpeningBook was constructed");
  assert.equal(openingBook!.proposals().length, 0, "W12 cleanup still physically removes the withdrawn proposal");
  assert.equal(openingBook!.attempts().length, 1, "the attempt link survives for cancellation/reconciliation");
});
