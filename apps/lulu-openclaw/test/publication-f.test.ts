// L10-0101-F step 2 (W11): pre-publication recheck must not reuse a stale
// source qualification even when the body version is unchanged. Synthetic
// pages, fixed clock, scripted model and fake host only; no real channels.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, OpeningBook,
  type OpeningCandidateRecord, type OpeningCompareResult, type OpeningRules, type OpeningTimingInput,
} from "../core/index.ts";
import { ensureBudget, usage } from "../core/budget/index.ts";
import { fixedClock, newStore } from "../core/test/store-support.ts";
import {
  LocalSourceAdapter, SourcePolicy, SourceRuntime, budgetSourceMeter, controlBookGrant, normalizeSourceArticle,
  type LocalPageFixture, type SourceRecord, type SourceRecheckResult,
} from "../src/sources/index.ts";
import { prePublicationRecheck } from "../src/research.ts";
import { PublicationBook, SyntheticHost, type PublicationRecheckRequest } from "../src/publication/index.ts";
import type { Model } from "../src/model.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FI = Date.parse("2027-01-04T02:00:00Z");
const ORIGIN = "https://alpha.example.org";
const URL_B = ORIGIN + "/release/1";
const SOURCE_ID = "source-b";
const QUOTE = "Project Alpha 2.1 is stable";
const DOMAIN = "project-alpha-release";
const ROUTE = "route-weixin-1";
const BODY = [
  "Project Alpha 2.1 is stable",
  "Complete synthetic source body with an unchanged second paragraph.",
] as const;

function html(paragraphs: readonly string[]): string {
  return '<!doctype html><html><head><title>Alpha fixture</title></head><body><article>'
    + paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("")
    + "</article></body></html>";
}

function page(overrides: Partial<LocalPageFixture> = {}): LocalPageFixture {
  return {
    canonicalUrl: URL_B, sourceId: SOURCE_ID, publisher: "Alpha News", role: "official",
    roleScope: [DOMAIN], lineage: "original", originFamily: "fam-alpha", originalUrl: null,
    sourceType: "page", publishedAt: FI - HOUR, applicableAt: FI - HOUR, parserVersion: "f-parser-v1",
    html: html(BODY), claims: [{ id: "c1", text: QUOTE, quote: QUOTE }], ...overrides,
  };
}

function recordFrom(source: LocalPageFixture, fetchedAt: number): SourceRecord {
  return normalizeSourceArticle({
    canonicalUrl: source.canonicalUrl!, sourceId: source.sourceId, publisher: source.publisher, role: source.role,
    roleScope: source.roleScope, originFamily: source.originFamily, lineage: source.lineage,
    originalUrl: source.originalUrl, sourceType: source.sourceType, publishedAt: source.publishedAt,
    applicableAt: source.applicableAt, parserVersion: source.parserVersion, html: source.html,
    claims: source.claims, laterResults: source.laterResults,
  }, { fetchedAt, parserVersion: source.parserVersion ?? "f-parser-v1", sourceType: source.sourceType ?? "page" });
}

function idleTiming(at: number): OpeningTimingInput {
  return { attention: "idle", lastOwnerActivityAt: at - HOUR };
}

function makeRig(t: TestContext) {
  const env = newStore(t, { clock: fixedClock(FI) });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const controls = new ControlBook(env.store, { now: env.now });
  const rules: Partial<OpeningRules> = {
    timeZone: "Asia/Shanghai", quietStart: 0, quietEnd: 0, idleMs: 0, intervalMs: 0,
    proposalTtlMs: 5 * 60_000,
  };
  const book = new OpeningBook({ store: env.store, now: env.now, controls, rules, experienceMode: "disabled" });
  const sourceV1 = page();
  const known = recordFrom(sourceV1, FI - 1000);
  const adapter = new LocalSourceAdapter({ pages: [sourceV1] });
  const knownById = new Map<string, SourceRecord>([[SOURCE_ID, known]]);
  let recheckSeq = 0;
  const runtimeRecheck = async (
    request: PublicationRecheckRequest, signal: AbortSignal,
  ): Promise<SourceRecheckResult> => {
    recheckSeq += 1;
    const jobId = "f-publication-" + recheckSeq;
    const policy = new SourcePolicy({
      subject: "Q", grantRevision: "g1", allowedTerms: ["project-alpha"], allowedSourceTypes: ["page"],
      allowedOrigins: [ORIGIN], allowedSourceIds: [SOURCE_ID], allowedTargets: [URL_B],
      grantTarget: request.target, evaluateGrant: controlBookGrant(controls), now: env.now,
    });
    const runtime = new SourceRuntime({
      adapter, policy, meter: budgetSourceMeter(env.store, { jobId }), now: env.now, jobId,
    });
    return prePublicationRecheck(runtime)(request.known, signal, {
      roundId: request.roundId, requiredQuotes: request.requiredQuotes,
    });
  };
  const host = new SyntheticHost({ now: env.now, probe: "unknown", messageIds: false });
  let modelCalls = 0;
  const model: Model = async (prompt, signal) => {
    signal.throwIfAborted();
    if (!prompt.startsWith("LULU_PUBLISH_VERIFY")) throw Error("unexpected model prompt");
    modelCalls += 1;
    return { grounded: true };
  };
  const build = (
    recheck: (request: PublicationRecheckRequest, signal: AbortSignal) => Promise<SourceRecheckResult>,
    resolved: ReadonlyMap<string, SourceRecord> = knownById,
  ) => new PublicationBook({
    store: env.store, now: env.now, openings: book, controls, host, model,
    recheck, resolveSource: (read) => resolved.get(read.sourceId),
    requiredQuotes: () => ({ [SOURCE_ID]: [QUOTE] }),
    timing: () => idleTiming(env.clock.at),
    externalDelivery: "closed",
    budget: { timeZone: "Asia/Shanghai" },
    owner: { senderId: "owner-dm", channel: "openclaw-weixin", accountId: "bot" },
    ruleVersion: "c11@1.0",
  });
  const publisher = build(runtimeRecheck);
  const budget = () => env.store.transaction((tx) => usage(tx, {}, { timeZone: "Asia/Shanghai" }));
  const grant = (target: string, purpose: "opening" | "research", expiresAt = env.clock.at + 30 * DAY) => {
    const result = controls.grant({
      target, purpose, evidence: { eventId: "grant:" + target + ":" + purpose, quote: "授权 " + target },
      expiresAt,
    });
    assert.equal(result.result, "applied", JSON.stringify(result));
  };
  const register = (id: string): { candidate: OpeningCandidateRecord; evidenceId: string } => {
    const at = env.clock.at;
    const target = "T:" + id;
    grant(target, "opening");
    grant(target, "research");
    const evidence = env.store.transaction((tx) => {
      const result = tx.recordContribution({
        rootType: "synthetic_source", rootId: "ev:" + id, rootVersion: "v1", purpose: "opening",
        subjectId: "owner", factId: "fact:" + id, occurredAt: at, expiresAt: at + 30 * DAY,
      });
      assert.equal(result.outcome, "applied", JSON.stringify(result));
      return result.evidence!;
    });
    const registered = book.registerCandidate({
      contentEventId: "ce:" + id, version: "v1", origin: "owner_update", target,
      contentKey: "ck:" + id, classId: "owner_update", factual: true,
      validUntil: at + 5 * DAY,
      sourceVersions: { [SOURCE_ID]: known.version },
      supportGroups: [[{ kind: "evidence", id: evidence.id, revision: evidence.revision }]],
      requiredGrants: [{ target, purpose: "opening" }],
      requiredReads: [{ sourceId: SOURCE_ID, version: known.version }],
      title: "标题 " + id, body: "内容 " + id,
    });
    assert.equal(registered.outcome, "applied", JSON.stringify(registered));
    return { candidate: registered.candidate!, evidenceId: evidence.id };
  };
  const propose = async (text: string): Promise<NonNullable<OpeningCompareResult["proposal"]>> => {
    const compared = await book.compare({
      now: env.clock.at, timing: idleTiming(env.clock.at), route: { routeRef: ROUTE },
      model: (view) => {
        const chosen = view.candidates[0]?.candidateId;
        return chosen ? { action: "say", candidateId: chosen, text } : { action: "skip" };
      },
    });
    assert.equal(compared.outcome, "say", JSON.stringify(compared));
    return compared.proposal!;
  };
  return {
    env, controls, book, adapter, host, known, knownById, budget, grant, register, propose, build,
    publisher, modelCalls: () => modelCalls, page, recordFrom,
  };
}

test("F W11 IR-03.b: unchanged body with changed publisher, revoked official duty or unknown provenance never reaches verify/host", async (t) => {
  const variants: { name: string; overrides: Partial<LocalPageFixture> }[] = [
    { name: "publisher", overrides: { publisher: "Beta News" } },
    { name: "official duty revoked", overrides: { roleScope: [] } },
    { name: "official role changed to ordinary", overrides: { role: "publisher", roleScope: [] } },
    { name: "unknown provenance", overrides: { originFamily: null, lineage: "unknown" } },
  ];
  for (const variant of variants) {
    const rig = makeRig(t);
    rig.register("b");
    const proposal = await rig.propose("公开项目甲 2.1 已稳定。");
    assert.equal(proposal.snapshot.candidate.sourceVersions[SOURCE_ID], rig.known.version);
    rig.adapter.setPage(URL_B, rig.page(variant.overrides));
    const result = await rig.publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "discarded", variant.name + ": " + JSON.stringify(result));
    assert.match(result.reason ?? "", /^recheck:source_qualification_changed$/u, variant.name + ": " + result.reason);
    assert.equal(result.reads, 1, variant.name + ": one authoritative re-read");
    assert.equal(result.hostCalls, 0, variant.name + ": no host handoff");
    assert.equal(result.verifyModelCalls, 0, variant.name + ": no wording verify on stale qualification");
    assert.equal(rig.env.store.attempts().length, 0, variant.name + ": no attempt/placeholder");
    assert.equal(rig.host.state.calls.length, 0);
    assert.equal(rig.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "withdrawn");
    assert.equal(rig.budget().byMeter.opening_attempt.used, 0);
    assert.equal(rig.budget().byMeter.external_read.used, 1);
    assert.equal(rig.budget().byMeter.opening_model.used, 1, variant.name + ": only W10 comparison spent");
  }
});

test("F W11 positive control: an unchanged source with the same qualification still publishes once and cites the verified version", async (t) => {
  const rig = makeRig(t);
  rig.register("b");
  const proposal = await rig.propose("公开项目甲 2.1 已稳定。");
  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "published", JSON.stringify(result));
  assert.equal(result.hostCalls, 1);
  assert.equal(result.reads, 1);
  assert.equal(result.verifyModelCalls, 1);
  assert.equal(rig.host.state.calls.length, 1);
  assert.equal(rig.budget().byMeter.opening_attempt.used, 1);
  assert.equal(rig.env.store.attempts().length, 1);
  assert.equal(rig.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "consumed");
});

test("F W11 defense in depth: even a recheck callback claiming verified is rejected when the fresh record changed qualification or lacks identity evidence", async (t) => {
  const cases: { name: string; fresh: (known: SourceRecord, source: LocalPageFixture, fetchedAt: number) => SourceRecord; reason: RegExp }[] = [
    {
      name: "publisher changed",
      fresh: (known, source, fetchedAt) => recordFrom({ ...source, publisher: "Beta News" }, fetchedAt),
      reason: /^recheck:source_qualification_changed$/u,
    },
    {
      name: "official duty revoked",
      fresh: (known, source, fetchedAt) => recordFrom({ ...source, roleScope: [] }, fetchedAt),
      reason: /^recheck:source_qualification_changed$/u,
    },
    {
      name: "unknown provenance",
      fresh: (known, source, fetchedAt) => recordFrom({ ...source, originFamily: null, lineage: "unknown" }, fetchedAt),
      reason: /^recheck:source_qualification_changed$/u,
    },
    {
      name: "missing identity evidence",
      fresh: (known, source, fetchedAt) => recordFrom({
        ...source, publisher: undefined, role: undefined, roleScope: undefined, lineage: undefined, originFamily: undefined,
      }, fetchedAt),
      reason: /^recheck:source_qualification_changed$/u,
    },
  ];
  for (const entry of cases) {
    const rig = makeRig(t);
    rig.register("b");
    const proposal = await rig.propose("公开项目甲 2.1 已稳定。");
    const fresh = entry.fresh(rig.known, rig.page(), FI);
    assert.equal(fresh.version, rig.known.version, entry.name + ": body version identical");
    const publisher = rig.build(async (request) => ({
      state: "unchanged", decision: "verified", usable: true, invalidatesDraft: false,
      record: fresh, reason: null, canonicalUrl: request.known.canonicalUrl,
      sourceId: fresh.sourceId, originFamily: fresh.originFamily,
      previousVersion: request.known.version, verifiedVersion: fresh.version,
      cursor: null, gap: null, budgetRefs: [],
    }));
    const result = await publisher.publish(proposal.proposalId);
    assert.equal(result.outcome, "discarded", entry.name + ": " + JSON.stringify(result));
    assert.match(result.reason ?? "", entry.reason, entry.name + ": " + result.reason);
    assert.equal(result.hostCalls, 0, entry.name);
    assert.equal(result.verifyModelCalls, 0, entry.name);
    assert.equal(rig.host.state.calls.length, 0, entry.name);
    assert.equal(rig.env.store.attempts().length, 0, entry.name);
    assert.equal(rig.budget().byMeter.opening_attempt.used, 0, entry.name);
  }
});

test("F W11 identity gate: a verification result whose fresh record itself has no verified identity is rejected even when old and new match", async (t) => {
  const rig = makeRig(t);
  rig.register("b");
  const proposal = await rig.propose("公开项目甲 2.1 已稳定。");
  const missing = rig.recordFrom({
    ...rig.page(), publisher: undefined, role: undefined, roleScope: undefined, lineage: undefined, originFamily: undefined,
  }, FI);
  const resolved = new Map<string, SourceRecord>([[SOURCE_ID, missing]]);
  const publisher = rig.build(async (request) => ({
    state: "unchanged", decision: "verified", usable: true, invalidatesDraft: false,
    record: missing, reason: null, canonicalUrl: request.known.canonicalUrl,
    sourceId: missing.sourceId, originFamily: missing.originFamily,
    previousVersion: request.known.version, verifiedVersion: missing.version,
    cursor: null, gap: null, budgetRefs: [],
  }), resolved);
  const result = await publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "discarded", JSON.stringify(result));
  assert.equal(result.reason, "recheck:source_identity_missing");
  assert.equal(result.hostCalls, 0);
  assert.equal(result.verifyModelCalls, 0);
  assert.equal(rig.env.store.attempts().length, 0);
});
