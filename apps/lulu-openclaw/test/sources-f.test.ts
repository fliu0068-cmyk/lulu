// L10-0101-F step 2 (W07): a re-read must compare source qualification
// metadata, not only the substantive body. Synthetic local pages and
// in-memory metadata only; no network/model/WeChat/personal data.
import assert from "node:assert/strict";
import test from "node:test";
import {
  LocalSourceAdapter, SourcePolicy, SourceRuntime, createHostSourceAdapter, noopSourceMeter,
  normalizeSourceArticle, summarizeIndependence,
  type LocalPageFixture, type SourceRecord, type HostSourceMetadata, type HostWebSearch, type HostRead,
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
    publishedAt: NOW - HOUR, applicableAt: NOW - HOUR, parserVersion: "f-parser-v1",
    html: html([CLAIM, "The complete synthetic release note keeps a stable second paragraph."]),
    claims: [{ id: "c1", text: CLAIM, quote: QUOTE }],
    ...overrides,
  };
}

function runtime(adapter: LocalSourceAdapter) {
  const policy = new SourcePolicy({
    subject: "Q-alpha", grantRevision: "g1", allowedTerms: [TERM], allowedSourceTypes: ["page"],
    allowedOrigins: [ORIGIN], allowedSourceIds: ["source-alpha"], allowedTargets: [URL_MAIN],
    now: () => NOW,
  });
  return new SourceRuntime({ adapter, policy, meter: noopSourceMeter, now: () => NOW, jobId: "f-w07" });
}

async function knownRecord(adapter: LocalSourceAdapter): Promise<SourceRecord> {
  const item = await runtime(adapter).read({
    roundId: "r-known", canonicalUrl: URL_MAIN, sourceType: "page", sourceId: "source-alpha", provenance: "known",
  }, signal);
  assert.equal(item.state, "found", JSON.stringify(item));
  return item.record!;
}

test("F W07 baseline: unchanged body with changed publisher, revoked official duty or unknown provenance is not verified as the old source", async () => {
  const positive = new LocalSourceAdapter({ pages: [page()] });
  const positiveKnown = await knownRecord(positive);
  const verified = await runtime(positive).recheck({ known: positiveKnown }, signal);
  assert.equal(verified.decision, "verified");
  assert.equal(verified.usable, true);
  assert.equal(verified.invalidatesDraft, false);

  const baseline = new LocalSourceAdapter({ pages: [page()] });
  const known = await knownRecord(baseline);

  const publisherChanged = new LocalSourceAdapter({ pages: [page({ publisher: "Beta News" })] });
  const publisherResult = await runtime(publisherChanged).recheck({ known }, signal);
  assert.equal(publisherResult.decision, "changed", JSON.stringify(publisherResult));
  assert.equal(publisherResult.usable, false);
  assert.equal(publisherResult.invalidatesDraft, true);
  assert.equal(publisherResult.reason, "source_qualification_changed");
  assert.equal(publisherResult.record?.publisher, "Beta News", "the fresh qualification is preserved for recomputation");
  assert.equal(publisherResult.record?.version, known.version, "the substantive body stayed identical");

  const dutyRevoked = new LocalSourceAdapter({ pages: [page({ roleScope: [] })] });
  const dutyResult = await runtime(dutyRevoked).recheck({ known }, signal);
  assert.equal(dutyResult.decision, "changed", JSON.stringify(dutyResult));
  assert.equal(dutyResult.usable, false);
  assert.equal(dutyResult.invalidatesDraft, true);
  assert.equal(dutyResult.reason, "source_qualification_changed");
  assert.deepEqual([...dutyResult.record!.roleScope], []);
  assert.equal(dutyResult.record?.version, known.version);

  const unknownOrigin = new LocalSourceAdapter({ pages: [page({ originFamily: null, lineage: "unknown" })] });
  const unknownResult = await runtime(unknownOrigin).recheck({ known }, signal);
  assert.equal(unknownResult.decision, "changed", JSON.stringify(unknownResult));
  assert.equal(unknownResult.usable, false);
  assert.equal(unknownResult.invalidatesDraft, true);
  assert.equal(unknownResult.reason, "source_qualification_changed");
  assert.equal(unknownResult.record?.originFamily, null);
  assert.equal(unknownResult.record?.lineage, "unknown");
  assert.equal(unknownResult.record?.version, known.version);
});

test("F W07: missing identity evidence is never treated as the old verified qualification", async () => {
  // The known record has a publisher equal to the source id, so a fresh read
  // that omits metadata must fail because role/family/lineage are missing,
  // not merely because the publisher string changed.
  const knownAdapter = new LocalSourceAdapter({ pages: [page({ publisher: "source-alpha", role: "publisher", roleScope: [] })] });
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

test("F P06: a candidate without an explicit identity verification flag is not assumed verified; no read occurs", async () => {
  const results: { url: string; title?: string }[] = [{ url: URL_MAIN, title: "Alpha" }];
  const search = (async () => ({ result: { results, truncated: false } })) as unknown as HostWebSearch;
  let reads = 0;
  const read: HostRead = async (url) => {
    reads += 1;
    return { url, html: html([CLAIM]), claims: [{ id: "c1", text: CLAIM, quote: QUOTE }] };
  };
  const metadata: HostSourceMetadata = {
    sourceId: "source-alpha", publisher: "Alpha News", role: "publisher",
    originFamily: "fam-alpha", lineage: "original", sourceType: "page", publishedAt: NOW - HOUR,
    // identityVerified deliberately absent: missing evidence is not a pass.
  };
  const adapter = createHostSourceAdapter({
    search, read, identify: (input) => input.canonicalUrl === URL_MAIN ? metadata : null,
    parserVersion: "f-parser-v1", now: () => NOW,
    allowedOrigins: [ORIGIN], allowedSourceTypes: ["page"], allowedSourceIds: ["source-alpha"],
    allowedTerms: [TERM], privateOwnerText: [], searchCount: 5,
  });
  const policy = new SourcePolicy({
    subject: "Q-alpha", grantRevision: "g1", allowedTerms: [TERM], allowedSourceTypes: ["page"],
    allowedOrigins: [ORIGIN], allowedSourceIds: ["source-alpha"], allowedTargets: [], now: () => NOW,
  });
  const rt = new SourceRuntime({ adapter, policy, meter: noopSourceMeter, now: () => NOW, jobId: "f-host" });
  const group = await rt.check({
    questionId: "Q-alpha", roundId: "r-host", subject: "Q-alpha", grantRevision: "g1",
    query: { terms: [TERM], sourceTypes: ["page"], origins: [ORIGIN], applicableWindow: null },
  }, signal);
  assert.equal(reads, 0, "missing identity evidence must not be fetched");
  assert.equal(group.candidates[0]?.verified, false);
  assert.equal(group.candidates[0]?.reason, "source_unverified");
  assert.ok(group.gap.some((entry) => entry.target === URL_MAIN && entry.reason === "source_unverified"));
});

test("F P06.a: unknown publisher/provenance cannot count as an independent family just because a domain-like family was supplied", () => {
  const record = normalizeSourceArticle({
    canonicalUrl: URL_MAIN, sourceId: "source-alpha", publisher: "unknown", role: "unknown",
    roleScope: [], originFamily: "alpha.example.org", lineage: "original", sourceType: "page",
    publishedAt: NOW - HOUR, applicableAt: NOW - HOUR, parserVersion: "f-parser-v1",
    html: html([CLAIM, "Second paragraph."]), claims: [{ id: "c1", text: CLAIM, quote: QUOTE }],
  }, { fetchedAt: NOW, parserVersion: "f-parser-v1", sourceType: "page" });
  assert.equal(record.originFamily, "alpha.example.org");
  const summary = summarizeIndependence([record], { domain: "project-alpha-release" });
  assert.deepEqual([...summary.families], []);
  assert.equal(summary.independentSupports, 0);
  assert.equal(summary.entries[0]?.independent, false);
});

test("F W07/S8-S10: source id, canonical URL and body changes keep the existing fail-closed recheck paths", async () => {
  const baseline = new LocalSourceAdapter({ pages: [page()] });
  const known = await knownRecord(baseline);

  const otherId = new LocalSourceAdapter({ pages: [page({ sourceId: "source-other" })] });
  const idResult = await runtime(otherId).recheck({ known }, signal);
  assert.equal(idResult.decision, "source_error", JSON.stringify(idResult));
  assert.equal(idResult.usable, false);
  assert.equal(idResult.reason, "source_identity_mismatch");

  const otherUrl = "https://alpha.example.org/release/other";
  const otherAddress = new LocalSourceAdapter();
  otherAddress.setPage(URL_MAIN, page({ canonicalUrl: otherUrl }));
  const urlResult = await runtime(otherAddress).recheck({ known }, signal);
  assert.equal(urlResult.decision, "source_error", JSON.stringify(urlResult));
  assert.equal(urlResult.usable, false);
  assert.equal(urlResult.reason, "canonical_mismatch");

  const changedBody = new LocalSourceAdapter({
    pages: [page({
      html: html([
        CLAIM,
        "The complete synthetic release note changed its final paragraph: the build is now described as a release candidate.",
      ]),
    })],
  });
  const bodyResult = await runtime(changedBody).recheck({ known }, signal);
  assert.equal(bodyResult.decision, "changed", JSON.stringify(bodyResult));
  assert.equal(bodyResult.usable, false);
  assert.equal(bodyResult.invalidatesDraft, true);
  assert.equal(bodyResult.reason, "substantive_change");
  assert.notEqual(bodyResult.record?.version, known.version);
});
