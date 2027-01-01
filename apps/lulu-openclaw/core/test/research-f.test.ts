// L10-0101-F step 2 (W08): a rechecked source whose qualification changed
// must recompute affected claims, findings and evidence instead of reusing
// the old affirmative support. Synthetic local pages and fixed clocks only.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, LayerStore, ResearchBook,
  type ResearchRules, type ResearchSourceContext, type ResearchSourceProvider, type ResearchSourceRecord,
} from "../index.ts";
import { ensureBudget } from "../budget/index.ts";
import {
  LocalSourceAdapter, SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant,
  type LocalCandidateFixture, type LocalPageFixture, type SourceCheckPlan, type SourceAdapterReadRequest,
} from "../../src/sources/index.ts";
import { fixedClock, newStore } from "./store-support.ts";

const HOUR = 3_600_000;
const DAY = 86_400_000;
const FI = Date.parse("2027-01-04T02:00:00Z");
const ALPHA = "https://alpha.example.org";
const BETA = "https://beta.example.org";
const TERM = "project-alpha release";
const DOMAIN = "project-alpha-release";
const URL_A = ALPHA + "/release/1";
const URL_B = BETA + "/release/2";
const CLAIM = "Project Alpha 2.1 is stable";
const OTHER_CLAIM = "Project Alpha uses a new signer";
const signal = new AbortController().signal;

function html(paragraphs: readonly string[]): string {
  return '<!doctype html><html><head><title>Project Alpha fixture</title></head><body><article>'
    + paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("")
    + "</article></body></html>";
}

function page(url: string, overrides: Partial<LocalPageFixture> = {}): LocalPageFixture {
  return {
    canonicalUrl: url, sourceId: "source-alpha", publisher: "Alpha News", role: "official",
    roleScope: [DOMAIN], lineage: "original", originFamily: "fam-alpha", originalUrl: null,
    sourceType: "page", publishedAt: FI - HOUR, applicableAt: FI - HOUR, parserVersion: "f-parser-v1",
    html: html([CLAIM, "Complete synthetic release note paragraph two."]),
    claims: [{ id: "c1", text: CLAIM, quote: CLAIM }],
    ...overrides,
  };
}

function candidate(url: string, overrides: Partial<LocalCandidateFixture> = {}): LocalCandidateFixture {
  return {
    canonicalUrl: url, sourceId: "source-alpha", publisher: "Alpha News", role: "official",
    roleScope: [DOMAIN], lineage: "original", originFamily: "fam-alpha", sourceType: "page",
    publishedAt: FI - HOUR, applicableAt: FI - HOUR, matchTerms: [TERM], ...overrides,
  };
}

function addGrant(controls: ControlBook, now: () => number, target: string) {
  const result = controls.grant({
    target, purpose: "research", evidence: { eventId: "grant:" + target + ":research", quote: "授权 " + target + " research" },
    expiresAt: now() + 45 * DAY,
  });
  assert.equal(result.result, "applied", JSON.stringify(result));
}

function addWatch(controls: ControlBook, now: () => number, target: string) {
  const text = "关注 " + target + " 的 research 用途";
  const result = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "watch:" + target + ":research",
    contentFingerprint: "fp:" + target + ":research", receivedAt: now(), text,
    incidentId: "inc:watch:" + target + ":research",
    controls: [{ kind: "watch", target, purpose: "research", quote: text }],
    catalog: { targets: [{ id: target, label: target }], globalTargets: [], newSlots: [] },
  });
  assert.equal(result.results[0]?.result, "applied", JSON.stringify(result));
}

function makeRig(t: TestContext, options: {
  adapter: LocalSourceAdapter;
  rules?: Partial<ResearchRules>;
  recheckPlan?: (plan: SourceCheckPlan, saved: { records: Map<string, ResearchSourceRecord> }) => SourceCheckPlan | null;
}) {
  const env = newStore(t, { clock: fixedClock(FI) });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const controls = new ControlBook(env.store, { now: env.now });
  const saved: { records: Map<string, ResearchSourceRecord> } = { records: new Map() };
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
        adapter: options.adapter, policy, meter: budgetSourceMeter(env.store, {}), now: env.now,
        jobId: context.invocationId,
      });
      const injected = options.recheckPlan?.(plan as unknown as SourceCheckPlan, saved) ?? null;
      if (injected) return runtime.check(injected, stepSignal);
      const group = await runtime.check(plan as unknown as SourceCheckPlan, stepSignal);
      for (const entry of group.items) {
        if (entry.state === "found" && entry.record && entry.canonicalUrl) {
          saved.records.set(entry.canonicalUrl, entry.record as ResearchSourceRecord);
        }
      }
      return group;
    },
  });
  const book = new ResearchBook(env.store, {
    now: env.now, controls, sources: provider, rules: options.rules,
  });
  return { ...env, controls, book, saved };
}

function register(book: ResearchBook, singleSourceOk = true, domain = DOMAIN) {
  const registered = book.registerQuestion({
    questionId: "Q-alpha", subjectKind: "owner_watch", subjectRef: "Q-alpha",
    hypothesis: "Project Alpha 2.1 is publicly described as stable", importance: 0.5,
    singleSourceOk,
    claims: [{ claimRef: "c1", text: CLAIM }, { claimRef: "c2", text: OTHER_CLAIM }],
    sourcePlan: { terms: [TERM], origins: [ALPHA, BETA], sourceIds: ["source-alpha", "source-beta"], domain },
  });
  assert.equal(registered.outcome, "applied", JSON.stringify(registered));
}

function count(store: LayerStore, sql: string): number {
  return Number((store.db.prepare(sql).get() as { n: number }).n);
}

test("F W08 recheck: revoked official duty at re-read recomputes support to non-assertive, revokes old evidence and does not reuse the old finding", async (t) => {
  const adapter = new LocalSourceAdapter({
    candidates: [candidate(URL_A)],
    pages: [page(URL_A)],
  });
  const rig = makeRig(t, {
    adapter,
    rules: { maxReadsPerRound: 2, searchRefreshMs: DAY },
    recheckPlan: (plan, saved) => {
      const known = saved.records.get(URL_A);
      if (!known || known.roleScope.length === 0) return null;
      return {
        questionId: plan.questionId, roundId: plan.roundId, subject: plan.subject,
        grantRevision: plan.grantRevision,
        targets: [{ canonicalUrl: URL_A, sourceType: "page", sourceId: "source-alpha", known }],
      } as unknown as SourceCheckPlan;
    },
  });
  rig.controls && addGrant(rig.controls, rig.now, "Q-alpha");
  addWatch(rig.controls, rig.now, "Q-alpha");
  register(rig.book);
  const first = await rig.book.cycle();
  assert.equal(first.wake, "processed", JSON.stringify(first));
  assert.equal(rig.book.claims("Q-alpha").find((claim) => claim.claimRef === "c1")?.status, "support");
  assert.equal(rig.book.claims("Q-alpha").find((claim) => claim.claimRef === "c2")?.status, "unknown");
  const oldFinding = rig.book.findings("Q-alpha", { currentOnly: true })[0]!;
  assert.match(oldFinding.summary, /c1 support: Project Alpha 2\.1 is stable/);
  const oldEvidence = rig.book.evidence("Q-alpha", { currentOnly: true });
  assert.equal(oldEvidence.length, 1);
  assert.equal(oldEvidence[0]!.role, "official");
  assert.equal(oldEvidence[0]!.independent, true);

  // Same id/url/params/body now reports an official role with no applicable
  // duty and then re-reads through the W08 pending target as a known record.
  adapter.setPage(URL_A, page(URL_A, { roleScope: [] }));
  rig.clock.at += DAY;
  const second = await rig.book.cycle();
  assert.equal(second.wake, "processed", JSON.stringify(second));

  const claim = rig.book.claims("Q-alpha").find((entry) => entry.claimRef === "c1")!;
  assert.equal(claim.status, "unknown", "the revoked official duty no longer supports the affirmative claim");
  assert.deepEqual([...claim.independentFamilies], []);
  const finding = rig.book.findings("Q-alpha", { currentOnly: true })[0]!;
  assert.match(finding.summary, /c1 unknown: Project Alpha 2\.1 is stable/);
  assert.equal(finding.summary.includes("c1 support:"), false);
  assert.notEqual(finding.version, oldFinding.version, "the finding is recomputed, not reused");
  assert.equal(rig.book.evidence("Q-alpha", { currentOnly: true }).length, 0, "old evidence is revoked");
  const allLinks = rig.book.evidence("Q-alpha");
  assert.equal(allLinks.length, 1);
  assert.equal(allLinks[0]!.independent, false);
  assert.equal(allLinks[0]!.roleApplicable, false);
  assert.equal(allLinks[0]!.evidenceId, null);
  assert.equal(allLinks[0]!.state, "current");
  // The research document now carries the fresh qualification, not the old one.
  const stored = JSON.parse(String((rig.store.db.prepare(
    "SELECT record_json FROM research_document WHERE question_id = 'Q-alpha' AND state = 'current'",
  ).get() as { record_json: string }).record_json)) as { roleScope: string[]; version: string };
  assert.deepEqual(stored.roleScope, []);
  assert.equal(stored.version, oldEvidence[0]!.version, "the substantive version stayed identical");
  assert.equal(count(rig.store, "SELECT count(*) AS n FROM research_document WHERE state = 'current'"), 1);
});

test("F W08 recheck: unknown provenance after the same body revokes independence; another independent family still recomputes the claim", async (t) => {
  const adapter = new LocalSourceAdapter({
    candidates: [candidate(URL_A), candidate(URL_B, {
      sourceId: "source-beta", publisher: "Beta News", role: "publisher", roleScope: [], originFamily: "fam-beta",
    })],
    pages: [
      page(URL_A),
      page(URL_B, {
        sourceId: "source-beta", publisher: "Beta News", role: "publisher", roleScope: [],
        originFamily: "fam-beta", claims: [{ id: "c1", text: CLAIM, quote: CLAIM }],
        html: html([CLAIM, "Independent second source body."]),
      }),
    ],
  });
  const rig = makeRig(t, {
    adapter,
    rules: { maxReadsPerRound: 4, searchRefreshMs: DAY },
    recheckPlan: (plan, saved) => {
      const known = saved.records.get(URL_A);
      if (!known || known.originFamily === null) return null;
      return {
        questionId: plan.questionId, roundId: plan.roundId, subject: plan.subject,
        grantRevision: plan.grantRevision,
        targets: [{ canonicalUrl: URL_A, sourceType: "page", sourceId: "source-alpha", known }],
      } as unknown as SourceCheckPlan;
    },
  });
  addGrant(rig.controls, rig.now, "Q-alpha");
  addWatch(rig.controls, rig.now, "Q-alpha");
  register(rig.book, false);
  await rig.book.cycle();
  const initial = rig.book.claims("Q-alpha").find((entry) => entry.claimRef === "c1")!;
  assert.equal(initial.status, "support");
  assert.deepEqual([...initial.independentFamilies].sort(), ["fam-alpha", "fam-beta"]);
  assert.equal(rig.book.evidence("Q-alpha", { currentOnly: true }).length, 2);

  adapter.setPage(URL_A, page(URL_A, { originFamily: null, lineage: "unknown" }));
  rig.clock.at += DAY;
  await rig.book.cycle();
  const claim = rig.book.claims("Q-alpha").find((entry) => entry.claimRef === "c1")!;
  assert.equal(claim.status, "partial", "only the independent remaining family supports the claim");
  assert.deepEqual([...claim.independentFamilies], ["fam-beta"]);
  const evidence = rig.book.evidence("Q-alpha", { currentOnly: true });
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0]!.canonicalUrl, URL_B);
  const revoked = rig.book.evidence("Q-alpha").find((entry) => entry.canonicalUrl === URL_A)!;
  assert.equal(revoked.independent, false);
  assert.equal(revoked.originFamily, null);
  assert.equal(revoked.lineage, "unknown");
  assert.equal(revoked.evidenceId, null);
});

test("F W08/P06.a: an official source outside its duty domain adds no vote even when the body and metadata are otherwise valid", async (t) => {
  const adapter = new LocalSourceAdapter({ candidates: [candidate(URL_A)], pages: [page(URL_A)] });
  const rig = makeRig(t, { adapter, rules: { maxReadsPerRound: 2 } });
  addGrant(rig.controls, rig.now, "Q-alpha");
  addWatch(rig.controls, rig.now, "Q-alpha");
  register(rig.book, true, "project-alpha-unrelated");
  await rig.book.cycle();
  const claim = rig.book.claims("Q-alpha").find((entry) => entry.claimRef === "c1")!;
  assert.equal(claim.status, "unknown", "official duty is scoped and gives no cross-domain support");
  assert.deepEqual([...claim.independentFamilies], []);
  assert.equal(rig.book.evidence("Q-alpha", { currentOnly: true }).length, 0);
  const link = rig.book.evidence("Q-alpha")[0]!;
  assert.equal(link.independent, false);
  assert.equal(link.roleApplicable, false);
  assert.equal(link.evidenceId, null);
});
