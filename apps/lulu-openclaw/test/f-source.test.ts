// L10-0101-F step 2 cross-layer E1: W08 finding -> W10 imported candidate ->
// W11 pre-send recheck. A changed source qualification with an identical body
// discards the old draft and revalidates W08 claims/finding/evidence. Synthetic
// local pages, fixed clock, scripted model and fake host only.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, OpeningBook, ResearchBook,
  type OpeningCompareResult, type OpeningRules, type OpeningTimingInput,
  type ResearchSourceContext, type ResearchSourceProvider, type ResearchSourceRecord,
} from "../core/index.ts";
import { ensureBudget, usage } from "../core/budget/index.ts";
import { fixedClock, newStore } from "../core/test/store-support.ts";
import {
  LocalSourceAdapter, SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant,
  type LocalCandidateFixture, type LocalPageFixture, type SourceCheckPlan,
} from "../src/sources/index.ts";
import { prePublicationRecheck } from "../src/research.ts";
import {
  PublicationBook, SyntheticHost, researchSourceResolver, type PublicationRecheckRequest,
} from "../src/publication/index.ts";
import type { Model } from "../src/model.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FI = Date.parse("2027-01-04T02:00:00Z");
const ORIGIN = "https://alpha.example.org";
const URL_A = ORIGIN + "/release/1";
const SOURCE_ID = "source-alpha";
const TERM = "project-alpha release";
const DOMAIN = "project-alpha-release";
const CLAIM = "Project Alpha 2.1 is stable";
const ROUTE = "route-weixin-1";
const signal = new AbortController().signal;

function html(paragraphs: readonly string[]): string {
  return '<!doctype html><html><head><title>Alpha fixture</title></head><body><article>'
    + paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("")
    + "</article></body></html>";
}

function page(overrides: Partial<LocalPageFixture> = {}): LocalPageFixture {
  return {
    canonicalUrl: URL_A, sourceId: SOURCE_ID, publisher: "Alpha News", role: "official",
    roleScope: [DOMAIN], lineage: "original", originFamily: "fam-alpha", originalUrl: null,
    sourceType: "page", publishedAt: FI - HOUR, applicableAt: FI - HOUR, parserVersion: "f-parser-v1",
    html: html([CLAIM, "Complete synthetic release note paragraph two."]),
    claims: [{ id: "c1", text: CLAIM, quote: CLAIM }], ...overrides,
  };
}

function candidate(overrides: Partial<LocalCandidateFixture> = {}): LocalCandidateFixture {
  return {
    canonicalUrl: URL_A, sourceId: SOURCE_ID, publisher: "Alpha News", role: "official",
    roleScope: [DOMAIN], lineage: "original", originFamily: "fam-alpha", sourceType: "page",
    publishedAt: FI - HOUR, applicableAt: FI - HOUR, matchTerms: [TERM], ...overrides,
  };
}

function idleTiming(at: number): OpeningTimingInput {
  return { attention: "idle", lastOwnerActivityAt: at - HOUR };
}

function makeRig(t: TestContext) {
  const env = newStore(t, { clock: fixedClock(FI) });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const controls = new ControlBook(env.store, { now: env.now });
  const adapter = new LocalSourceAdapter({ candidates: [candidate()], pages: [page()] });
  const provider: ResearchSourceProvider = (context: ResearchSourceContext) => ({
    async check(plan, stepSignal) {
      const policy = new SourcePolicy({
        subject: plan.subject, grantRevision: plan.grantRevision, grantTarget: context.grantTarget,
        allowedTerms: context.plan.terms, allowedSourceTypes: context.plan.sourceTypes,
        allowedOrigins: context.plan.origins, allowedSourceIds: context.plan.sourceIds,
        allowedTargets: context.plan.targets.map((target) => target.canonicalUrl),
        readWindow: context.plan.readWindow, applicableWindow: context.plan.applicableWindow,
        evaluateGrant: controlBookGrant(controls), now: env.now,
      });
      const runtime = new SourceRuntime({
        adapter, policy, meter: budgetSourceMeter(env.store, {}), now: env.now, jobId: context.invocationId,
      });
      return runtime.check(plan as unknown as SourceCheckPlan, stepSignal);
    },
  });
  const research = new ResearchBook(env.store, { now: env.now, controls, sources: provider });
  const rules: Partial<OpeningRules> = {
    timeZone: "Asia/Shanghai", quietStart: 0, quietEnd: 0, idleMs: 0, intervalMs: 0,
    proposalTtlMs: 5 * 60_000,
  };
  const openings = new OpeningBook({
    store: env.store, now: env.now, controls, rules, experienceMode: "disabled", research,
  });
  const host = new SyntheticHost({ now: env.now, probe: "unknown", messageIds: false });
  const model: Model = async (prompt, promptSignal) => {
    promptSignal.throwIfAborted();
    if (!prompt.startsWith("LULU_PUBLISH_VERIFY")) throw Error("unexpected model prompt");
    return { grounded: true };
  };
  let recheckSeq = 0;
  const recheck = async (request: PublicationRecheckRequest, publishSignal: AbortSignal) => {
    recheckSeq += 1;
    const jobId = "f-cross-" + recheckSeq;
    const policy = new SourcePolicy({
      subject: "Q-alpha", grantRevision: "g1", allowedTerms: [TERM], allowedSourceTypes: ["page"],
      allowedOrigins: [ORIGIN], allowedSourceIds: [SOURCE_ID], allowedTargets: [URL_A],
      grantTarget: request.target, evaluateGrant: controlBookGrant(controls), now: env.now,
    });
    const runtime = new SourceRuntime({
      adapter, policy, meter: budgetSourceMeter(env.store, { jobId }), now: env.now, jobId,
    });
    return prePublicationRecheck(runtime)(request.known, publishSignal, {
      roundId: request.roundId, requiredQuotes: request.requiredQuotes,
    });
  };
  const publisher = new PublicationBook({
    store: env.store, now: env.now, openings, controls, host, model, recheck,
    resolveSource: researchSourceResolver(env.store),
    requiredQuotes: () => ({ [SOURCE_ID]: [CLAIM] }),
    timing: () => idleTiming(env.clock.at),
    externalDelivery: "closed",
    budget: { timeZone: "Asia/Shanghai" },
    owner: { senderId: "owner-dm", channel: "openclaw-weixin", accountId: "bot" },
    ruleVersion: "c11@1.0",
  });
  const grant = (target: string, purpose: "opening" | "research") => {
    const result = controls.grant({
      target, purpose, evidence: { eventId: "grant:" + target + ":" + purpose, quote: "授权 " + target + " " + purpose },
      expiresAt: env.clock.at + 30 * DAY,
    });
    assert.equal(result.result, "applied", JSON.stringify(result));
  };
  const watch = (target: string) => {
    const text = "关注 " + target + " 的 research 用途";
    const result = controls.observe({
      sourceNamespace: "pet", sourceMessageId: "watch:" + target + ":research",
      contentFingerprint: "fp:" + target + ":research", receivedAt: env.clock.at, text,
      incidentId: "inc:watch:" + target + ":research",
      controls: [{ kind: "watch", target, purpose: "research", quote: text }],
      catalog: { targets: [{ id: target, label: target }], globalTargets: [], newSlots: [] },
    });
    assert.equal(result.results[0]?.result, "applied", JSON.stringify(result));
  };
  const start = async () => {
    grant("Q-alpha", "research");
    grant("Q-alpha", "opening");
    watch("Q-alpha");
    const registered = research.registerQuestion({
      questionId: "Q-alpha", subjectKind: "owner_watch", subjectRef: "Q-alpha",
      hypothesis: "Project Alpha 2.1 is publicly described as stable", importance: 0.5,
      singleSourceOk: true, claims: [{ claimRef: "c1", text: CLAIM }],
      sourcePlan: { terms: [TERM], origins: [ORIGIN], sourceIds: [SOURCE_ID], domain: DOMAIN },
    });
    assert.equal(registered.outcome, "applied", JSON.stringify(registered));
    const cycle = await research.cycle();
    assert.equal(cycle.wake, "processed", JSON.stringify(cycle));
    assert.equal(research.claims("Q-alpha")[0]?.status, "support");
    const imported = openings.importResearchFindings();
    assert.equal(imported.imported, 1, JSON.stringify(imported));
    const compared = await openings.compare({
      now: env.clock.at, timing: idleTiming(env.clock.at), route: { routeRef: ROUTE },
      model: (view) => {
        const chosen = view.candidates[0]?.candidateId;
        return chosen ? { action: "say", candidateId: chosen, text: "公开项目甲 2.1 已稳定。" } : { action: "skip" };
      },
    });
    assert.equal(compared.outcome, "say", JSON.stringify(compared));
    return compared.proposal!;
  };
  return {
    env, controls, adapter, research, openings, host, publisher, start,
    budget: () => env.store.transaction((tx) => usage(tx, {}, { timeZone: "Asia/Shanghai" })),
  };
}

test("F cross-layer E1: W11 recheck discards an old W08 finding when official duty is revoked and updates the claim/finding/evidence", async (t) => {
  const rig = makeRig(t);
  const proposal = await rig.start();
  const oldFinding = rig.research.findings("Q-alpha", { currentOnly: true })[0]!;
  assert.match(oldFinding.summary, /c1 support: Project Alpha 2\.1 is stable/);
  assert.equal(rig.research.evidence("Q-alpha", { currentOnly: true }).length, 1);
  assert.equal(rig.research.claims("Q-alpha")[0]?.status, "support");

  rig.adapter.setPage(URL_A, page({ roleScope: [] }));
  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "discarded", JSON.stringify(result));
  assert.equal(result.reason, "recheck:source_qualification_changed");
  assert.equal(result.reads, 1);
  assert.equal(result.hostCalls, 0);
  assert.equal(result.verifyModelCalls, 0);
  assert.equal(rig.host.state.calls.length, 0);
  assert.equal(rig.env.store.attempts().length, 0);
  assert.equal(rig.budget().byMeter.opening_attempt.used, 0);

  // W11's fresh record was applied to W08: the old affirmative finding and
  // evidence are recomputed/revoked rather than left current for reuse.
  const claim = rig.research.claims("Q-alpha")[0]!;
  assert.equal(claim.status, "unknown");
  assert.deepEqual([...claim.independentFamilies], []);
  const finding = rig.research.findings("Q-alpha", { currentOnly: true })[0]!;
  assert.match(finding.summary, /c1 unknown: Project Alpha 2\.1 is stable/);
  assert.equal(finding.summary.includes("c1 support:"), false);
  assert.notEqual(finding.version, oldFinding.version);
  assert.equal(rig.research.evidence("Q-alpha", { currentOnly: true }).length, 0);
  const link = rig.research.evidence("Q-alpha")[0]!;
  assert.equal(link.independent, false);
  assert.equal(link.roleApplicable, false);
  assert.equal(link.evidenceId, null);
  const stored = JSON.parse(String((rig.env.store.db.prepare(
    "SELECT record_json FROM research_document WHERE question_id = 'Q-alpha' AND state = 'current'",
  ).get() as { record_json: string }).record_json)) as { roleScope: string[] };
  assert.deepEqual(stored.roleScope, []);
});

test("F cross-layer E1 positive control: an unchanged source quotation publishes once and W08 stays current", async (t) => {
  const rig = makeRig(t);
  const proposal = await rig.start();
  const before = rig.research.findings("Q-alpha", { currentOnly: true })[0]!;
  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "published", JSON.stringify(result));
  assert.equal(result.reads, 1);
  assert.equal(result.hostCalls, 1);
  assert.equal(result.verifyModelCalls, 1);
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.env.store.attempts().length, 1);
  assert.equal(rig.budget().byMeter.opening_attempt.used, 1);
  assert.equal(rig.research.claims("Q-alpha")[0]?.status, "support");
  assert.equal(rig.research.findings("Q-alpha", { currentOnly: true })[0]?.version, before.version);
  assert.equal(rig.research.evidence("Q-alpha", { currentOnly: true }).length, 1);
});
