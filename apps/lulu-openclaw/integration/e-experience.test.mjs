// E step 3 real-host E2 (synthetic only): own-question lifecycle from an
// explicitly approved synthetic public catalog through the real plugin/Service
// research wake, with no owner grant / zero query before an explicit
// idea-scoped W03 research grant, then real W08 evidence and W06 progress, and
// revocation; plus the first low-risk source-ordering experience host path.
// No real model/API/network/WeChat/phone/personal data is used.
//
// Opt-in: node --test apps/lulu-openclaw/integration/e-experience.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { T0, seedControlStore, startPluginHost } from "./fixture.mjs";
import {
  SYNTHETIC_EXTRA_UPDATE_CLAIM, SYNTHETIC_PUBLIC_UPDATE_CLAIM, syntheticSearchAudit,
} from "../index.ts";
import { ControlBook, LayerStore, ReflectionBook } from "../core/index.ts";

const DAY = 86_400_000;
const PUBLIC_SCOPE = ["alpha release"];
const PUBLIC_SOURCES = [
  { topic: "alpha release", query: "alpha release", origin: "https://alpha.example" },
];
const LAYER10 = {
  query: { publicScope: PUBLIC_SCOPE, timeWindows: [{ startHour: 0, endHour: 0 }] },
  budget: { openingAttempt: 0, openingModel: 0, plannedModelTotal: 100, researchModel: 60, externalRead: 12 },
};
const OWN_CATALOG = {
  catalogId: "synthetic-public-catalog", version: "1", approved: true,
  entries: [{
    entryId: "entry-alpha-release", label: "Alpha Release Notes",
    hypothesis: "Alpha release 2.1 is publicly described as stable",
    claims: [{ claimRef: "c1", text: SYNTHETIC_PUBLIC_UPDATE_CLAIM }],
    publicTerms: ["alpha release"], origins: ["https://alpha.example"],
    novelty: 0.6, expiresAt: T0 + 20 * DAY,
  }],
};
const OWN_ENV = {
  LULU_TEST_SOURCE_FIXTURE: "1",
  LULU_TEST_CLAIM_EXTRACTOR: "1",
  LULU_TEST_AUTONOMOUS_CATALOG: JSON.stringify(OWN_CATALOG),
};

async function runUntil(db, predicate, host, description) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (predicate()) return;
    host.advance(31 * 60_000);
    await host.runResearch();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(predicate(), description);
}

async function seedIdeaGrant(dir, ideaId, now) {
  const files = (await readdir(join(dir, "layer10"))).filter((name) => name.endsWith(".db"));
  assert.equal(files.length, 1);
  const bindingEpoch = "b." + createHash("sha256").update(JSON.stringify(["fixture", "fixture-device", null, null, null])).digest("hex").slice(0, 32);
  const scopeRef = "lulu.scope." + createHash("sha256").update(JSON.stringify(["fixture"])).digest("hex").slice(0, 32);
  const store = LayerStore.open({
    file: join(dir, "layer10", files[0]), scopeRef, bindingEpoch, create: false, now: () => now,
    busyTimeoutMs: 50, timeZone: "Asia/Shanghai",
  });
  try {
    const controls = new ControlBook(store, { now: () => now });
    const result = controls.grant({
      target: ideaId, purpose: "research",
      evidence: { eventId: "seed-idea-grant:" + ideaId, quote: "批准这一条自主研究" },
      expiresAt: now + 10 * DAY,
    });
    assert.equal(result.result, "applied", JSON.stringify(result));
  } finally {
    store.close();
  }
}

function ownIdeaId(entryId) {
  const scopeRef = "lulu.scope." + createHash("sha256").update(JSON.stringify(["fixture"])).digest("hex").slice(0, 32);
  const bindingEpoch = "b." + createHash("sha256").update(JSON.stringify(["fixture", "fixture-device", null, null, null])).digest("hex").slice(0, 32);
  const digest = createHash("sha256").update(JSON.stringify([
    "lulu-own-catalog-idea-v1", scopeRef, bindingEpoch, OWN_CATALOG.catalogId, entryId,
  ])).digest("hex").slice(0, 32);
  return "idea-" + digest;
}

test("E2 step3 own research: approved catalog → stable idea/question with zero query and no fabricated grant when no idea grant exists", { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "lulu-e-own-nogrant-"));
  let host;
  try {
    seedControlStore({ dir, now: T0, grants: [], watches: [] });
    syntheticSearchAudit.length = 0;
    host = await startPluginHost({
      dir, layer10: LAYER10, publicSources: PUBLIC_SOURCES, env: OWN_ENV,
    });
    const db = await host.db();
    await host.runResearch();
    await runUntil(db, () => db.count("lulu_idea") >= 1 && db.count("research_question") >= 1, host,
      "approved catalog creates an owned idea and a stable own question");
    const idea = db.row("SELECT idea_id, state, label, origin FROM lulu_idea");
    assert.ok(idea?.idea_id, "a stable idea id exists");
    assert.equal(idea.idea_id, ownIdeaId("entry-alpha-release"));
    assert.equal(idea.state, "active");
    assert.match(String(idea.origin), /^approved_catalog:/);
    const question = db.row("SELECT question_id, grant_target FROM research_question");
    assert.ok(question?.question_id, "a stable W08 own question exists");
    assert.equal(question.grant_target, idea.idea_id, "the question is scoped to its own idea id");
    assert.equal(db.count("research_subject", "WHERE kind = 'lulu_own'"), 1);
    assert.equal(db.count("control_grant", "WHERE purpose = 'research' AND target_id = ?", idea.idea_id), 0,
      "the cycle did not create an owner/idea grant");
    assert.equal(db.count("control_decision"), 0, "no W03 owner delegation was created");
    assert.equal(db.count("control_registration"), 0, "no W03 registration was created");
    assert.equal(db.count("lulu_idea_tombstone"), 0);
    assert.equal(syntheticSearchAudit.length, 0, "zero source query without the idea-scoped grant");
    assert.equal(db.count("research_document"), 0);
    assert.equal(db.count("research_evidence_link"), 0);
    assert.equal(db.count("reflection_attribution"), 0, "no source trajectory without a read");
    // A second wake cannot turn into a query either.
    host.advance(31 * 60_000);
    await host.runResearch();
    assert.equal(syntheticSearchAudit.length, 0, "still zero query without a grant");
    assert.equal(db.count("control_grant"), 0, "no grant was borrowed or fabricated later");
    db.close();
  } finally {
    try { await host?.close(); } catch { /* closed */ }
    await rm(dir, { recursive: true, force: true });
  }
});

test("E2 step3 own research: explicit pre-approved idea grant → real query/evidence/progress/lineage; revocation stops queries and archives the idea", { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "lulu-e-own-granted-"));
  let host;
  try {
    const ideaId = ownIdeaId("entry-alpha-release");
    seedControlStore({
      dir, now: T0, grants: [], watches: [],
      ownGrants: [{ target: ideaId, quote: "批准这一条自主研究", expiresAt: T0 + 10 * DAY }],
    });
    syntheticSearchAudit.length = 0;
    host = await startPluginHost({
      dir, layer10: LAYER10, publicSources: PUBLIC_SOURCES, env: OWN_ENV,
    });
    const db = await host.db();
    await host.runResearch();
    await runUntil(db, () => db.count("research_question") >= 1
      && db.count("research_evidence_link", "WHERE state = 'current' AND verdict = 'supports'") >= 1,
      host, "explicit idea grant allows a real bounded read and supported evidence");
    assert.equal(db.count("lulu_idea"), 1, "the catalog replay creates no second idea");
    assert.equal(db.count("lulu_idea", "WHERE idea_id = ?", ideaId), 1);
    assert.equal(db.count("research_question"), 1, "the question is stable across the wake");
    assert.ok(syntheticSearchAudit.some((call) => call.query === "alpha release site:alpha.example"),
      "the granted own question queried its approved public scope");
    const evidence = db.row("SELECT evidence_id, evidence_revision, question_id FROM research_evidence_link WHERE state = 'current' AND verdict = 'supports'");
    assert.ok(evidence?.evidence_id, "W08 recorded a real evidence root");
    assert.equal(db.count("reflection_attribution", "WHERE gap_id = 'claim:c1' AND status = 'complete' AND progress = 1"), 1,
      "W08→W09 lineage is recorded from the real W08 evidence link");
    assert.equal(db.count("reflection_attribution_root", "WHERE evidence_id = ?", evidence.evidence_id), 1,
      "W09 attribution root points at the same W01 evidence id");
    await runUntil(db, () => db.count("lulu_idea_evidence", "WHERE state = 'current'") >= 1, host,
      "W08 evidence is fed back into the owned idea once");
    assert.equal(db.count("lulu_idea_evidence", "WHERE state = 'current'"), 1);
    assert.equal(db.count("reflection_trial"), 0, "own research alone grants no W09 experience trial");

    // Revoke the idea-scoped research grant through the real W03 control path.
    const files = (await readdir(join(dir, "layer10"))).filter((name) => name.endsWith(".db"));
    const bindingEpoch = "b." + createHash("sha256").update(JSON.stringify(["fixture", "fixture-device", null, null, null])).digest("hex").slice(0, 32);
    const scopeRef = "lulu.scope." + createHash("sha256").update(JSON.stringify(["fixture"])).digest("hex").slice(0, 32);
    const store = LayerStore.open({
      file: join(dir, "layer10", files[0]), scopeRef, bindingEpoch, create: false, now: () => host.now,
      busyTimeoutMs: 50, timeZone: "Asia/Shanghai",
    });
    try {
      const controls = new ControlBook(store, { now: () => host.now });
      const stop = controls.observe({
        sourceNamespace: "pet", sourceMessageId: "stop-own-idea", contentFingerprint: "stop-own-idea",
        receivedAt: host.now, text: "先别研究这条了", incidentId: "stop-own-idea",
        catalog: { targets: [{ id: ideaId }], globalTargets: [], newSlots: [] },
        controls: [{ kind: "stop", target: ideaId, purpose: "research", quote: "先别研究这条了" }],
      });
      assert.equal(stop.outcome, "applied", JSON.stringify(stop));
    } finally {
      store.close();
    }
    const searchesBefore = syntheticSearchAudit.length;
    await runUntil(db, () => db.count("lulu_idea_tombstone") >= 1, host, "revocation tombstones the owned idea");
    assert.equal(db.count("lulu_idea", "WHERE state = 'archived'"), 1);
    await host.runResearch();
    host.advance(2 * DAY);
    await host.runResearch();
    assert.equal(syntheticSearchAudit.slice(searchesBefore).some((call) => call.query.includes("site:alpha.example")), false,
      "no further query after revocation");
    assert.equal(db.count("lulu_idea_tombstone"), 1, "a catalog replay cannot resurrect the revoked idea");
    db.close();
  } finally {
    try { await host?.close(); } catch { /* closed */ }
    await rm(dir, { recursive: true, force: true });
  }
});

test("E2 step3 own research: disabling the approved catalog permanently withdraws managed ideas and stays inert on re-enable", { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "lulu-e-own-disable-"));
  let host;
  try {
    seedControlStore({ dir, now: T0, grants: [], watches: [] });
    host = await startPluginHost({
      dir, layer10: LAYER10, publicSources: PUBLIC_SOURCES, env: OWN_ENV,
    });
    const db = await host.db();
    await host.runResearch();
    await runUntil(db, () => db.count("lulu_idea") >= 1, host, "one owned idea exists");
    process.env.LULU_TEST_AUTONOMOUS_CATALOG_DISABLED = "1";
    try {
      host.advance(31 * 60_000);
      await host.runResearch();
      assert.equal(db.count("lulu_idea_tombstone"), 1, "disable revokes the managed idea permanently");
      assert.equal(db.count("lulu_idea", "WHERE state = 'archived'"), 1);
    } finally {
      delete process.env.LULU_TEST_AUTONOMOUS_CATALOG_DISABLED;
    }
    const searchesBefore = syntheticSearchAudit.length;
    host.advance(31 * 60_000);
    await host.runResearch();
    assert.equal(db.count("lulu_idea_tombstone"), 1, "re-enabling does not resurrect a tombstoned idea");
    assert.equal(db.count("lulu_idea"), 1, "no new idea is created after re-enable");
    assert.equal(syntheticSearchAudit.slice(searchesBefore).some((call) => call.query.includes("site:alpha.example")), false,
      "re-enable stays inert without a new idea/grant");
    db.close();
  } finally {
    delete process.env.LULU_TEST_AUTONOMOUS_CATALOG_DISABLED;
    try { await host?.close(); } catch { /* closed */ }
    await rm(dir, { recursive: true, force: true });
  }
});

const SO_PUBLIC_SCOPE = ["alpha release", "alpha security"];
const SO_PUBLIC_SOURCES = [
  { topic: "alpha release", query: "alpha release", origin: "https://refute.example" },
  { topic: "alpha support", query: "alpha support", origin: "https://support.example" },
  { topic: "alpha security", query: "alpha security", origin: "https://support.example" },
];
const SO_CATALOG = {
  targets: [
    {
      targetId: "exp-treatment", label: "Experimental Treatment",
      dimensions: [{
        dimensionId: "treatment", label: "Experimental Treatment",
        hypothesis: "The source ordering trial finds the extra public notice",
        claims: [
          { claimRef: "c1", text: SYNTHETIC_PUBLIC_UPDATE_CLAIM },
          { claimRef: "c2", text: SYNTHETIC_EXTRA_UPDATE_CLAIM },
        ],
        terms: ["alpha release"],
        origins: ["https://refute.example", "https://support.example"],
        targets: [
          { canonicalUrl: "https://refute.example/updates/alpha", sourceType: "page" },
          { canonicalUrl: "https://support.example/updates/extra", sourceType: "page" },
        ],
        sourceTypes: ["page"], domain: "source-ordering",
      }],
    },
    {
      targetId: "exp-mismatch", label: "Experimental Mismatch",
      dimensions: [{
        dimensionId: "mismatch", label: "Experimental Mismatch",
        hypothesis: "The suggested source change is not feasible for this question",
        claims: [
          { claimRef: "c1", text: SYNTHETIC_PUBLIC_UPDATE_CLAIM },
          { claimRef: "c2", text: SYNTHETIC_EXTRA_UPDATE_CLAIM },
        ],
        terms: ["alpha release"], origins: ["https://refute.example"],
        sourceTypes: ["page"], domain: "source-ordering",
      }],
    },
    {
      targetId: "exp-control", label: "Experimental Control",
      dimensions: [{
        dimensionId: "control", label: "Experimental Control",
        hypothesis: "An independent control task checks the same public notice",
        claims: [
          { claimRef: "c1", text: SYNTHETIC_EXTRA_UPDATE_CLAIM },
          { claimRef: "c2", text: "The second control claim is never published." },
        ],
        terms: ["alpha security"], origins: ["https://support.example"],
        sourceTypes: ["page"], domain: "source-ordering-control",
      }],
    },
  ],
};
const SO_LAYER10 = {
  query: { publicScope: SO_PUBLIC_SCOPE, timeWindows: [{ startHour: 0, endHour: 0 }] },
  budget: { openingAttempt: 0, openingModel: 0, plannedModelTotal: 100, researchModel: 60, externalRead: 12 },
};
const SO_PROFILE = {
  enabled: true, experienceId: "exp-source-ordering-v1",
  domain: "source-ordering", controlDomain: "source-ordering-control",
  conditions: { domain: "source-ordering" },
  baselineAction: "wait", chosenAction: "change_source",
};
const SO_ENV = {
  LULU_TEST_SOURCE_FIXTURE: "1",
  LULU_TEST_CLAIM_EXTRACTOR: "1",
  LULU_TEST_RESEARCH_CATALOG: JSON.stringify(SO_CATALOG),
  LULU_TEST_SOURCE_ORDERING_EXPERIENCE: JSON.stringify(SO_PROFILE),
};

test("E2 step3 first low-risk source-ordering experience: baseline/suggestion/version/control/trial; B-vs-C no credit; rollback stops influence", { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "lulu-e-source-order-"));
  let host;
  try {
    seedControlStore({
      dir, now: T0, grants: [],
      watches: [
        { target: "exp-treatment", purpose: "opening", label: "Experimental Treatment" },
        { target: "exp-mismatch", purpose: "opening", label: "Experimental Mismatch" },
        { target: "exp-control", purpose: "opening", label: "Experimental Control" },
      ],
    });
    syntheticSearchAudit.length = 0;
    host = await startPluginHost({
      dir, layer10: SO_LAYER10, publicSources: SO_PUBLIC_SOURCES, env: SO_ENV,
    });
    const db = await host.db();
    const declared = db.row("SELECT experience_id, revision, stage, status, baseline_action, chosen_action, requires_control, origin, result_json, influence_json FROM reflection_experience ORDER BY revision DESC LIMIT 1");
    assert.ok(declared, "the explicit host profile declared the first experience");
    assert.equal(declared.experience_id, "exp-source-ordering-v1");
    assert.equal(declared.stage, "proposed");
    assert.equal(declared.baseline_action, "wait");
    assert.equal(declared.chosen_action, "change_source");
    assert.equal(Number(declared.requires_control), 1);
    assert.equal(declared.origin, "research_source_order");
    assert.deepEqual(JSON.parse(declared.influence_json), ["order"]);

    const text = "帮我查一下这个项目的最新公开变化";
    const delegateOne = async (target, runId, messageId) => {
      const ctx = host.admit(text, runId, messageId);
      const result = await host.delegate(ctx, { target, purpose: "research", quote: text, term: "short" });
      assert.equal(result.outcome, "applied", JSON.stringify(result));
    };

    // 1) Run the independent control arm first so its real W08 wait decision
    //    and current evidence root exist before the treatment trial settles.
    await delegateOne("exp-control", "run-control", "msg-control");
    await host.runResearch();
    await runUntil(db, () => db.count("research_strategy_review", "WHERE decision = 'wait'") >= 1,
      host, "control arm's real W08 decision is wait");
    const controlQuestionId = String(db.row("SELECT question_id FROM research_question WHERE domain = 'source-ordering-control'").question_id);
    assert.ok(controlQuestionId, "control question exists in the control domain");
    const controlReview = db.row("SELECT decision, trigger FROM research_strategy_review WHERE question_id = ? ORDER BY rowid DESC LIMIT 1", controlQuestionId);
    assert.equal(controlReview.decision, "wait", JSON.stringify(controlReview));

    // 2) Treatment (suggestion change_source is executed and later improves
    //    with new W08 evidence) and mismatch (suggestion offered but W08's
    //    infeasible plan executes wait → no credit).
    await delegateOne("exp-treatment", "run-treatment", "msg-treatment");
    await delegateOne("exp-mismatch", "run-mismatch", "msg-mismatch");
    await host.runResearch();
    await runUntil(db, () => db.count("reflection_trial", "WHERE experience_id = 'exp-source-ordering-v1' AND qualifies = 1") >= 1
      && db.count("reflection_trial", "WHERE experience_id = 'exp-source-ordering-v1' AND reason = 'suggestion_not_executed'") >= 1,
      host, "treatment trial qualifies and B-vs-C is recorded as suggestion_not_executed");

    const treatmentTrial = db.row("SELECT t.*, m.suggestion_revision, m.executed_suggestion, m.control_id, m.control_validated, m.sample_key FROM reflection_trial t JOIN reflection_trial_meta m ON m.trial_id = t.trial_id WHERE t.experience_id = 'exp-source-ordering-v1' AND t.qualifies = 1");
    assert.ok(treatmentTrial, "one qualifying treatment trial exists");
    assert.equal(treatmentTrial.baseline_action, "wait");
    assert.equal(treatmentTrial.chosen_action, "change_source");
    assert.equal(treatmentTrial.actual_action, "change_source");
    assert.equal(treatmentTrial.reason, "qualified");
    assert.equal(treatmentTrial.result_outcome, "improved");
    assert.equal(Number(treatmentTrial.result_verified), 1);
    assert.equal(Number(treatmentTrial.executed_suggestion), 1);
    assert.equal(Number(treatmentTrial.control_validated), 1);
    assert.equal(Number(treatmentTrial.suggestion_revision), 0);
    assert.match(String(treatmentTrial.sample_key), /^research:q-/);
    assert.ok(treatmentTrial.support_evidence_id, "the trial references a real W08 evidence root");
    assert.ok(treatmentTrial.control_id, "the trial references its independent control validation");
    assert.equal(db.count("reflection_control", "WHERE control_id = ?", treatmentTrial.control_id), 1);
    const treatmentQuestionId = String(treatmentTrial.task_id).split(":")[0];
    assert.ok(db.count("reflection_attribution",
      "WHERE task_id LIKE ? AND gap_id = 'claim:c1' AND status = 'counter_evidence'", treatmentQuestionId + ":%") >= 1,
    "the real W08 refutation is recorded as a W09 counter-evidence trajectory");

    const control = db.row("SELECT * FROM reflection_control WHERE control_id = ?", treatmentTrial.control_id);
    assert.equal(control.baseline_action, "wait");
    assert.equal(control.suggestion_action, "change_source");
    assert.equal(control.actual_action, "change_source");
    assert.equal(control.control_action, "wait");
    assert.equal(control.treatment_outcome, "improved");
    assert.equal(Number(control.treatment_verified), 1);
    assert.equal(control.control_outcome, "same");
    assert.equal(Number(control.control_verified), 1);
    assert.equal(control.verifier, "host");
    assert.equal(control.independence, "separate_task");
    assert.ok(String(control.control_task_id).startsWith("control:q-"), "control task is a separate real W08 task");
    assert.notEqual(control.control_task_id, treatmentTrial.task_id);

    const mismatchTrial = db.row("SELECT t.*, m.suggestion_revision, m.executed_suggestion, m.control_validated FROM reflection_trial t JOIN reflection_trial_meta m ON m.trial_id = t.trial_id WHERE t.experience_id = 'exp-source-ordering-v1' AND t.reason = 'suggestion_not_executed'");
    assert.ok(mismatchTrial, "B suggested but C executed is recorded");
    assert.equal(mismatchTrial.chosen_action, "change_source");
    assert.equal(mismatchTrial.actual_action, "change_hypothesis");
    assert.equal(Number(mismatchTrial.qualifies), 0);
    assert.equal(Number(mismatchTrial.executed_suggestion), 0);
    assert.equal(Number(mismatchTrial.control_validated), 0);
    assert.equal(db.count("reflection_control", "WHERE task_id = ?", mismatchTrial.task_id), 0, "no control/credit is claimed for unexecuted advice");

    const settled = db.row("SELECT stage, status, revision, support_groups_json FROM reflection_experience WHERE experience_id = 'exp-source-ordering-v1' ORDER BY revision DESC LIMIT 1");
    assert.equal(settled.stage, "trial", "one independent control-validated sample reaches trial, not stable");
    assert.equal(settled.status, "active");
    assert.ok(Number(settled.revision) >= 1);
    assert.ok(TRIAL_COUNT(db) >= 2);

    // 3) Explicit rollback through the real W09 API (the host Service exposes
    //    the same rollbackSourceOrderingExperience entry to its own callers)
    //    is permanent and stops any further advice.
    const files = (await readdir(join(dir, "layer10"))).filter((name) => name.endsWith(".db"));
    const bindingEpoch = "b." + createHash("sha256").update(JSON.stringify(["fixture", "fixture-device", null, null, null])).digest("hex").slice(0, 32);
    const scopeRef = "lulu.scope." + createHash("sha256").update(JSON.stringify(["fixture"])).digest("hex").slice(0, 32);
    const rollbackStore = LayerStore.open({
      file: join(dir, "layer10", files[0]), scopeRef, bindingEpoch, create: false, now: () => host.now,
      busyTimeoutMs: 50, timeZone: "Asia/Shanghai",
    });
    let rolled;
    let again;
    try {
      const rollbackBook = new ReflectionBook(rollbackStore, { now: () => host.now, experienceMode: "enabled" });
      rolled = rollbackBook.rollbackExperience("exp-source-ordering-v1", "host-test-rollback");
      again = rollbackBook.rollbackExperience("exp-source-ordering-v1", "second");
    } finally {
      rollbackStore.close();
    }
    assert.equal(rolled.outcome, "applied", JSON.stringify(rolled));
    const retired = db.row("SELECT stage, status, status_reason FROM reflection_experience WHERE experience_id = 'exp-source-ordering-v1' ORDER BY revision DESC LIMIT 1");
    assert.equal(retired.stage, "retired");
    assert.equal(retired.status, "retired");
    assert.match(String(retired.status_reason), /rollback/);
    const trialCountBefore = db.count("reflection_trial");
    host.advance(2 * DAY);
    await host.runResearch();
    assert.equal(db.count("reflection_trial"), trialCountBefore, "rollback permits no further trial/influence");
    assert.equal(again.outcome, "invalid");
    db.close();
  } finally {
    try { await host?.close(); } catch { /* closed */ }
    await rm(dir, { recursive: true, force: true });
  }
});

function TRIAL_COUNT(db) {
  return db.count("reflection_trial", "WHERE experience_id = 'exp-source-ordering-v1'");
}
