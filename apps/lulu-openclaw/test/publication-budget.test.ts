// W11 fix regressions for S7 findings F1 (post-spend double quota demand) and
// F5 (stale timing snapshot before the final gates). All fixtures are E1
// synthetic: fixed clock, temporary W01 SQLite, scripted model/source and the
// in-memory SyntheticHost. No real model, network, channel or personal data.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, OpeningBook,
  type OpeningCandidateRecord, type OpeningCompareResult, type OpeningRules, type OpeningTimingInput,
} from "../core/index.ts";
import { configureBudget, ensureBudget, reserve, start, usage } from "../core/budget/index.ts";
import { fixedClock, newStore } from "../core/test/store-support.ts";
import {
  LocalSourceAdapter, SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant, normalizeSourceArticle,
  type LocalPageFixture, type SourceRecord, type SourceRecheckResult,
} from "../src/sources/index.ts";
import { prePublicationRecheck } from "../src/research.ts";
import {
  PublicationBook, SyntheticHost, type PublicationRecheckRequest,
} from "../src/publication/index.ts";
import type { Model } from "../src/model.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FI = Date.parse("2027-01-04T02:00:00Z"); // 2027-01-04 10:00 Asia/Shanghai
const NIGHT = Date.parse("2027-01-04T13:59:00Z"); // 2027-01-04 21:59 Asia/Shanghai
const ORIGIN = "https://alpha.example.org";
const URL_B = ORIGIN + "/articles/b";
const SOURCE_ID = "source-b";
const QUOTE = "the sensor was recalibrated on Monday";
const ROUTE = "route-weixin-1";
const IDLE_MS = 10 * 60_000;
const ZONE = { timeZone: "Asia/Shanghai" } as const;

const B_V1_PARAS = [
  "Alpha report says the Titan observatory confirmed a new signal in the lab.",
  "The middle section explains the calibration run and the public data release.",
  "The final paragraph notes the tail result: the sensor was recalibrated on Monday. Additional tail detail: the public log lists three sites.",
] as const;

function html(paragraphs: readonly string[]): string {
  return '<!doctype html><html><head><title>Titan fixture</title></head><body><article>'
    + paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("")
    + "</article></body></html>";
}

function page(paragraphs: readonly string[] = B_V1_PARAS, overrides: Partial<LocalPageFixture> = {}): LocalPageFixture {
  return {
    canonicalUrl: URL_B, sourceId: SOURCE_ID, publisher: "Alpha News", role: "publisher",
    roleScope: [], lineage: "original", originFamily: "fam-alpha", originalUrl: null, sourceType: "page",
    publishedAt: FI - HOUR, applicableAt: FI - HOUR, parserVersion: "parser-v1",
    html: html(paragraphs), claims: [{ id: "claim-b", text: "The sensor was recalibrated on Monday.", quote: QUOTE }],
    ...overrides,
  };
}

function recordFrom(source: LocalPageFixture, fetchedAt: number): SourceRecord {
  return normalizeSourceArticle({
    canonicalUrl: source.canonicalUrl!, sourceId: source.sourceId, publisher: source.publisher, role: source.role,
    roleScope: source.roleScope, originFamily: source.originFamily, lineage: source.lineage,
    originalUrl: source.originalUrl, sourceType: source.sourceType, publishedAt: source.publishedAt,
    applicableAt: source.applicableAt, parserVersion: source.parserVersion, html: source.html,
    claims: source.claims, laterResults: source.laterResults,
  }, { fetchedAt, parserVersion: source.parserVersion ?? "parser-v1", sourceType: source.sourceType ?? "page" });
}

function idleTiming(at: number): OpeningTimingInput {
  return { attention: "idle", lastOwnerActivityAt: at - HOUR };
}

type TimingScenario = "attention_busy" | "quiet_hours" | "owner_active";

interface RigOptions {
  readonly at?: number;
  readonly rules?: Partial<OpeningRules>;
  /** Omit the host timing port to prove a caller snapshot alone fails closed. */
  readonly timingPort?: boolean;
  readonly onCurrent?: (call: number) => void;
}

function budgetRig(t: TestContext, options: RigOptions = {}) {
  const at = options.at ?? FI;
  const env = newStore(t, { clock: fixedClock(at) });
  env.store.transaction((tx) => ensureBudget(tx, ZONE));
  const controls = new ControlBook(env.store, { now: env.now });
  const rules: Partial<OpeningRules> = {
    timeZone: "Asia/Shanghai", quietStart: 0, quietEnd: 0, idleMs: 0, intervalMs: 0,
    proposalTtlMs: 5 * 60_000, ...(options.rules ?? {}),
  };
  const book = new OpeningBook({ store: env.store, now: env.now, controls, rules, experienceMode: "disabled" });

  const sourceV1 = page();
  const known = recordFrom(sourceV1, at - 1000);
  const adapter = new LocalSourceAdapter({ pages: [sourceV1] });
  const knownById = new Map<string, SourceRecord>([[SOURCE_ID, known]]);
  let recheckSeq = 0;
  const makeRecheck = (
    useStore: typeof env.store, useControls: ControlBook,
  ): ((request: PublicationRecheckRequest, signal: AbortSignal) => Promise<SourceRecheckResult>) =>
    async (request, signal) => {
      recheckSeq += 1;
      const jobId = "pub-budget-reread-" + recheckSeq;
      const policy = new SourcePolicy({
        subject: "Q", grantRevision: "g1", allowedTerms: ["Titan"], allowedSourceTypes: ["page"],
        allowedOrigins: [ORIGIN], allowedSourceIds: [SOURCE_ID], allowedTargets: [URL_B],
        grantTarget: request.target, evaluateGrant: controlBookGrant(useControls), now: env.now,
      });
      const runtime = new SourceRuntime({
        adapter, policy, meter: budgetSourceMeter(useStore, { jobId }), now: env.now, jobId,
      });
      return prePublicationRecheck(runtime)(request.known, signal, {
        roundId: request.roundId, requiredQuotes: request.requiredQuotes,
      });
    };
  const recheck = makeRecheck(env.store, controls);

  const hooks: { onVerify?: () => void; onCurrent?: (call: number) => void } = {
    onCurrent: options.onCurrent,
  };
  const host = new SyntheticHost({
    now: env.now, probe: "unknown", messageIds: false,
    onCurrent: (call) => hooks.onCurrent?.(call),
  });

  const modelCalls: string[] = [];
  const model: Model = async (prompt, signal) => {
    signal.throwIfAborted();
    modelCalls.push(prompt.split("\n")[0] ?? "");
    if (!prompt.startsWith("LULU_PUBLISH_VERIFY")) throw Error("unexpected model prompt");
    hooks.onVerify?.();
    return { grounded: true };
  };

  let timingValue: OpeningTimingInput = idleTiming(at);
  let timingCount = 0;
  let timingFailure: { readonly from: number; readonly mode: "throw" | "null" } | null = null;
  const timingPort = async (): Promise<OpeningTimingInput> => {
    timingCount += 1;
    if (timingFailure && timingCount >= timingFailure.from) {
      if (timingFailure.mode === "throw") throw new Error("timing_unavailable");
      return null as unknown as OpeningTimingInput;
    }
    return timingValue;
  };

  const publisher = new PublicationBook({
    store: env.store, now: env.now, openings: book, controls, host, model,
    recheck, resolveSource: (read) => knownById.get(read.sourceId),
    requiredQuotes: () => ({ [SOURCE_ID]: [QUOTE] }),
    ...(options.timingPort === false ? {} : { timing: timingPort }),
    externalDelivery: "closed",
    budget: { timeZone: "Asia/Shanghai" },
    owner: { senderId: "owner-dm", channel: "openclaw-weixin", accountId: "bot" },
  });

  const budget = () => env.store.transaction((tx) => usage(tx, {}, ZONE));
  const grant = (target: string, purpose: "opening" | "research") => {
    const result = controls.grant({
      target, purpose, evidence: { eventId: "grant:" + target + ":" + purpose, quote: "授权 " + target },
      expiresAt: env.clock.at + 30 * DAY,
    });
    assert.equal(result.result, "applied", JSON.stringify(result));
  };

  const register = (input: {
    readonly id: string;
    readonly target?: string;
    readonly reads?: readonly { readonly sourceId: string; readonly version: string }[];
  }): OpeningCandidateRecord => {
    const now = env.clock.at;
    const target = input.target ?? "T:" + input.id;
    grant(target, "opening");
    grant(target, "research");
    const evidence = env.store.transaction((tx) => {
      const result = tx.recordContribution({
        rootType: "synthetic_source", rootId: "ev:" + input.id, rootVersion: "v1", purpose: "opening",
        subjectId: "owner", factId: "fact:" + input.id, occurredAt: now, expiresAt: now + 30 * DAY,
      });
      assert.equal(result.outcome, "applied", JSON.stringify(result));
      return result.evidence!;
    });
    const registered = book.registerCandidate({
      contentEventId: "ce:" + input.id,
      version: "v1",
      origin: "owner_update",
      target,
      contentKey: "ck:" + input.id,
      classId: "owner_update",
      factual: true,
      validUntil: now + 5 * DAY,
      sourceVersions: { [SOURCE_ID]: known.version },
      supportGroups: [[{ kind: "evidence", id: evidence.id, revision: evidence.revision }]],
      requiredGrants: [{ target, purpose: "opening" }],
      requiredReads: input.reads ?? [{ sourceId: SOURCE_ID, version: known.version }],
      title: "标题 " + input.id,
      body: "内容 " + input.id,
    });
    assert.equal(registered.outcome, "applied", JSON.stringify(registered));
    return registered.candidate!;
  };

  const propose = async (text: string, when = env.clock.at): Promise<OpeningCompareResult> => book.compare({
    now: when, timing: idleTiming(when), route: { routeRef: ROUTE },
    model: (view) => {
      const chosen = view.candidates[0]?.candidateId;
      return chosen ? { action: "say", candidateId: chosen, text } : { action: "skip" };
    },
  });

  const applyTimingScenario = (scenario: TimingScenario): void => {
    if (scenario === "attention_busy") {
      timingValue = { attention: "busy", lastOwnerActivityAt: env.clock.at - HOUR };
      return;
    }
    if (scenario === "quiet_hours") {
      // Only used with NIGHT (21:59 Asia/Shanghai) and quiet 22:00-08:00.
      env.clock.at = NIGHT + 60_000;
      timingValue = idleTiming(env.clock.at);
      return;
    }
    timingValue = { attention: "idle", lastOwnerActivityAt: env.clock.at - 1_000 };
  };

  return {
    env, controls, book, rules, adapter, host, known, sourceV1, publisher, budget,
    hooks, modelCalls, register, propose, applyTimingScenario,
    setTiming: (next: OpeningTimingInput) => { timingValue = next; },
    timingCalls: () => timingCount,
    failTiming: (from: number, mode: "throw" | "null") => { timingFailure = { from, mode }; },
  };
}

type BudgetRig = ReturnType<typeof budgetRig>;

const READ_TEXT = "器材周报的末段说，传感器在周一重新校准过。";

function configure(rig: Pick<BudgetRig, "env">, limits: Record<string, number>): void {
  rig.env.store.transaction((tx) => configureBudget(tx, { limits }));
}

// ---------------------------------------------------------------------------
// F1: post-spend recheck must not demand quota this publication already spent
// ---------------------------------------------------------------------------

test("F1: exact-fit external_read=1 publishes once instead of double-demanding the consumed read", async (t) => {
  const rig = budgetRig(t);
  rig.register({ id: "read-fit" });
  const proposal = (await rig.propose(READ_TEXT)).proposal!;
  configure(rig, { externalRead: 1 });
  const before = rig.budget();
  assert.equal(before.byMeter.external_read.remaining, 1);
  assert.equal(before.byMeter.opening_model.used, 1, "only the W10 comparison is spent so far");

  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "published", JSON.stringify(result));
  assert.equal(result.reason, null);
  assert.equal(result.reads, 1);
  assert.equal(result.verifyModelCalls, 1);
  assert.equal(result.hostCalls, 1);
  assert.equal(rig.env.store.attempts().length, 1);
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.budget().byMeter.external_read.used, 1);
  assert.equal(rig.budget().byMeter.external_read.remaining, 0);
  assert.equal(rig.budget().byMeter.opening_model.used, 2, "comparison + independent review");
  assert.equal(rig.budget().byMeter.opening_attempt.used, 1);
  assert.equal(rig.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "consumed");
});

test("F1: exact-fit opening_model=2 (compare + review) publishes once instead of double-demanding the review", async (t) => {
  const rig = budgetRig(t);
  rig.register({ id: "model-fit" });
  const proposal = (await rig.propose(READ_TEXT)).proposal!;
  configure(rig, { openingModel: 2 });
  const before = rig.budget();
  assert.equal(before.byMeter.opening_model.used, 1);
  assert.equal(before.byMeter.opening_model.remaining, 1);

  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "published", JSON.stringify(result));
  assert.equal(result.reason, null);
  assert.equal(result.reads, 1);
  assert.equal(result.verifyModelCalls, 1);
  assert.equal(result.hostCalls, 1);
  assert.equal(rig.env.store.attempts().length, 1);
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.budget().byMeter.opening_model.used, 2);
  assert.equal(rig.budget().byMeter.opening_model.remaining, 0);
  assert.equal(rig.budget().byMeter.external_read.used, 1);
  assert.equal(rig.budget().byMeter.opening_attempt.used, 1);
});

test("F1: combined exact-fit (externalRead=1, openingModel=2, openingAttempt=1) with duplicate reads publishes once", async (t) => {
  const rig = budgetRig(t);
  rig.register({
    id: "all-fit",
    reads: [
      { sourceId: SOURCE_ID, version: rig.known.version },
      { sourceId: SOURCE_ID, version: rig.known.version },
    ],
  });
  const proposal = (await rig.propose(READ_TEXT)).proposal!;
  assert.equal(proposal.snapshot.verification.requiredReads.length, 2);
  assert.equal(proposal.snapshot.verification.externalReadUnits, 1, "the plan counts unique reads");
  configure(rig, { externalRead: 1, openingModel: 2, openingAttempt: 1 });
  const before = rig.budget();
  assert.equal(before.byMeter.external_read.remaining, 1);
  assert.equal(before.byMeter.opening_model.remaining, 1);
  assert.equal(before.byMeter.opening_attempt.remaining, 1);

  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "published", JSON.stringify(result));
  assert.equal(result.reads, 1, "the duplicate (sourceId, version) reference is re-read once, matching the plan");
  assert.equal(result.verifyModelCalls, 1);
  assert.equal(result.hostCalls, 1);
  assert.equal(rig.env.store.attempts().length, 1);
  assert.equal(rig.budget().byMeter.external_read.used, 1);
  assert.equal(rig.budget().byMeter.opening_model.used, 2);
  assert.equal(rig.budget().byMeter.opening_attempt.used, 1);
});

test("F1: insufficient quota still denies before any read, review or host call", async (t) => {
  // No external_read available.
  {
    const rig = budgetRig(t);
    rig.register({ id: "no-read" });
    const proposal = (await rig.propose(READ_TEXT)).proposal!;
    configure(rig, { externalRead: 0 });
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "discarded");
    assert.equal(result.reason, "limit_external_read");
    assert.equal(result.reads, 0);
    assert.equal(result.verifyModelCalls, 0);
    assert.equal(result.hostCalls, 0);
    assert.equal(rig.env.store.attempts().length, 0);
    assert.equal(rig.host.state.calls.length, 0);
    assert.equal(rig.host.state.transcripts.length, 0);
    assert.equal(rig.budget().byMeter.external_read.used, 0);
    assert.equal(rig.budget().byMeter.opening_model.used, 1, "only the W10 comparison was spent");
    assert.equal(rig.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "withdrawn");
  }
  // The only opening_model unit was spent by the comparison.
  {
    const rig = budgetRig(t);
    rig.register({ id: "no-model" });
    const proposal = (await rig.propose(READ_TEXT)).proposal!;
    configure(rig, { openingModel: 1 });
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "discarded");
    assert.equal(result.reason, "limit_opening_model");
    assert.equal(result.reads, 0, "refused before the required re-read");
    assert.equal(result.verifyModelCalls, 0);
    assert.equal(result.hostCalls, 0);
    assert.equal(rig.env.store.attempts().length, 0);
    assert.equal(rig.host.state.calls.length, 0);
    assert.equal(rig.budget().byMeter.external_read.used, 0);
    assert.equal(rig.budget().byMeter.opening_model.used, 1);
    assert.equal(rig.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "withdrawn");
  }
  // opening_attempt disabled: W10's timing gate refuses before the budget
  // check, so nothing is read, reviewed or called.
  {
    const rig = budgetRig(t);
    rig.register({ id: "no-attempt" });
    const proposal = (await rig.propose(READ_TEXT)).proposal!;
    configure(rig, { openingAttempt: 0 });
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "discarded");
    assert.equal(result.reason, "openings_disabled");
    assert.equal(result.reads, 0);
    assert.equal(result.verifyModelCalls, 0);
    assert.equal(result.hostCalls, 0);
    assert.equal(rig.env.store.attempts().length, 0);
    assert.equal(rig.budget().byMeter.opening_attempt.used, 0);
    assert.equal(rig.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "withdrawn");
  }
});

test("F1: W10 checkVerification stays strict without the explicit consumed option and only offsets its own plan units", async (t) => {
  const rig = budgetRig(t);
  rig.register({ id: "direct" });
  const proposal = (await rig.propose(READ_TEXT)).proposal!;
  configure(rig, { externalRead: 1, openingModel: 2 });
  const at = rig.env.clock.at;
  const timing = idleTiming(at);
  assert.equal(rig.book.checkVerification(proposal.proposalId, at, timing).allowed, true);

  // Simulate the publication's spent external_read and opening_model units.
  rig.env.store.transaction((tx) => {
    const readKey = { jobId: "spent-read", stepId: "read", meter: "external_read" as const };
    assert.equal(reserve(tx, { ...readKey, kind: "source:read" }, ZONE).outcome, "applied");
    assert.equal(start(tx, readKey, ZONE).outcome, "applied");
    const modelKey = { jobId: "spent-model", stepId: "verify", meter: "opening_model" as const };
    assert.equal(reserve(tx, { ...modelKey, kind: "publication_verify", count: 1 }, ZONE).outcome, "applied");
    assert.equal(start(tx, modelKey, ZONE).outcome, "applied");
  });
  assert.equal(rig.budget().byMeter.external_read.remaining, 0);
  assert.equal(rig.budget().byMeter.opening_model.remaining, 0);

  // Callers that have not declared consumption still see the strict check.
  const strict = rig.book.checkVerification(proposal.proposalId, at, timing);
  assert.equal(strict.allowed, false);
  assert.equal(strict.reason, "limit_opening_model");

  // The explicit consumed snapshot offsets only the plan's own units.
  const declared = rig.book.checkVerification(proposal.proposalId, at, timing, {
    consumed: { openingModelUnits: 1, externalReadUnits: 1 },
  });
  assert.equal(declared.allowed, true);
  assert.equal(declared.required?.openingModelUnits, 1, "the returned plan is not rewritten");
  assert.equal(declared.required?.externalReadUnits, 1);

  // Invalid or non-positive declarations count as zero, never as a bypass.
  for (const bad of [
    { openingModelUnits: -1, externalReadUnits: 1 },
    { openingModelUnits: 1.5, externalReadUnits: 1 },
    { openingModelUnits: Number.NaN, externalReadUnits: 1 },
  ]) {
    const denied = rig.book.checkVerification(proposal.proposalId, at, timing, { consumed: bad });
    assert.equal(denied.allowed, false);
    assert.equal(denied.reason, "limit_opening_model");
  }

  // Consumption can never hide the still-unspent opening_attempt demand.
  rig.env.store.transaction((tx) => configureBudget(tx, { limits: { openingAttempt: 0 } }));
  // (No timing snapshot here so the W04 remaining-unit check is reached
  // instead of W10's 0-daily-limit timing gate.)
  const noAttempt = rig.book.checkVerification(proposal.proposalId, at, undefined, {
    consumed: { openingModelUnits: 999, externalReadUnits: 999 },
  });
  assert.equal(noAttempt.allowed, false);
  assert.equal(noAttempt.reason, "limit_opening_attempt");
});

// ---------------------------------------------------------------------------
// F5: fresh timing after the review and immediately before the host call
// ---------------------------------------------------------------------------

const TIMING_RULES: Partial<OpeningRules> = { quietStart: 22, quietEnd: 8, idleMs: IDLE_MS, intervalMs: 0 };

for (const scenario of ["attention_busy", "quiet_hours", "owner_active"] as const) {
  test(`F5: ${scenario} after the independent review blocks before claim and host call`, async (t) => {
    const rig = budgetRig(t, { at: NIGHT, rules: TIMING_RULES });
    rig.register({ id: "timing" });
    const proposal = (await rig.propose(READ_TEXT)).proposal!;
    rig.hooks.onVerify = () => rig.applyTimingScenario(scenario);

    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "blocked", JSON.stringify(result));
    assert.equal(result.reason, scenario);
    assert.equal(result.reads, 1, "the required re-read ran before the post-review check");
    assert.equal(result.verifyModelCalls, 1);
    assert.equal(result.hostCalls, 0);
    assert.equal(rig.env.store.attempts().length, 0, "no placeholder");
    assert.equal(rig.host.state.calls.length, 0, "no host publication call");
    assert.equal(rig.host.state.transcripts.length, 0);
    assert.equal(rig.budget().byMeter.opening_attempt.used, 0);
    assert.equal(rig.budget().byMeter.opening_model.used, 2);
    assert.equal(rig.budget().byMeter.external_read.used, 1);
    assert.equal(rig.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "proposed",
      "a timing refusal keeps the disposable draft");
    assert.ok(rig.timingCalls() >= 2, "timing was re-read after the review");
  });

  test(`F5: ${scenario} between claim and final pre-call check cancels before the host call`, async (t) => {
    const rig = budgetRig(t, { at: NIGHT, rules: TIMING_RULES });
    rig.register({ id: "timing-final" });
    const proposal = (await rig.propose(READ_TEXT)).proposal!;
    rig.hooks.onCurrent = (call) => { if (call === 2) rig.applyTimingScenario(scenario); };

    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "cancelled_before_call", JSON.stringify(result));
    assert.equal(result.reason, scenario);
    assert.equal(result.hostCalls, 0);
    assert.equal(rig.host.state.calls.length, 0, "no host publication call");
    assert.equal(rig.host.state.transcripts.length, 0);
    assert.equal(rig.env.store.attempts().length, 1, "the placeholder stays conservatively counted");
    assert.equal(result.attempt?.state, "cancelled_before_call");
    assert.equal(rig.budget().byMeter.opening_attempt.used, 1);
    assert.equal(rig.budget().byMeter.opening_model.used, 2);
    assert.equal(rig.budget().byMeter.external_read.used, 1);
    assert.equal(rig.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "consumed");
    assert.ok(rig.timingCalls() >= 3, "timing was re-read again after the claim");
  });
}

test("F5: unchanged timing is read before review, after review and before the call, then publishes once", async (t) => {
  const rig = budgetRig(t, { at: NIGHT, rules: TIMING_RULES });
  rig.register({ id: "timing-ok" });
  const proposal = (await rig.propose(READ_TEXT)).proposal!;

  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "published", JSON.stringify(result));
  assert.equal(result.reads, 1);
  assert.equal(result.verifyModelCalls, 1);
  assert.equal(result.hostCalls, 1);
  assert.equal(rig.env.store.attempts().length, 1);
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.host.state.transcripts.length, 1);
  assert.equal(rig.budget().byMeter.opening_attempt.used, 1);
  assert.equal(rig.budget().byMeter.opening_model.used, 2);
  assert.equal(rig.budget().byMeter.external_read.used, 1);
  assert.ok(rig.timingCalls() >= 3, "initial pre-check, post-review gate and final pre-call gate");
  assert.equal(rig.modelCalls.filter((line) => line === "LULU_PUBLISH_VERIFY").length, 1);
});

test("F5: unavailable fresh timing fails closed after review and before the host call", async (t) => {
  // The host timing port succeeds initially and then fails after the review.
  for (const mode of ["throw", "null"] as const) {
    const rig = budgetRig(t, { at: NIGHT, rules: TIMING_RULES });
    rig.register({ id: "timing-fail-" + mode });
    const proposal = (await rig.propose(READ_TEXT)).proposal!;
    rig.failTiming(2, mode);

    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "blocked");
    assert.equal(result.reason, "attention_unknown");
    assert.equal(result.reads, 1);
    assert.equal(result.verifyModelCalls, 1);
    assert.equal(result.hostCalls, 0);
    assert.equal(rig.env.store.attempts().length, 0);
    assert.equal(rig.host.state.calls.length, 0);
    assert.equal(rig.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "proposed");
  }

  // A caller snapshot alone is not fresh timing: without the timing port the
  // post-review gate fails closed even though the initial snapshot was idle.
  {
    const rig = budgetRig(t, { at: NIGHT, rules: TIMING_RULES, timingPort: false });
    rig.register({ id: "timing-no-port" });
    const proposal = (await rig.propose(READ_TEXT)).proposal!;
    const result = await rig.publisher.publish(proposal.proposalId, { timing: idleTiming(NIGHT) });
    assert.equal(result.outcome, "blocked");
    assert.equal(result.reason, "attention_unknown");
    assert.equal(result.reads, 1);
    assert.equal(result.verifyModelCalls, 1);
    assert.equal(result.hostCalls, 0);
    assert.equal(rig.env.store.attempts().length, 0);
    assert.equal(rig.host.state.calls.length, 0);
  }

  // The third timing read is the final pre-call gate: it fails after the
  // claim, so the attempt is cancelled before any host call and stays charged.
  {
    const rig = budgetRig(t, { at: NIGHT, rules: TIMING_RULES });
    rig.register({ id: "timing-fail-final" });
    const proposal = (await rig.propose(READ_TEXT)).proposal!;
    rig.failTiming(3, "throw");
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "cancelled_before_call");
    assert.equal(result.reason, "attention_unknown");
    assert.equal(result.hostCalls, 0);
    assert.equal(rig.host.state.calls.length, 0);
    assert.equal(rig.env.store.attempts().length, 1);
    assert.equal(result.attempt?.state, "cancelled_before_call");
    assert.equal(rig.budget().byMeter.opening_attempt.used, 1);
  }
});
