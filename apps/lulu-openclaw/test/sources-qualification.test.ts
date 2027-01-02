// W07 source qualification recheck (synthetic local pages and metadata only).
import assert from "node:assert/strict";
import test from "node:test";
import {
  LocalSourceAdapter, SourcePolicy, SourceRuntime, compareSourceVersions, noopSourceMeter,
  normalizeSourceArticle, summarizeIndependence,
  type LocalCandidateFixture, type LocalPageFixture, type RawSourceArticle, type SourceAdapter,
  type SourceCheckPlan, type SourceRecord,
} from "../src/sources/index.ts";

const HOUR = 3_600_000;
const NOW = Date.parse("2027-01-04T02:00:00Z");
const ORIGIN = "https://alpha.example.org";
const URL_MAIN = ORIGIN + "/release/1";
const CLAIM = "Project Alpha 2.1 is stable";
const QUOTE = "Project Alpha 2.1 is stable";
const TERM = "project-alpha release";
const signal = new AbortController().signal;

function html(paragraphs: readonly string[]): string {
  return '<!doctype html><html><head><title>Alpha fixture</title></head><body><article>'
    + paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("")
    + "</article></body></html>";
}

function page(overrides: Partial<LocalPageFixture> = {}): LocalPageFixture {
  return {
    canonicalUrl: URL_MAIN, sourceId: "source-alpha", publisher: "Alpha News",
    role: "official", roleScope: ["project-alpha-release"], lineage: "original",
    originFamily: "fam-alpha", originalUrl: null, sourceType: "page",
    publishedAt: NOW - HOUR, applicableAt: NOW - HOUR, parserVersion: "qual-parser-v1",
    html: html([CLAIM, "The complete synthetic release note keeps a stable second paragraph."]),
    claims: [{ id: "c1", text: CLAIM, quote: QUOTE }],
    ...overrides,
  };
}

function raw(overrides: Partial<RawSourceArticle> = {}): RawSourceArticle {
  const source = page();
  return {
    canonicalUrl: URL_MAIN, sourceId: "source-alpha", publisher: "Alpha News",
    role: "official", roleScope: ["project-alpha-release", "health"], lineage: "original",
    originFamily: "fam-alpha", originalUrl: ORIGIN + "/original/1", sourceType: "page",
    publishedAt: NOW - HOUR, applicableAt: NOW - HOUR, parserVersion: "qual-parser-v1",
    html: html([CLAIM, "The complete synthetic release note keeps a stable second paragraph."]),
    claims: [{ id: "c1", text: CLAIM, quote: QUOTE }],
    ...overrides,
  };
}

function policy(): SourcePolicy {
  return new SourcePolicy({
    subject: "Q-alpha", grantRevision: "g1", allowedTerms: [TERM], allowedSourceTypes: ["page"],
    allowedOrigins: [ORIGIN], allowedSourceIds: ["source-alpha"], allowedTargets: [URL_MAIN],
    now: () => NOW,
  });
}

function runtime(adapter: SourceAdapter): SourceRuntime {
  return new SourceRuntime({ adapter, policy: policy(), meter: noopSourceMeter, now: () => NOW, jobId: "w07-qual" });
}

async function knownRecord(adapter: LocalSourceAdapter): Promise<SourceRecord> {
  const item = await runtime(adapter).read({
    roundId: "r-known", canonicalUrl: URL_MAIN, sourceType: "page", sourceId: "source-alpha", provenance: "known",
  }, signal);
  assert.equal(item.state, "found", JSON.stringify(item));
  return item.record!;
}

function candidate(overrides: Partial<LocalCandidateFixture> = {}): LocalCandidateFixture {
  return {
    canonicalUrl: URL_MAIN, sourceId: "source-alpha", publisher: "Alpha News", role: "publisher",
    lineage: "original", originFamily: "fam-alpha", sourceType: "page",
    publishedAt: NOW - HOUR, applicableAt: NOW - HOUR, matchTerms: [TERM],
    ...overrides,
  };
}

test("W07 qualification: equal body with changed publisher, revoked duty or unknown provenance is not unchanged", async () => {
  const baseline = new LocalSourceAdapter({ pages: [page()] });
  const known = await knownRecord(baseline);
  assert.equal((await runtime(baseline).recheck({ known }, signal)).decision, "verified");

  const cases: { name: string; overrides: Partial<LocalPageFixture>; checkRecord?: (record: SourceRecord) => void }[] = [
    {
      name: "publisher", overrides: { publisher: "Beta News" },
      checkRecord: (record) => assert.equal(record.publisher, "Beta News"),
    },
    {
      name: "official duty revoked", overrides: { roleScope: [] },
      checkRecord: (record) => assert.deepEqual([...record.roleScope], []),
    },
    {
      name: "unknown provenance", overrides: { originFamily: null, lineage: "unknown" },
      checkRecord: (record) => {
        assert.equal(record.originFamily, null);
        assert.equal(record.lineage, "unknown");
      },
    },
  ];
  for (const entry of cases) {
    const fresh = await runtime(new LocalSourceAdapter({ pages: [page(entry.overrides)] }))
      .recheck({ known }, signal);
    assert.equal(fresh.decision, "changed", entry.name + ": " + JSON.stringify(fresh));
    assert.equal(fresh.usable, false, entry.name);
    assert.equal(fresh.invalidatesDraft, true, entry.name);
    assert.equal(fresh.reason, "source_qualification_changed", entry.name);
    assert.equal(fresh.record?.version, known.version, entry.name + ": the substantive body stayed equal");
    entry.checkRecord?.(fresh.record!);
  }
});

test("W07 qualification: missing publisher/role/family/lineage is never treated as the old verified source", async () => {
  const knownAdapter = new LocalSourceAdapter({
    pages: [page({ publisher: "source-alpha", role: "publisher", roleScope: [] })],
  });
  const known = await knownRecord(knownAdapter);
  assert.equal(known.role, "publisher");
  const missing = new LocalSourceAdapter({
    pages: [page({ publisher: undefined, role: undefined, roleScope: undefined, lineage: undefined, originFamily: undefined })],
  });
  const result = await runtime(missing).recheck({ known }, signal);
  assert.equal(result.decision, "changed", JSON.stringify(result));
  assert.equal(result.usable, false);
  assert.equal(result.invalidatesDraft, true);
  assert.equal(result.reason, "source_qualification_changed");
  assert.equal(result.record?.role, "unknown");
  assert.equal(result.record?.originFamily, null);
  assert.equal(result.record?.lineage, "unknown");
});

test("W07 qualification: role scope set order does not change the qualification", () => {
  const known = normalizeSourceArticle(raw({ roleScope: ["project-alpha-release", "health", "health"] }),
    { fetchedAt: NOW, parserVersion: "qual-parser-v1", sourceType: "page" });
  const reordered = normalizeSourceArticle(raw({ roleScope: ["Health", "project-alpha-release"] }),
    { fetchedAt: NOW, parserVersion: "qual-parser-v1", sourceType: "page" });
  assert.deepEqual(compareSourceVersions(known, reordered), { kind: "same" });
  const changed = normalizeSourceArticle(raw({ roleScope: ["project-alpha-release"] }),
    { fetchedAt: NOW, parserVersion: "qual-parser-v1", sourceType: "page" });
  assert.deepEqual(compareSourceVersions(known, changed),
    { kind: "changed", reason: "source_qualification_changed", missingQuotes: [] });
});

test("W07 qualification: source id, original address, lineage and source type are compared separately from the body", () => {
  const known = normalizeSourceArticle(raw(), { fetchedAt: NOW, parserVersion: "qual-parser-v1", sourceType: "page" });
  const cases: [string, Partial<RawSourceArticle>][] = [
    ["sourceId", { sourceId: "source-other" }],
    ["originalUrl", { originalUrl: ORIGIN + "/original/2" }],
    ["lineage", { lineage: "repost" }],
    ["role", { role: "publisher" }],
    ["originFamily", { originFamily: "fam-beta" }],
    ["sourceType", { sourceType: "paper" }],
  ];
  for (const [field, change] of cases) {
    const fresh = normalizeSourceArticle(raw(change), {
      fetchedAt: NOW, parserVersion: "qual-parser-v1", sourceType: change.sourceType ?? "page",
    });
    const compared = compareSourceVersions(known, fresh);
    assert.equal(compared.kind, "changed", field);
    if (compared.kind === "changed") {
      assert.equal(compared.reason, "source_qualification_changed", field);
      assert.deepEqual(compared.missingQuotes, [], field);
    }
    assert.equal(fresh.version, known.version, field + ": qualification fields do not alter the body version");
  }
});

test("W07 P06: missing identity verification is rejected by policy before any read; explicit false stays unverified", async () => {
  assert.equal(policy().verifyCandidate(candidate()).verified, false,
    "the policy itself does not assume a missing flag is verified");
  assert.equal(policy().verifyCandidate(candidate({ identityVerified: true })).verified, true);

  let reads = 0;
  const adapter: SourceAdapter = {
    id: "missing-identity-flag",
    async search() {
      const payload = { candidates: [candidate()] };
      return { ok: true as const, value: payload };
    },
    async read() {
      reads += 1;
      return { ok: false as const, reason: "must_not_read" };
    },
  };
  const plan: SourceCheckPlan = {
    questionId: "Q-alpha", roundId: "r-missing-flag", subject: "Q-alpha", grantRevision: "g1",
    query: { terms: [TERM], sourceTypes: ["page"] },
  };
  const group = await runtime(adapter).check(plan, signal);
  assert.equal(reads, 0, "missing identity evidence must not be fetched");
  assert.ok(group.candidates.some((entry) => entry.candidate.canonicalUrl === URL_MAIN
    && entry.verified === false && entry.read === false && entry.reason === "source_unverified"));
  assert.ok(group.gap.some((entry) => entry.scope === "candidate" && entry.target === URL_MAIN
    && entry.state === "incomplete" && entry.reason === "source_unverified"));

  const explicitFalse = new LocalSourceAdapter({
    pages: [page()], candidates: [candidate({ identityVerified: false })],
  });
  const denied = await runtime(explicitFalse).check({ ...plan, roundId: "r-explicit-false" }, signal);
  assert.equal(explicitFalse.readLog.length, 0);
  assert.ok(denied.candidates.some((entry) => entry.verified === false && entry.reason === "source_unverified"));
});

test("W07 P06.a: unknown publisher cannot create an independent family from a domain-like origin", () => {
  const record = normalizeSourceArticle(raw({
    publisher: "unknown", role: "unknown", roleScope: [], originFamily: "alpha.example.org", lineage: "original",
  }), { fetchedAt: NOW, parserVersion: "qual-parser-v1", sourceType: "page" });
  assert.equal(record.originFamily, "alpha.example.org");
  const summary = summarizeIndependence([record], { domain: "project-alpha-release" });
  assert.deepEqual([...summary.families], []);
  assert.equal(summary.independentSupports, 0);
  assert.equal(summary.entries[0]?.independent, false);
});

test("W07/S8-S10: source id, canonical URL and changed tail remain fail-closed recheck paths", async () => {
  const baseline = new LocalSourceAdapter({ pages: [page()] });
  const known = await knownRecord(baseline);
  const otherId = await runtime(new LocalSourceAdapter({ pages: [page({ sourceId: "source-other" })] }))
    .recheck({ known }, signal);
  assert.equal(otherId.decision, "source_error");
  assert.equal(otherId.usable, false);
  assert.equal(otherId.reason, "source_identity_mismatch");

  const otherUrl = ORIGIN + "/release/other";
  const otherAddress = new LocalSourceAdapter();
  otherAddress.setPage(URL_MAIN, page({ canonicalUrl: otherUrl }));
  const urlResult = await runtime(otherAddress).recheck({ known }, signal);
  assert.equal(urlResult.decision, "source_error");
  assert.equal(urlResult.reason, "canonical_mismatch");

  const changedBody = await runtime(new LocalSourceAdapter({
    pages: [page({
      html: html([CLAIM, "The final paragraph changed: the build is now a release candidate."]),
    })],
  })).recheck({ known }, signal);
  assert.equal(changedBody.decision, "changed");
  assert.equal(changedBody.usable, false);
  assert.equal(changedBody.invalidatesDraft, true);
  assert.equal(changedBody.reason, "substantive_change");
  assert.notEqual(changedBody.record?.version, known.version);
});
