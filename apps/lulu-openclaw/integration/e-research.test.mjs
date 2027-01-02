// E step 2 real-host E2 (synthetic only): two real owner delegations through
// the registered lulu_request_delegation tool and real W03 registration path
// become two distinct per-question public plans; the host search stub receives
// each question's exact public query/params and hits; complete guarded full
// text + the test-only claim extractor produce a supported finding; without an
// extractor reads yield no claims/evidence (production default inert); no
// opening/publication is created when opening is off; a real W03 revoke and a
// host reset stop further reads.
//
// Opt-in: node --test apps/lulu-openclaw/integration/e-research.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { T0, seedControlStore, startPluginHost } from "./fixture.mjs";
import {
  SYNTHETIC_PUBLIC_UPDATE_CLAIM, syntheticSearchAudit,
} from "../index.ts";
import { ControlBook, LayerStore } from "../core/index.ts";

const PUBLIC_SCOPE = ["alpha release", "alpha security"];
const PUBLIC_SOURCES = [
  { topic: "alpha release", query: "alpha release", origin: "https://alpha.example" },
  { topic: "alpha release mirror", query: "alpha release", origin: "https://alpha2.example" },
  { topic: "alpha security", query: "alpha security", origin: "https://beta.example" },
  { topic: "alpha security mirror", query: "alpha security", origin: "https://beta2.example" },
];
const EXPLICIT_CATALOG = {
  targets: [
    {
      targetId: "alpha-release", label: "Alpha Release Notes",
      dimensions: [{
        dimensionId: "release-notes", label: "Alpha Release Notes",
        hypothesis: "Alpha release 2.1 is publicly described as stable",
        claims: [{ claimRef: "c1", text: SYNTHETIC_PUBLIC_UPDATE_CLAIM }],
        terms: ["alpha release"], origins: ["https://alpha.example", "https://alpha2.example"], sourceTypes: ["page"],
      }],
    },
    {
      targetId: "alpha-security", label: "Alpha Security Advisories",
      dimensions: [{
        dimensionId: "security-advisories", label: "Alpha Security Advisories",
        hypothesis: "Alpha advisory A-1 is publicly published",
        claims: [{ claimRef: "c1", text: SYNTHETIC_PUBLIC_UPDATE_CLAIM }],
        terms: ["alpha security"], origins: ["https://beta.example", "https://beta2.example"], sourceTypes: ["page"],
      }],
    },
  ],
};
const NO_EXTRACT_CATALOG = {
  targets: [{
    targetId: "alpha-release", label: "Alpha Release Notes",
    dimensions: [{
      dimensionId: "release-notes", label: "Alpha Release Notes",
      hypothesis: "Alpha release 2.1 is publicly described as stable",
      claims: [{ claimRef: "c1", text: SYNTHETIC_PUBLIC_UPDATE_CLAIM }],
      terms: ["alpha release"], origins: ["https://alpha.example"], sourceTypes: ["page"],
    }],
  }],
};
const LAYER10 = {
  query: { publicScope: PUBLIC_SCOPE, timeWindows: [{ startHour: 0, endHour: 0 }] },
  budget: { openingAttempt: 0, openingModel: 0, plannedModelTotal: 100, researchModel: 60, externalRead: 12 },
};

async function runUntil(db, predicate, host, description) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (predicate()) return;
    host.advance(31 * 60_000);
    await host.runResearch();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(predicate(), description);
}

async function twoDelegations(host) {
  const textA = "请查一下这个公开项目的最新变化";
  const textB = "请查一下另一个公开项目的最新通告";
  const a = host.admit(textA, "run-a", "msg-a");
  const resultA = await host.delegate(a, {
    target: "alpha-release", purpose: "research", quote: textA, term: "short",
  });
  assert.equal(resultA.outcome, "applied", JSON.stringify(resultA));
  const b = host.admit(textB, "run-b", "msg-b");
  const resultB = await host.delegate(b, {
    target: "alpha-security", purpose: "research", quote: textB, term: "short",
  });
  assert.equal(resultB.outcome, "applied", JSON.stringify(resultB));
}

test("E2 step2 host: seeded W03 targets, two real delegations, per-question search params and supported evidence", { timeout: 120_000 }, async (t) => {
  const dir = await (async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    return mkdtemp(join(tmpdir(), "lulu-e-research-"));
  })();
  let host;
  try {
    const seeded = seedControlStore({
      dir, now: T0,
      watches: [
        { target: "alpha-release", purpose: "opening", label: "Alpha Release Notes" },
        { target: "alpha-security", purpose: "opening", label: "Alpha Security Advisories" },
      ],
    });
    syntheticSearchAudit.length = 0;
    host = await startPluginHost({
      dir, layer10: LAYER10, publicSources: PUBLIC_SOURCES,
      env: {
        LULU_TEST_SOURCE_FIXTURE: "1",
        LULU_TEST_CLAIM_EXTRACTOR: "1",
        LULU_TEST_RESEARCH_CATALOG: JSON.stringify(EXPLICIT_CATALOG),
      },
    });
    await twoDelegations(host);
    const db = await host.db();
    assert.equal(db.count("control_grant", "WHERE purpose = 'research'"), 2);
    assert.equal(db.count("control_registration"), 2);
    assert.equal(db.count("research_question"), 0, "no question is fabricated before the research wake");
    assert.equal(syntheticSearchAudit.length, 0, "no search before the research wake");

    await host.runResearch();
    const releaseId = String(db.row("SELECT question_id FROM control_registration WHERE target_id = 'alpha-release'")?.question_id ?? "");
    const securityId = String(db.row("SELECT question_id FROM control_registration WHERE target_id = 'alpha-security'")?.question_id ?? "");
    assert.ok(releaseId && securityId);
    // One supporting source family per question is only a partial claim, not
    // an assertive support: wait for that first read on both questions.
    await runUntil(db, () => db.count("research_evidence_link", "WHERE state = 'current' AND verdict = 'supports' AND question_id = ?", releaseId) >= 1
      && db.count("research_evidence_link", "WHERE state = 'current' AND verdict = 'supports' AND question_id = ?", securityId) >= 1,
      host, "both questions read their first supporting source family");
    assert.equal(db.count("research_question"), 2, "two distinct W08 questions");
    assert.equal(db.count("research_subject", "WHERE kind = 'owner_watch'"), 2);
    assert.equal(db.count("research_subject", "WHERE kind = 'lulu_own'"), 0, "no own question without an approved catalog");
    assert.equal(String(db.row("SELECT status FROM research_claim WHERE question_id = ?", releaseId)?.status), "partial",
      "one source family is partial, never assertive support");
    assert.equal(String(db.row("SELECT status FROM research_claim WHERE question_id = ?", securityId)?.status), "partial",
      "one source family is partial, never assertive support");
    // Both questions have a distinct public plan and query. The synthetic
    // search port received exactly those query strings, count 5, and two hits.
    const plans = db.all("SELECT plan_json, source_plan_json FROM research_round ORDER BY round_id");
    const queries = [...new Set(syntheticSearchAudit.map((call) => call.query))].sort();
    assert.deepEqual(queries, [
      "alpha release (site:alpha.example OR site:alpha2.example)",
      "alpha security (site:beta.example OR site:beta2.example)",
    ]);
    assert.ok(syntheticSearchAudit.every((call) => call.count === 5 && call.hits.length === 2));
    assert.ok(plans.length >= 2);
    const links = db.all("SELECT verdict, evidence_id, quote FROM research_evidence_link WHERE state = 'current'");
    assert.ok(links.length >= 2);
    assert.ok(links.every((link) => link.verdict === "supports" && link.evidence_id && link.quote === SYNTHETIC_PUBLIC_UPDATE_CLAIM));
    const docs = db.all("SELECT record_json FROM research_document WHERE state = 'current'");
    assert.ok(docs.length >= 2);
    for (const doc of docs) {
      const record = JSON.parse(doc.record_json);
      assert.equal(record.completeness, "complete");
      assert.equal(record.integrity, "verified");
      assert.ok(record.normalizedText.includes(SYNTHETIC_PUBLIC_UPDATE_CLAIM));
    }
    assert.equal(db.count("opening_attempt"), 0, "research never creates an opening attempt");
    assert.equal(db.count("opening_proposal"), 0, "research never creates an opening proposal");
    assert.equal(db.count("publication_attempt_meta"), 0, "no external publication attempt");

    // Real W03 revoke of the first target while its claim is still partial:
    // W08 invalidates its old evidence and performs no further reads, while
    // the second target may still reach a two-family supported finding.
    const target = "alpha-release";
    const store = LayerStore.open({
      file: seeded.file, scopeRef: seeded.scopeRef, bindingEpoch: seeded.bindingEpoch,
      create: false, now: () => host.now, busyTimeoutMs: 50, timeZone: "Asia/Shanghai",
    });
    try {
      const controls = new ControlBook(store, { now: () => host.now });
      const stop = controls.observe({
        sourceNamespace: "pet", sourceMessageId: "stop-" + target,
        contentFingerprint: "stop-" + target, receivedAt: host.now, text: "先别查这个项目了",
        incidentId: "stop-" + target, catalog: { targets: [{ id: target }, { id: "alpha-security" }], globalTargets: [], newSlots: [] },
        controls: [{ kind: "stop", target, purpose: "research", quote: "先别查这个项目了" }],
      });
      assert.equal(stop.outcome, "applied", JSON.stringify(stop));
    } finally {
      store.close();
    }
    const searchesBefore = syntheticSearchAudit.length;
    host.advance(2 * 86_400_000);
    await host.runResearch();
    await runUntil(db, () => db.count("research_claim", "WHERE question_id = ? AND status = 'support'", securityId) >= 1,
      host, "the unaffected second question reaches a supported finding");
    assert.equal(syntheticSearchAudit.slice(searchesBefore).some((call) => call.query.includes("site:alpha.example")), false,
      "revoked question performs no new search");
    assert.equal(db.count("research_evidence_link", "WHERE question_id = ? AND state = 'current' AND verdict = 'supports'", releaseId), 0,
      "revoked partial question's old supporting evidence is invalidated");
    assert.notEqual(String(db.row("SELECT status FROM research_claim WHERE question_id = ?", releaseId)?.status), "support");
    assert.equal(db.count("research_claim", "WHERE question_id = ? AND status = 'support'", securityId), 1,
      "the unaffected question has a supported claim");
    const families = db.all("SELECT question_id, count(DISTINCT origin_family) AS n FROM research_evidence_link WHERE state = 'current' AND verdict = 'supports' AND question_id = ? GROUP BY question_id", securityId);
    assert.equal(families.length, 1);
    assert.equal(Number(families[0].n), 2, "two independent source families support the finding");
    const finding = db.row("SELECT summary FROM research_finding WHERE question_id = ? AND state = 'current'", securityId);
    assert.ok(finding && String(finding.summary).includes("support"), "a positive supported finding exists");
    assert.equal(db.count("research_finding", "WHERE question_id = ? AND state = 'current' AND summary LIKE '%support%'", releaseId), 0,
      "the revoked question has no assertive support finding");
    db.close();
  } finally {
    try { await host?.close(); } catch { /* closed */ }
    const { rm } = await import("node:fs/promises");
    await rm(dir, { recursive: true, force: true });
  }
});

test("E2 step2 host: no extractor configured → complete version but zero claims/evidence (production default inert)", { timeout: 120_000 }, async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "lulu-e-research-noextract-"));
  let host;
  try {
    seedControlStore({
      dir, now: T0,
      watches: [{ target: "alpha-release", purpose: "opening", label: "Alpha Release Notes" }],
    });
    host = await startPluginHost({
      dir, layer10: { ...LAYER10, query: { publicScope: ["alpha release"], timeWindows: [{ startHour: 0, endHour: 0 }] } },
      publicSources: [PUBLIC_SOURCES[0]],
      env: {
        LULU_TEST_SOURCE_FIXTURE: "1",
        LULU_TEST_RESEARCH_CATALOG: JSON.stringify(NO_EXTRACT_CATALOG),
      },
    });
    const text = "请查一下这个公开项目的最新变化";
    const ctx = host.admit(text, "run-a", "msg-a");
    const result = await host.delegate(ctx, { target: "alpha-release", purpose: "research", quote: text, term: "short" });
    assert.equal(result.outcome, "applied");
    const db = await host.db();
    await host.runResearch();
    await runUntil(db, () => db.count("research_document", "WHERE state = 'current'") >= 1, host,
      "complete document version is stored without an extractor");
    const docs = db.all("SELECT record_json FROM research_document WHERE state = 'current'");
    assert.ok(docs.length >= 1);
    for (const doc of docs) assert.equal(JSON.parse(doc.record_json).completeness, "complete");
    assert.equal(db.count("research_evidence_link", "WHERE state = 'current'"), 0, "no claim quote → no evidence");
    assert.equal(db.count("research_finding", "WHERE state = 'current'"), 0, "no assertive finding without evidence");
    assert.equal(db.count("research_claim", "WHERE status = 'support'"), 0, "no fabricated supported claim");
    db.close();
  } finally {
    try { await host?.close(); } catch { /* closed */ }
    await rm(dir, { recursive: true, force: true });
  }
});
