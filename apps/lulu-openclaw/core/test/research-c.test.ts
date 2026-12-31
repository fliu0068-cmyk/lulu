import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, InterestBook, ResearchBook,
  type ControlCatalog, type DelegationDecisionRecord, type RegistrationRecord,
  type ResearchReflectionPort, type ResearchRegistrationPlan, type ResearchRules,
  type ResearchSourceProvider,
} from "../index.ts";
import { ensureBudget } from "../budget/index.ts";
import { fixedClock, newStore } from "./store-support.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const FI = Date.parse("2027-01-04T02:00:00Z");
const ALPHA = "https://alpha.example.org";
const GAMMA = "https://gamma.example.org";

const CATALOG: ControlCatalog = {
  targets: [{ id: "project-a" }, { id: "project-b" }, { id: "project-c" }],
  globalTargets: [], newSlots: [],
};

const TEXT_A_FIXED = "未来两周帮我查公开项目甲的官方更新";
const TEXT_A_ONGOING = "一直帮我查公开项目甲的官方更新，直到我说停";
const TEXT_B = "帮我查公开项目乙的官方更新";
const TEXT_C = "帮我查公开项目丙的官方更新";

function noopProvider(calls: { n: number }): ResearchSourceProvider {
  return () => ({
    async check(plan) {
      calls.n += 1;
      return {
        questionId: plan.questionId, roundId: plan.roundId, subject: plan.subject,
        grantRevision: plan.grantRevision, claimIds: plan.claimIds ?? [], sourcePlan: [],
        items: [], candidates: [], refusals: [],
        search: { state: "no_match", reason: null, cursor: null, truncated: false },
        cursor: null, gap: [], excludedHypotheses: [], nextReason: null, nextDue: null,
        budgetRefs: [], complete: true,
      };
    },
  });
}

function makeRig(t: TestContext, options: {
  at?: number; rules?: Partial<ResearchRules>; reflection?: ResearchReflectionPort;
  calls?: { n: number };
} = {}) {
  const env = newStore(t, { clock: fixedClock(options.at ?? FI) });
  const calls = options.calls ?? { n: 0 };
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const build = (store: typeof env.store, controls: ControlBook, interests: InterestBook) => new ResearchBook(store, {
    now: env.now, controls, interests, sources: noopProvider(calls),
    rules: options.rules, reflection: options.reflection,
  });
  const initialControls = new ControlBook(env.store, { now: env.now });
  const initialInterests = new InterestBook(env.store, { now: env.now });
  const book = build(env.store, initialControls, initialInterests);
  const restart = () => {
    env.store.close();
    const store = env.open();
    const controls = new ControlBook(store, { now: env.now });
    const interests = new InterestBook(store, { now: env.now });
    t.after(() => { try { store.close(); } catch { /* already closed */ } });
    return { store, controls, interests, book: build(store, controls, interests) };
  };
  return { ...env, controls: initialControls, interests: initialInterests, book, calls, restart };
}

function delegateTarget(controls: ControlBook, now: number, target: string, options: {
  purpose?: "research" | "opening"; term?: string; text?: string; timeQuote?: string;
  planRevision?: string; messageId?: string;
} = {}) {
  const purpose = options.purpose ?? "research";
  const text = options.text ?? (target === "project-a" ? TEXT_A_FIXED : target === "project-b" ? TEXT_B : TEXT_C);
  return controls.observe({
    sourceNamespace: "pet",
    sourceMessageId: options.messageId ?? ("msg:" + target + ":" + purpose + ":" + now),
    contentFingerprint: "fp:" + target + ":" + purpose + ":" + now,
    receivedAt: now, text, incidentId: "inc:" + target + ":" + purpose + ":" + now, catalog: CATALOG,
    delegations: [{
      target, purpose, quote: text, term: options.term ?? "short",
      ...(options.timeQuote ? { time_quote: options.timeQuote } : {}),
      planRevision: options.planRevision ?? "p1",
    }],
  });
}

function stopResearch(controls: ControlBook, now: number, target: string, quote: string) {
  return controls.observe({
    sourceNamespace: "pet", sourceMessageId: "stop:" + target + ":" + now,
    contentFingerprint: "stop:" + target + ":" + now, receivedAt: now, text: quote,
    incidentId: "inc:stop:" + target + ":" + now, catalog: CATALOG,
    controls: [{ kind: "stop", target, purpose: "research", quote }],
  });
}

function planBuilder(target: string, options: {
  hypothesis?: string; claims?: { claimRef: string; text: string }[];
  terms?: string[]; origins?: string[]; targets?: { canonicalUrl: string }[];
} = {}): (registration: RegistrationRecord, decision: DelegationDecisionRecord | null) => ResearchRegistrationPlan {
  return (registration) => ({
    hypothesis: options.hypothesis ?? ("Public research on " + target),
    label: target + " public research",
    claims: options.claims ?? [{ claimRef: "c1", text: "public " + target + " release is stable" }],
    sourcePlan: {
      terms: options.terms ?? [target + " public"],
      origins: options.origins ?? [ALPHA],
      targets: options.targets ?? [{ canonicalUrl: ALPHA + "/" + target }],
    },
    planRevision: registration.planRevision !== "0" ? registration.planRevision : "p1",
  });
}

function delegatedQuestion(rig: ReturnType<typeof makeRig>, target: string, plan: ResearchRegistrationPlan) {
  const result = rig.book.processRegistrations({
    target, now: rig.clock.at, plan: () => plan,
  });
  assert.equal(result[0]?.outcome, "registered", JSON.stringify(result));
  return rig.book.delegationQuestionId(target);
}

test("X01/X03 W08: one research delegation todo creates one stable owner_watch question; opening-only never registers", (t) => {
  const rig = makeRig(t);
  const t0 = rig.clock.at;
  assert.equal(rig.controls.registrations().length, 0);
  assert.equal(rig.book.questions().length, 0);

  // An opening-only delegation creates an opening grant but never a research
  // todo or a research question.
  const opening = delegateTarget(rig.controls, t0, "project-b", {
    purpose: "opening", term: "short", text: "有影响升级的变化就在这里告诉我",
  });
  assert.equal(opening.results[0]?.result, "applied", JSON.stringify(opening.results[0]));
  assert.equal(rig.controls.registrations().length, 0);
  assert.equal(rig.controls.evaluate({ target: "project-b", purpose: "research", now: t0 }).allowed, false);
  assert.deepEqual(rig.book.processRegistrations({ now: t0, plan: planBuilder("project-b") }), []);
  assert.equal(rig.book.questions().length, 0);

  const delegated = delegateTarget(rig.controls, t0, "project-a", {
    term: "fixed", timeQuote: "未来两周", planRevision: "p1",
  });
  assert.equal(delegated.results[0]?.result, "applied", JSON.stringify(delegated.results[0]));
  assert.equal(rig.controls.registrations().length, 1);
  const registration = rig.controls.registrationForTarget("project-a")!;
  assert.equal(registration.state, "pending");
  assert.equal(registration.questionId, null);

  const consumed = rig.book.processRegistrations({ now: t0, plan: planBuilder("project-a") });
  assert.equal(consumed.length, 1);
  assert.equal(consumed[0]!.outcome, "registered", JSON.stringify(consumed[0]));
  const questionId = rig.book.delegationQuestionId("project-a");
  assert.equal(consumed[0]!.questionId, questionId);
  const question = rig.book.question(questionId)!;
  assert.equal(question.subjectKind, "owner_watch");
  assert.equal(question.subjectRef, "project-a");
  assert.equal(question.grantTarget, "project-a");
  assert.equal(question.registrationId, registration.registrationId);
  assert.equal(question.delegationDecisionId, registration.decisionId);
  assert.equal(question.planRevision, "p1");
  assert.equal(question.rootQuestionId, questionId);
  assert.equal(question.parentId, null);
  assert.equal(question.gapRef, null);
  assert.equal(question.revision, 1);
  assert.deepEqual(question.claims.map((claim) => claim.claimRef), ["c1"]);
  assert.equal(question.sourcePlan.terms[0], "project-a public");
  assert.equal(rig.controls.registrationForTarget("project-a")!.state, "registered");
  assert.equal(rig.controls.registrationForTarget("project-a")!.questionId, questionId);

  // Already registered work is never handed off twice.
  const second = rig.book.processRegistrations({ now: t0 + 1_000, plan: planBuilder("project-a") });
  assert.equal(second[0]!.outcome, "denied");
  assert.equal(second[0]!.reason, "already_registered");
  assert.equal(rig.book.questions().length, 1);
  assert.equal(rig.book.question(questionId)!.version, question.version);
});

test("X01 W08: a Lulu-own question cannot borrow an owner's research grant by pointing at its target", async (t) => {
  const rig = makeRig(t);
  const t0 = rig.clock.at;
  delegateTarget(rig.controls, t0, "project-a", { term: "fixed", timeQuote: "未来两周" });
  const idea = rig.interests.recordOwnIdea({
    ideaId: "idea:alpha", label: "alpha", origin: "curiosity", novelty: 0.7, support: [], expiresAt: t0 + 5 * DAY,
  });
  assert.equal(idea.outcome, "applied");
  const registered = rig.book.registerQuestion({
    questionId: "lulu-borrow", subjectKind: "lulu_own", subjectRef: "idea:alpha", label: "alpha",
    grantTarget: "project-a", hypothesis: "Lulu wonders about alpha", claims: [{ claimRef: "c1", text: "alpha is stable" }],
    sourcePlan: { terms: ["alpha public"], origins: [ALPHA] },
  });
  assert.equal(registered.outcome, "applied");
  const cycle = await rig.book.cycle();
  assert.equal(cycle.steps.length, 1);
  assert.equal(cycle.steps[0]!.action, "denied");
  assert.equal(cycle.steps[0]!.reason, "lulu_grant_scope_mismatch");
  assert.equal(rig.calls.n, 0);
  assert.equal(rig.book.questions().length, 1);
})

test("X03 W08: main-tool and observer proposals for one event stay one registration and one question", (t) => {
  const rig = makeRig(t);
  const t0 = rig.clock.at;
  const first = delegateTarget(rig.controls, t0, "project-a", {
    term: "fixed", timeQuote: "未来两周", planRevision: "p1",
  });
  assert.equal(first.results[0]?.result, "applied");
  assert.ok(first.eventId);
  const overlapQuote = "帮我查公开项目甲的官方更新";
  const explicit = rig.controls.delegate({
    eventId: first.eventId!, target: "project-a", purpose: "research", quote: overlapQuote,
    term: "fixed", time_quote: "未来两周", planRevision: "p1", text: TEXT_A_FIXED, catalog: CATALOG,
  });
  assert.equal(explicit.result, "duplicate");
  assert.equal(explicit.reason, "same_decision");
  assert.equal(rig.controls.registrations().length, 1);
  assert.equal(rig.controls.delegationDecisions({ targetId: "project-a", purpose: "research" }).length, 1);
  const consumed = rig.book.processRegistrations({ now: t0, plan: planBuilder("project-a") });
  assert.equal(consumed[0]!.outcome, "registered", JSON.stringify(consumed[0]));
  assert.equal(rig.book.questions().length, 1);
  assert.equal(rig.controls.registrationForTarget("project-a")!.questionId, rig.book.delegationQuestionId("project-a"));
});

test("X03 W08: a crash between question insert and settlement reuses only an equivalent question; same id with a different plan is rejected", (t) => {
  // A) A question exists from an earlier transaction; the registration is still pending.
  const rig = makeRig(t);
  const t0 = rig.clock.at;
  delegateTarget(rig.controls, t0, "project-a", { term: "fixed", timeQuote: "未来两周", planRevision: "p1" });
  const registration = rig.controls.registrationForTarget("project-a")!;
  const questionId = rig.book.delegationQuestionId("project-a");
  const plan = planBuilder("project-a")(registration, null);
  const pre = rig.book.registerQuestion({
    questionId, subjectKind: "owner_watch", subjectRef: "project-a", grantTarget: "project-a",
    label: plan.label, hypothesis: plan.hypothesis, claims: plan.claims, sourcePlan: plan.sourcePlan,
    planRevision: "p1", registrationId: registration.registrationId,
    delegationDecisionId: registration.decisionId, delegatedGrantVersion: registration.grantRevision,
  });
  assert.equal(pre.outcome, "applied");
  const consumed = rig.book.processRegistrations({ now: t0, plan: planBuilder("project-a") });
  assert.equal(consumed[0]!.outcome, "registered", JSON.stringify(consumed[0]));
  assert.equal(consumed[0]!.questionId, questionId);
  assert.equal(rig.book.questions().length, 1);
  assert.equal(rig.controls.registrationForTarget("project-a")!.questionId, questionId);
  assert.equal(rig.calls.n, 0);

  // B) Same stable question id, different public plan: mismatch is rejected,
  // the existing question is not overwritten and no registration is recorded.
  const conflictRig = makeRig(t);
  const c0 = conflictRig.clock.at;
  delegateTarget(conflictRig.controls, c0, "project-a", { term: "fixed", timeQuote: "未来两周", planRevision: "p1" });
  const conflictRegistration = conflictRig.controls.registrationForTarget("project-a")!;
  const conflictId = conflictRig.book.delegationQuestionId("project-a");
  const originalPlan = planBuilder("project-a")(conflictRegistration, null);
  conflictRig.book.registerQuestion({
    questionId: conflictId, subjectKind: "owner_watch", subjectRef: "project-a", grantTarget: "project-a",
    label: originalPlan.label, hypothesis: originalPlan.hypothesis, claims: originalPlan.claims,
    sourcePlan: { terms: ["original public term"], origins: [ALPHA], targets: [{ canonicalUrl: ALPHA + "/a" }] },
    planRevision: "p1",
  });
  const rejected = conflictRig.book.processRegistrations({ now: c0, plan: planBuilder("project-a") });
  assert.equal(rejected[0]!.outcome, "failed", JSON.stringify(rejected[0]));
  assert.equal(rejected[0]!.reason, "plan_conflict");
  const untouched = conflictRig.book.question(conflictId)!;
  assert.deepEqual(untouched.sourcePlan.terms, ["original public term"]);
  assert.equal(conflictRig.controls.registrationForTarget("project-a")!.state, "failed");
  assert.equal(conflictRig.controls.registrationForTarget("project-a")!.questionId, null);
});

test("X03 W08: restart takeover increments the epoch and an old holder can no longer settle", (t) => {
  const rig = makeRig(t);
  const t0 = rig.clock.at;
  delegateTarget(rig.controls, t0, "project-a", { term: "fixed", timeQuote: "未来两周", planRevision: "p1" });
  const registration = rig.controls.registrationForTarget("project-a")!;
  const oldClaim = rig.controls.claimRegistration({
    registrationId: registration.registrationId, holder: "w08-old", claimTtlMs: 1_000, now: t0,
  });
  assert.equal(oldClaim.outcome, "claimed");
  assert.equal(oldClaim.registration!.claimEpoch, 1);
  // Restart while the lease is still held: the todo and epoch persist.
  const restarted = rig.restart();
  rig.clock.at = t0 + 2_000;
  const takeover = restarted.controls.claimRegistration({
    registrationId: registration.registrationId, holder: "w08-new", claimTtlMs: 1_000, now: rig.clock.at,
  });
  assert.equal(takeover.outcome, "claimed");
  assert.equal(takeover.registration!.claimEpoch, 2);
  const oldSettle = restarted.controls.settleRegistration({
    registrationId: registration.registrationId, claimEpoch: 1, state: "registered",
    questionId: "q-old", planRevision: "p1", now: t0 + 2_100,
  });
  assert.equal(oldSettle.outcome, "denied");
  assert.equal(oldSettle.reason, "stale_claim_epoch");
  rig.clock.at = t0 + 4_000;
  const consumed = restarted.book.processRegistrations({ now: rig.clock.at, plan: planBuilder("project-a") });
  assert.equal(consumed[0]!.outcome, "registered", JSON.stringify(consumed[0]));
  const settled = restarted.controls.registrationForTarget("project-a")!;
  assert.equal(settled.claimEpoch, 3);
  assert.equal(settled.attempts, 3);
  assert.equal(settled.questionId, restarted.book.delegationQuestionId("project-a"));
  const lateOldSettle = restarted.controls.settleRegistration({
    registrationId: registration.registrationId, claimEpoch: 2, state: "registered",
    questionId: "q-old", planRevision: "p1", now: t0 + 4_100,
  });
  assert.equal(lateOldSettle.outcome, "denied");
  assert.equal(restarted.controls.registrationForTarget("project-a")!.questionId, settled.questionId);
});

test("X03 W08: late withdrawal before handoff creates no question/network; replaying an old claim after withdrawal is denied", async (t) => {
  const rig = makeRig(t);
  const t0 = rig.clock.at;
  delegateTarget(rig.controls, t0, "project-a", { term: "fixed", timeQuote: "未来两周", planRevision: "p1" });
  const registration = rig.controls.registrationForTarget("project-a")!;
  const oldClaim = rig.controls.claimRegistration({
    registrationId: registration.registrationId, holder: "w08-old", claimTtlMs: 60_000, now: t0,
  });
  assert.equal(oldClaim.outcome, "claimed");
  const stopped = stopResearch(rig.controls, t0 + 100, "project-a", "研究停掉");
  assert.equal(stopped.results[0]?.result, "applied");
  assert.equal(rig.controls.registrationForTarget("project-a")!.state, "withdrawn");
  assert.ok(rig.controls.registrationForTarget("project-a")!.claimEpoch > 1);
  const oldSettle = rig.controls.settleRegistration({
    registrationId: registration.registrationId, claimEpoch: oldClaim.registration!.claimEpoch,
    state: "registered", questionId: "q-old", planRevision: "p1", now: t0 + 200,
  });
  assert.equal(oldSettle.outcome, "denied");
  const consumed = rig.book.processRegistrations({ now: t0 + 200, plan: planBuilder("project-a") });
  assert.equal(consumed[0]!.outcome, "denied");
  assert.equal(consumed[0]!.reason, "withdrawn");
  assert.equal(rig.book.questions().length, 0);
  const cycle = await rig.book.cycle();
  assert.equal(cycle.steps.length, 0);
  assert.equal(rig.calls.n, 0);
  assert.equal(rig.controls.evaluate({ target: "project-a", purpose: "research", now: t0 + 200 }).allowed, false);

  // Independent branch: withdrawal after handoff stops new reads too.
  const second = makeRig(t);
  const s0 = second.clock.at;
  delegateTarget(second.controls, s0, "project-b", { term: "short", planRevision: "p1" });
  delegatedQuestion(second, "project-b", planBuilder("project-b")(second.controls.registrationForTarget("project-b")!, null));
  const before = second.calls.n;
  const firstCycle = await second.book.cycle();
  assert.equal(firstCycle.steps.length, 1);
  assert.ok(second.calls.n > before);
  stopResearch(second.controls, s0 + 1_000, "project-b", "别再查了");
  const callsAtStop = second.calls.n;
  const after = await second.book.cycle();
  assert.equal(second.calls.n, callsAtStop, "no new reads after the owner withdraws");
  assert.equal(after.steps.every((step) => step.action === "denied" || step.action === "wait"), true);
  assert.equal(second.controls.registrationForTarget("project-b")!.state, "withdrawn");
});

test("X07 split: two evidence gaps create acyclic narrowed children; duplicate gap, scope widening and cycles are denied", (t) => {
  const rig = makeRig(t);
  const t0 = rig.clock.at;
  delegateTarget(rig.controls, t0, "project-a", { term: "fixed", timeQuote: "未来两周", planRevision: "p1" });
  const twoClaims = [
    { claimRef: "c1", text: "public project-a release is stable" },
    { claimRef: "c2", text: "public project-a release is fast" },
  ];
  const plan = planBuilder("project-a", {
    claims: twoClaims, terms: ["project-a public", "project-a release"],
  })(rig.controls.registrationForTarget("project-a")!, null);
  const parentId = delegatedQuestion(rig, "project-a", plan);
  const childPlan = { terms: ["project-a public"], origins: [ALPHA], targets: [{ canonicalUrl: ALPHA + "/project-a" }] };
  const split = rig.book.splitQuestion(parentId, {
    reason: "two missing claim gaps", children: [
      { gapRef: "gap:c1", hypothesis: "project-a stability", claims: [{ claimRef: "c1", text: twoClaims[0]!.text }], sourcePlan: childPlan },
      { gapRef: "gap:c2", hypothesis: "project-a performance", claims: [{ claimRef: "c2", text: twoClaims[1]!.text }], sourcePlan: childPlan },
    ],
  });
  assert.equal(split.outcome, "applied", JSON.stringify(split));
  assert.equal(split.questionIds.length, 2);
  const [child1, child2] = split.questionIds;
  assert.ok(child1 && child2);
  const parent = rig.book.question(parentId)!;
  assert.equal(parent.status, "superseded");
  for (const [index, childId] of [child1, child2].entries()) {
    const child = rig.book.question(childId)!;
    assert.equal(child.rootQuestionId, parentId);
    assert.equal(child.parentId, parentId);
    assert.equal(child.gapRef, index === 0 ? "gap:c1" : "gap:c2");
    assert.equal(child.changeReason, "two missing claim gaps");
    assert.equal(child.revision, 2);
    assert.equal(child.planRevision, "p1");
    assert.equal(child.subjectRef, "project-a");
    assert.equal(child.claims.length, 1);
    assert.deepEqual(child.sourcePlan.terms, ["project-a public"]);
  }
  assert.equal(rig.book.questions().length, 3);
  const evolution = rig.book.evolution(parentId);
  assert.equal(evolution.filter((entry) => entry.action === "split").length, 3);
  assert.deepEqual(evolution.find((entry) => entry.questionId === parentId && entry.relatedIds.length === 2)!.relatedIds, [child1, child2]);

  // Duplicate root+gap: trying to split the first child again for its own gap.
  const duplicate = rig.book.splitQuestion(child1, {
    reason: "duplicate", children: [{
      gapRef: "gap:c1", hypothesis: "duplicate stability", claims: [{ claimRef: "c1", text: twoClaims[0]!.text }],
      sourcePlan: childPlan,
    }],
  });
  assert.equal(duplicate.outcome, "duplicate");
  assert.equal(duplicate.reason, "duplicate_split");
  assert.deepEqual(duplicate.questionIds, [child1]);

  // A child cannot point at its root (or any ancestor): no cycle.
  const cycle = rig.book.splitQuestion(child2, {
    reason: "cycle", children: [{
      questionId: parentId, gapRef: "gap:cycle", hypothesis: "cycle", claims: [{ claimRef: "c2", text: twoClaims[1]!.text }],
      sourcePlan: childPlan,
    }],
  });
  assert.equal(cycle.outcome, "denied");
  assert.equal(cycle.reason, "cycle");

  // Derived scope can only narrow: new public term, origin or claim is rejected.
  const widenTerm = rig.book.splitQuestion(child1, {
    reason: "widen", children: [{
      gapRef: "gap:widen-term", hypothesis: "wider term", claims: [{ claimRef: "c1", text: twoClaims[0]!.text }],
      sourcePlan: { terms: ["project-a public", "unapproved extra term"], origins: [ALPHA], targets: [{ canonicalUrl: ALPHA + "/project-a" }] },
    }],
  });
  assert.equal(widenTerm.outcome, "denied");
  assert.equal(widenTerm.reason, "scope_widening");
  const widenClaim = rig.book.splitQuestion(child1, {
    reason: "widen", children: [{
      gapRef: "gap:widen-claim", hypothesis: "new claim", claims: [{ claimRef: "c9", text: "new claim" }],
      sourcePlan: childPlan,
    }],
  });
  assert.equal(widenClaim.outcome, "denied");
  assert.equal(widenClaim.reason, "scope_widening");
  const widenOrigin = rig.book.splitQuestion(child1, {
    reason: "widen", children: [{
      gapRef: "gap:widen-origin", hypothesis: "wider origin", claims: [{ claimRef: "c1", text: twoClaims[0]!.text }],
      sourcePlan: { terms: ["project-a public"], origins: [ALPHA, GAMMA], targets: [{ canonicalUrl: ALPHA + "/project-a" }] },
    }],
  });
  assert.equal(widenOrigin.outcome, "denied");
  assert.equal(widenOrigin.reason, "scope_widening");
  assert.equal(rig.book.questions().length, 3, "denied splits create no questions");
});

test("X07 merge: compatible subject/grant/evidence scope merges as an intersection; incompatible scope, claim conflict and cross-subject merges are denied", (t) => {
  const rig = makeRig(t);
  const t0 = rig.clock.at;
  delegateTarget(rig.controls, t0, "project-a", { term: "fixed", timeQuote: "未来两周", planRevision: "p1" });
  const primaryPlan = planBuilder("project-a", {
    claims: [
      { claimRef: "c1", text: "public project-a release is stable" },
      { claimRef: "c2", text: "public project-a release is fast" },
    ],
    terms: ["project-a public", "project-a release"],
  })(rig.controls.registrationForTarget("project-a")!, null);
  const primaryId = delegatedQuestion(rig, "project-a", primaryPlan);
  const secondary = rig.book.registerQuestion({
    questionId: "alpha-secondary", subjectKind: "owner_watch", subjectRef: "project-a", grantTarget: "project-a",
    label: "same title is not enough", hypothesis: "same title is not enough",
    claims: [
      { claimRef: "c1", text: "public project-a release is stable" },
      { claimRef: "c3", text: "public project-a release is documented" },
    ],
    sourcePlan: { terms: ["project-a public"], origins: [ALPHA], targets: [{ canonicalUrl: ALPHA + "/project-a" }] },
  });
  assert.equal(secondary.outcome, "applied");
  const incompatible = rig.book.registerQuestion({
    questionId: "alpha-incompatible", subjectKind: "owner_watch", subjectRef: "project-a", grantTarget: "project-a",
    label: "same title is not enough", hypothesis: "same title is not enough",
    claims: [{ claimRef: "c1", text: "public project-a release is stable" }],
    sourcePlan: { terms: ["gamma public"], origins: [GAMMA], targets: [{ canonicalUrl: GAMMA + "/project-a" }] },
  });
  assert.equal(incompatible.outcome, "applied");
  const rejectedScope = rig.book.mergeQuestions(primaryId, { questionIds: ["alpha-incompatible"], reason: "similar title" });
  assert.equal(rejectedScope.outcome, "denied");
  assert.equal(rejectedScope.reason, "evidence_scope_incompatible");

  const conflict = rig.book.registerQuestion({
    questionId: "alpha-conflict", subjectKind: "owner_watch", subjectRef: "project-a", grantTarget: "project-a",
    label: "conflict", hypothesis: "conflict",
    claims: [{ claimRef: "c1", text: "a different claim text" }],
    sourcePlan: { terms: ["project-a public"], origins: [ALPHA], targets: [{ canonicalUrl: ALPHA + "/project-a" }] },
  });
  assert.equal(conflict.outcome, "applied");
  const rejectedClaim = rig.book.mergeQuestions(primaryId, { questionIds: ["alpha-conflict"], reason: "claim conflict" });
  assert.equal(rejectedClaim.outcome, "denied");
  assert.equal(rejectedClaim.reason, "claim_conflict");

  const merged = rig.book.mergeQuestions(primaryId, { questionIds: ["alpha-secondary"], reason: "evidence scope compatible" });
  assert.equal(merged.outcome, "applied", JSON.stringify(merged));
  assert.deepEqual(merged.questionIds, [primaryId, "alpha-secondary"]);
  const primary = rig.book.question(primaryId)!;
  assert.equal(primary.status, "waiting");
  assert.equal(primary.changeReason, "evidence scope compatible");
  assert.equal(primary.revision, 2);
  assert.deepEqual(primary.sourcePlan.terms, ["project-a public"], "merged terms are the intersection, never a union");
  assert.equal(primary.sourcePlan.origins.length, 1);
  assert.equal(primary.sourcePlan.targets.length, 1);
  assert.deepEqual(primary.claims.map((claim) => claim.claimRef).sort(), ["c1", "c2", "c3"]);
  const absorbed = rig.book.question("alpha-secondary")!;
  assert.equal(absorbed.status, "superseded");
  assert.equal(absorbed.mergedInto, primaryId);
  assert.ok(rig.book.question("alpha-secondary"), "old id remains traceable");
  const evolution = rig.book.evolution(primaryId);
  assert.ok(evolution.some((entry) => entry.action === "merge" && entry.relatedIds.includes("alpha-secondary")));
  assert.ok(rig.book.evolution().some((entry) => entry.action === "merge" && entry.questionId === "alpha-secondary"));

  // After the merge the remaining incompatible question still cannot join.
  const afterMerge = rig.book.mergeQuestions(primaryId, { questionIds: ["alpha-incompatible"], reason: "still incompatible" });
  assert.equal(afterMerge.outcome, "denied");
  assert.equal(afterMerge.reason, "evidence_scope_incompatible");

  // A different subject (another target) is never merged, even with same words.
  delegateTarget(rig.controls, t0, "project-b", { term: "short", planRevision: "p1" });
  const otherId = delegatedQuestion(rig, "project-b", planBuilder("project-b")(rig.controls.registrationForTarget("project-b")!, null));
  const crossSubject = rig.book.mergeQuestions(primaryId, { questionIds: [otherId], reason: "cross subject" });
  assert.equal(crossSubject.outcome, "denied");
  assert.equal(crossSubject.reason, "subject_mismatch");
});

test("X07 pause: a paused question blocks a new handoff; resume requires a current grant and a revoked/expired delegation never resumes", (t) => {
  const rig = makeRig(t);
  const t0 = rig.clock.at;
  delegateTarget(rig.controls, t0, "project-a", { term: "fixed", timeQuote: "未来两周", planRevision: "p1" });
  const registration = rig.controls.registrationForTarget("project-a")!;
  const questionId = rig.book.delegationQuestionId("project-a");
  const plan = planBuilder("project-a")(registration, null);
  rig.book.registerQuestion({
    questionId, subjectKind: "owner_watch", subjectRef: "project-a", grantTarget: "project-a",
    label: plan.label, hypothesis: plan.hypothesis, claims: plan.claims, sourcePlan: plan.sourcePlan,
    planRevision: "p1", registrationId: registration.registrationId,
    delegationDecisionId: registration.decisionId, delegatedGrantVersion: registration.grantRevision,
  });
  assert.equal(rig.book.pauseQuestion(questionId, "owner paused"), true);
  const blocked = rig.book.processRegistrations({ now: t0 + 10, plan: planBuilder("project-a") });
  assert.equal(blocked[0]!.outcome, "blocked");
  assert.equal(blocked[0]!.reason, "question_paused");
  assert.equal(rig.controls.registrationForTarget("project-a")!.state, "pending");
  assert.equal(rig.book.questions().length, 1);
  const resumed = rig.book.resumeQuestion(questionId, { now: t0 + 20 });
  assert.equal(resumed.outcome, "applied", JSON.stringify(resumed));
  assert.equal(rig.book.question(questionId)!.status, "waiting");
  const consumed = rig.book.processRegistrations({ now: t0 + 30, plan: planBuilder("project-a") });
  assert.equal(consumed[0]!.outcome, "registered", JSON.stringify(consumed[0]));
  assert.equal(rig.book.questions().length, 1);

  // Revoked grant: resume is denied and the question stays paused.
  const revokedRig = makeRig(t);
  const r0 = revokedRig.clock.at;
  delegateTarget(revokedRig.controls, r0, "project-b", { term: "short", planRevision: "p1" });
  const revokedReg = revokedRig.controls.registrationForTarget("project-b")!;
  const revokedId = revokedRig.book.delegationQuestionId("project-b");
  const revokedPlan = planBuilder("project-b")(revokedReg, null);
  revokedRig.book.registerQuestion({
    questionId: revokedId, subjectKind: "owner_watch", subjectRef: "project-b", grantTarget: "project-b",
    label: revokedPlan.label, hypothesis: revokedPlan.hypothesis, claims: revokedPlan.claims,
    sourcePlan: revokedPlan.sourcePlan, planRevision: "p1",
  });
  revokedRig.book.pauseQuestion(revokedId, "owner paused");
  stopResearch(revokedRig.controls, r0 + 100, "project-b", "停止研究项目乙");
  const denied = revokedRig.book.resumeQuestion(revokedId, { now: r0 + 200 });
  assert.equal(denied.outcome, "denied");
  assert.equal(denied.reason, "restricted:stop");
  assert.equal(revokedRig.book.question(revokedId)!.status, "paused");
  const blockedAgain = revokedRig.book.processRegistrations({ now: r0 + 200, plan: planBuilder("project-b") });
  assert.equal(blockedAgain[0]!.outcome, "denied");
  assert.equal(blockedAgain[0]!.reason, "withdrawn");

  // Expired fixed delegation: resume is denied after the explicit boundary.
  const expiredRig = makeRig(t);
  const e0 = expiredRig.clock.at;
  delegateTarget(expiredRig.controls, e0, "project-a", { term: "fixed", timeQuote: "未来两周", planRevision: "p1" });
  const expiredReg = expiredRig.controls.registrationForTarget("project-a")!;
  const expiredId = expiredRig.book.delegationQuestionId("project-a");
  const expiredPlan = planBuilder("project-a")(expiredReg, null);
  expiredRig.book.registerQuestion({
    questionId: expiredId, subjectKind: "owner_watch", subjectRef: "project-a", grantTarget: "project-a",
    label: expiredPlan.label, hypothesis: expiredPlan.hypothesis, claims: expiredPlan.claims,
    sourcePlan: expiredPlan.sourcePlan, planRevision: "p1",
  });
  expiredRig.book.pauseQuestion(expiredId, "owner paused");
  expiredRig.clock.at = e0 + 14 * DAY;
  const expired = expiredRig.book.resumeQuestion(expiredId, { now: expiredRig.clock.at });
  assert.equal(expired.outcome, "denied");
  assert.equal(expired.reason, "grant_expired");
  assert.equal(expiredRig.book.question(expiredId)!.status, "paused");
});

test("X07 finish: finishing closes old handoffs and stale rounds; a superseded question can never be reactivated", (t) => {
  const rig = makeRig(t);
  const t0 = rig.clock.at;
  delegateTarget(rig.controls, t0, "project-a", { term: "fixed", timeQuote: "未来两周", planRevision: "p1" });
  const registration = rig.controls.registrationForTarget("project-a")!;
  const questionId = rig.book.delegationQuestionId("project-a");
  const plan = planBuilder("project-a")(registration, null);
  rig.book.registerQuestion({
    questionId, subjectKind: "owner_watch", subjectRef: "project-a", grantTarget: "project-a",
    label: plan.label, hypothesis: plan.hypothesis, claims: plan.claims, sourcePlan: plan.sourcePlan,
    planRevision: "p1", registrationId: registration.registrationId,
    delegationDecisionId: registration.decisionId, delegatedGrantVersion: registration.grantRevision,
  });
  const finished = rig.book.finishQuestion(questionId, { reason: "owner finished", now: t0 + 10 });
  assert.equal(finished.outcome, "applied", JSON.stringify(finished));
  const closed = rig.book.question(questionId)!;
  assert.equal(closed.status, "closed");
  assert.equal(closed.changeReason, "owner finished");
  assert.equal(closed.revision, 2);
  assert.equal(rig.book.gaps(questionId, { openOnly: true }).length, 0);
  assert.equal(rig.controls.registrationForTarget("project-a")!.state, "withdrawn");
  const consumed = rig.book.processRegistrations({ now: t0 + 20, plan: planBuilder("project-a") });
  assert.equal(consumed[0]!.outcome, "denied");
  assert.equal(consumed[0]!.reason, "withdrawn");
  const again = rig.book.finishQuestion(questionId, { now: t0 + 30 });
  assert.equal(again.outcome, "duplicate");
  assert.equal(again.reason, "already_closed");
  const resumed = rig.book.resumeQuestion(questionId, { now: t0 + 40 });
  assert.equal(resumed.outcome, "denied");
  assert.equal(resumed.reason, "not_paused");
});

test("X05/W08: an ongoing review moves only the review date; W08 revision never extends expiry, and cancellation revokes further versions", (t) => {
  const rig = makeRig(t);
  const t0 = rig.clock.at;
  delegateTarget(rig.controls, t0, "project-a", {
    term: "until_cancelled", text: TEXT_A_ONGOING, planRevision: "p1", messageId: "ongoing-1",
  });
  const questionId = delegatedQuestion(rig, "project-a", planBuilder("project-a")(rig.controls.registrationForTarget("project-a")!, null));
  const grantBefore = rig.controls.grants().find((grant) => grant.targetId === "project-a" && grant.purpose === "research")!;
  assert.equal(grantBefore.expiresAt, null);
  assert.equal(grantBefore.termKind, "until_cancelled");
  const reviewed = rig.controls.reviewDelegation({
    target: "project-a", purpose: "research", action: "downgrade",
    review_interval_ms: 60 * DAY, now: t0 + 30 * DAY,
  });
  assert.equal(reviewed.result, "applied", JSON.stringify(reviewed));
  const afterReview = rig.controls.grants().find((grant) => grant.targetId === "project-a" && grant.purpose === "research")!;
  assert.equal(afterReview.expiresAt, null);
  assert.equal(afterReview.version, grantBefore.version, "review does not create a new grant version");
  assert.ok((afterReview.nextReviewAt ?? 0) > t0 + 30 * DAY);
  const revised = rig.book.reviseQuestion(questionId, {
    reason: "review_new_evidence", hypothesis: "Updated public hypothesis", now: t0 + 30 * DAY,
  });
  assert.equal(revised.outcome, "applied", JSON.stringify(revised));
  const question = rig.book.question(questionId)!;
  assert.equal(question.revision, 2);
  assert.equal(question.hypothesis, "Updated public hypothesis");
  const afterRevise = rig.controls.grants().find((grant) => grant.targetId === "project-a" && grant.purpose === "research")!;
  assert.equal(afterRevise.expiresAt, null);
  assert.equal(afterRevise.version, grantBefore.version);
  assert.equal(afterRevise.nextReviewAt, afterReview.nextReviewAt);
  // Cancellation blocks any further version: a revoked task is never revived.
  stopResearch(rig.controls, t0 + 30 * DAY + 100, "project-a", "停止研究项目甲");
  const denied = rig.book.reviseQuestion(questionId, { reason: "after_cancel", now: t0 + 30 * DAY + 200 });
  assert.equal(denied.outcome, "denied");
  assert.equal(denied.reason, "restricted:stop");
  assert.equal(rig.book.question(questionId)!.revision, 2);
});

test("X05 W08: an expired fixed delegation todo never hands off to a question or network", (t) => {
  const rig = makeRig(t);
  const t0 = rig.clock.at;
  delegateTarget(rig.controls, t0, "project-a", { term: "fixed", timeQuote: "未来两周", planRevision: "p1" });
  assert.equal(rig.controls.registrationForTarget("project-a")!.state, "pending");
  rig.clock.at = t0 + 15 * DAY;
  const expired = rig.book.processRegistrations({ now: rig.clock.at, plan: planBuilder("project-a") });
  assert.equal(expired[0]!.outcome, "denied", JSON.stringify(expired[0]));
  assert.equal(expired[0]!.reason, "grant_expired");
  assert.equal(expired[0]!.questionId, null);
  assert.equal(rig.book.questions().length, 0);
  assert.equal(rig.calls.n, 0);
  assert.equal(rig.controls.registrationForTarget("project-a")!.state, "expired");
  assert.equal(rig.controls.registrationForTarget("project-a")!.questionId, null);
});

test("W09 reflection advice remains a proposal: it never creates a question, registration or grant", async (t) => {
  let suggestions = 0;
  const reflection: ResearchReflectionPort = {
    suggestion: () => {
      suggestions += 1;
      return { decision: "pause", reason: "W09 suggests a new sub-question", nextQuestion: "a brand new question" };
    },
  };
  const rig = makeRig(t, { reflection });
  const t0 = rig.clock.at;
  delegateTarget(rig.controls, t0, "project-a", { term: "fixed", timeQuote: "未来两周", planRevision: "p1" });
  const plan = planBuilder("project-a", { targets: [] })(rig.controls.registrationForTarget("project-a")!, null);
  const questionId = delegatedQuestion(rig, "project-a", plan);
  const first = await rig.book.cycle();
  assert.equal(first.steps.length, 1);
  const grantsBefore = rig.controls.grants().length;
  const registrationsBefore = rig.controls.registrations().length;
  rig.clock.at = t0 + HOUR;
  const second = await rig.book.cycle();
  assert.equal(second.steps.length, 1);
  assert.equal(second.steps[0]!.action, "paused");
  assert.ok(suggestions >= 1, "the reflection port supplied advice");
  assert.equal(rig.book.questions().length, 1, "no new question is created from advice");
  assert.equal(rig.controls.grants().length, grantsBefore, "no new grant is created from advice");
  assert.equal(rig.controls.registrations().length, registrationsBefore, "no new registration todo is created from advice");
  assert.equal(rig.book.strategyReviews(questionId)[0]!.decision, "pause");
  assert.equal(rig.book.question(questionId)!.status, "paused");
});
