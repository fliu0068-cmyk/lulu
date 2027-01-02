import assert from "node:assert/strict";
import { chmodSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ControlBook, InterestBook, LayerStore, ReflectionBook, ResearchBook } from "../core/index.ts";
import { controlsSchema } from "../core/controls/schema.ts";
import { interestsSchema } from "../core/interests/schema.ts";
import { RESEARCH_SCHEMA } from "../core/research/schema.ts";
import {
  cleanupStatus, latestIncrementSeq, markBackupCheckpoint, requestAppliedForgetCleanup,
  requestForget, restoreBackup, runCleanup,
} from "../src/migration/index.ts";
import { insertSynthetic } from "./w12-fixtures.ts";
import { privateDir, startAt } from "../core/test/store-support.ts";

// F step 1 focused E1 (W12): target-only and target+purpose selectors resolve
// W06 feedback/contributions inside a shared message root, revoke only the
// forgotten target's evidence, survive interruption/restart, and cannot be
// revived by a restored backup. Synthetic only; no network/model/channel.

const scopeRef = "scope-f-forget";
const bindingEpoch = "binding-f-forget";
const DAY = 86_400_000;
const MARK = "F-FORGET-MARKER";

function fixture(t: Parameters<typeof privateDir>[0], options: { backup?: boolean } = {}) {
  const dir = privateDir(t, "lulu-f-forget-");
  const file = join(dir, "live.sqlite");
  const now = startAt;
  const store = LayerStore.open({
    file, scopeRef, bindingEpoch, sessionEpoch: "s1", timeZone: "Asia/Shanghai", create: true, now: () => now,
  });
  t.after(() => { try { store.close(); } catch { /* closed */ } });
  const ids = store.transaction((tx) => {
    tx.db.exec(interestsSchema);
    const a = tx.recordContribution({
      rootType: "inbound", rootId: "root-shared", rootVersion: "1", purpose: "feedback.style",
      subjectId: "owner", factId: "target:watch_7", signal: "style:correction",
      quoteSpan: `${MARK}-JIA-QUOTE`, occurredAt: now, expiresAt: now + 7 * DAY,
    });
    const b = tx.recordContribution({
      rootType: "inbound", rootId: "root-shared", rootVersion: "1", purpose: "feedback.style",
      subjectId: "owner", factId: "target:watch_8", signal: "style:positive",
      quoteSpan: `${MARK}-YI-QUOTE`, occurredAt: now, expiresAt: now + 7 * DAY,
    });
    const photo = tx.recordContribution({
      rootType: "inbound", rootId: "root-photo", rootVersion: "1", purpose: "interest.observed",
      subjectId: "owner", factId: "topic:photo", signal: "explicit",
      quoteSpan: `${MARK}-PHOTO`, occurredAt: now, expiresAt: now + 7 * DAY,
    });
    if (!a.evidence || !b.evidence || !photo.evidence) throw Error("fixture evidence missing");
    const feedback = (id: string, target: string, axis: string, value: string, evidence: { id: string; revision: number }) => {
      insertSynthetic(tx.db, "interest_feedback", {
        id, subject: "owner", target_id: target, axis, value, root_type: "inbound", root_id: "root-shared",
        root_version: "1", purpose: "feedback." + axis, evidence_id: evidence.id, evidence_revision: evidence.revision,
        occurred_at: now, local_date: "2027-01-04", evidence_expires_at: now + 7 * DAY,
        stat_expires_at: now + 30 * DAY, rule_version: "c07@1.0", state: "current", created_at: now, updated_at: now,
      });
    };
    feedback("fb-jia", "watch_7", "style", "correction", a.evidence);
    feedback("fb-yi", "watch_8", "style", "positive", b.evidence);
    insertSynthetic(tx.db, "interest_topic", {
      topic_id: "topic-photo", subject: "owner", label: "摄影", label_key: "摄影",
      origin: "owner_explicit", created_at: now, updated_at: now,
    });
    insertSynthetic(tx.db, "interest_state", {
      subject: "owner", topic_id: "topic-photo", state: "active", confirmed: 1, confidence: 1, support_count: 1,
      support_root_ids: '["root-photo"]', support_dates: '["2027-01-04"]', last_independent_at: now, review_at: null,
      rule_version: "c07@1.0", version: 1, created_at: now, updated_at: now,
    });
    insertSynthetic(tx.db, "interest_contribution", {
      id: "contrib-photo", subject: "owner", topic_id: "topic-photo", root_type: "inbound",
      root_id: "root-photo", root_version: "1", purpose: "interest.observed", fact_id: "topic:topic-photo",
      signal: "explicit", attribution: "owner", counted: 1, quote_span: `${MARK}-PHOTO`,
      evidence_id: photo.evidence.id, evidence_revision: photo.evidence.revision, occurred_at: now,
      local_date: "2027-01-04", evidence_expires_at: now + 7 * DAY, stat_expires_at: now + 30 * DAY,
      rule_version: "c07@1.0", state: "current", created_at: now, updated_at: now,
    });
    return { jia: a.evidence.id, yi: b.evidence.id, photo: photo.evidence.id };
  });
  let backup = "";
  let journal = "";
  if (options.backup) {
    backup = join(dir, "backup.sqlite");
    journal = join(dir, "journal.sqlite");
    markBackupCheckpoint(store, journal, now);
    copyFileSync(file, backup);
    chmodSync(backup, 0o600);
  }
  return { dir, file, store, now, ids, backup, journal };
}

function feedbackRows(store: LayerStore) {
  return store.db.prepare("SELECT id, target_id, state FROM interest_feedback ORDER BY id").all() as { id: string; target_id: string; state: string }[];
}

test("F/W12: interrupted cleanup resumes after restart and removes only甲's row; cleanup never reports complete while copies are unverified", (t) => {
  const { file, store, now, ids } = fixture(t);
  const forget = requestForget({ store, now, targetId: "watch_7" });
  assert.equal(forget.state, "clearing");
  assert.equal(runCleanup(store, { now: () => now, haltAfter: 2 }).halted, true);
  store.close();
  const reopened = LayerStore.open({ file, scopeRef, bindingEpoch, now: () => now });
  t.after(() => { try { reopened.close(); } catch { /* closed */ } });
  const resumed = runCleanup(reopened, { now: () => now });
  assert.equal(resumed.halted, false);
  const status = cleanupStatus(reopened);
  assert.equal(status.runs.find((run) => run.kind === "forget")?.stepsDone, 8);
  assert.equal(status.state, "partial", "unverified external copies keep the forget partial");
  assert.ok(status.unverifiedCopies.includes("backup"));
  const rows = feedbackRows(reopened);
  assert.equal(rows.some((row) => row.id === "fb-jia"), false, "甲's physical W06 row is gone");
  assert.equal(rows.find((row) => row.id === "fb-yi")?.state, "current", "乙's row remains current");
  const evidence = reopened.evidence();
  assert.equal(evidence.some((row) => row.id === ids.jia), false, "甲's evidence row is physically gone");
  assert.equal(evidence.find((row) => row.id === ids.yi)?.state, "current");
  assert.equal(evidence.find((row) => row.id === ids.photo)?.state, "current");
  const book = new InterestBook(reopened, { now: () => now, timeZone: "Asia/Shanghai" });
  assert.deepEqual(book.feedbackSummary().map((row) => row.targetId), ["watch_8"]);
  assert.deepEqual(book.readPersonalization().interests.map((item) => item.label), ["摄影"]);
  const allText = JSON.stringify(reopened.db.prepare("SELECT * FROM evidence_use").all());
  assert.equal(allText.includes(`${MARK}-JIA-QUOTE`), false, "no forgotten target body copy remains in evidence");
  assert.ok(allText.includes(`${MARK}-YI-QUOTE`), "乙's body copy remains in the shared root");
});

test("F/W12: purpose-scoped forget removes only that purpose; opening forget keeps learning feedback and research control rows", (t) => {
  const { store, now } = fixture(t);
  store.transaction((tx) => {
    tx.db.exec(controlsSchema);
    tx.db.prepare(`INSERT INTO control_grant
      (id, target_id, purpose, state, version, incident_id, event_id, fact_id, granted_at, expires_at, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "grant-watch7-research", "watch_7", "research", "active", 1, "inc-research", "evt-research",
      "fact-research", now, now + 30 * DAY, now, now,
    );
    tx.db.prepare(`INSERT INTO control_decision
      (decision_id, decision_key, scope_ref, binding_epoch, event_id, incident_id, target_id, purpose, action,
       meaning_fingerprint, result, received_at, effective_version, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "decision-watch7-research", "decision-key-research", scopeRef, bindingEpoch, "evt-research", "inc-research",
      "watch_7", "research", "grant", "fingerprint-research", "applied", now, 1, now, now,
    );
    tx.db.prepare(`INSERT INTO control_registration
      (registration_id, registration_key, scope_ref, binding_epoch, decision_id, target_id, purpose,
       grant_revision, policy_revision, state, next_due, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "registration-watch7-research", "registration-key-research", scopeRef, bindingEpoch,
      "decision-watch7-research", "watch_7", "research", 1, 1, "pending", now, now, now,
    );
    tx.db.prepare(`INSERT INTO control_event_slot
      (scope_ref, binding_epoch, event_id, slot, target_id, label, created_at) VALUES (?,?,?,?,?,?,?)`).run(
      scopeRef, bindingEpoch, "evt-research", "slot:1", "watch_7", "Research label", now,
    );
  });
  const forget = requestForget({ store, now, targetId: "watch_7", purpose: "opening" });
  assert.equal(forget.state, "clearing");
  assert.equal(forget.invalidatedEvidence, 0);
  assert.equal(feedbackRows(store).find((row) => row.id === "fb-jia")?.state, "current");
  assert.equal(store.evidence().find((row) => row.rootId === "root-shared" && row.purpose === "feedback.style")?.state, "current");
  assert.equal(store.evidence().find((row) => row.rootId === "root-photo")?.state, "current");
  const retained = () => ({
    grant: Number((store.db.prepare("SELECT count(*) AS n FROM control_grant WHERE target_id = 'watch_7' AND purpose = 'research'").get() as { n: number }).n),
    decision: Number((store.db.prepare("SELECT count(*) AS n FROM control_decision WHERE target_id = 'watch_7' AND purpose = 'research'").get() as { n: number }).n),
    registration: Number((store.db.prepare("SELECT count(*) AS n FROM control_registration WHERE target_id = 'watch_7' AND purpose = 'research'").get() as { n: number }).n),
    slot: Number((store.db.prepare("SELECT count(*) AS n FROM control_event_slot WHERE target_id = 'watch_7'").get() as { n: number }).n),
  });
  assert.deepEqual(retained(), { grant: 1, decision: 1, registration: 1, slot: 1 },
    "opening-only forget retains research control rows and the whole-target event slot");
  runCleanup(store, { now: () => now });
  const status = cleanupStatus(store);
  const run = status.runs.find((entry) => entry.kind === "forget");
  assert.ok(run, "the opening-only forget run exists");
  assert.equal(run.stepsDone, run.stepsTotal, "cleanup verification does not demand removal of intentionally retained learning or research rows");
  assert.ok(!String(run.reason ?? "").startsWith("cleanup_incomplete"),
    "opening-only cleanup is not blocked by retained learning/research rows");
  assert.deepEqual(retained(), { grant: 1, decision: 1, registration: 1, slot: 1 });
  const book = new InterestBook(store, { now: () => now, timeZone: "Asia/Shanghai" });
  assert.deepEqual(book.feedbackSummary().map((row) => row.targetId).sort(), ["watch_7", "watch_8"]);
});

test("F/W12: restore replays a purpose-scoped deletion increment without erasing retained learning", (t) => {
  const { dir, store, now, backup, journal } = fixture(t, { backup: true });
  const forget = requestForget({
    store, now: now + 1_000, targetId: "watch_7", purpose: "opening", journalFile: journal,
  });
  assert.equal(forget.state, "clearing");
  assert.equal(feedbackRows(store).find((row) => row.id === "fb-jia")?.state, "current",
    "opening-only live forget retains learning feedback");
  runCleanup(store, { now: () => now + 1_000 });
  store.close();
  const restoredFile = join(dir, "restored-opening.sqlite");
  const restored = restoreBackup({
    backupFile: backup, targetFile: restoredFile, scopeRef, bindingEpoch, journalFile: journal,
    requiredSeq: latestIncrementSeq(journal), now: () => now + 2_000,
  });
  assert.equal(restored.state, "complete");
  assert.equal(restored.usable, true);
  const copy = LayerStore.open({ file: restoredFile, scopeRef, bindingEpoch, readOnly: true });
  t.after(() => { try { copy.close(); } catch { /* closed */ } });
  assert.equal(feedbackRows(copy).find((row) => row.id === "fb-jia")?.state, "current",
    "the restored backup replays purpose=opening and never deletes retained learning as all");
  assert.equal(Number((copy.db.prepare("SELECT count(*) AS n FROM interest_topic WHERE topic_id = 'topic-photo'").get() as { n: number }).n), 1,
    "the retained independent interest survives restoration");
});

test("F/W12: restore replays expanded alias targets as one attribution scope for a shared control root", (t) => {
  const { dir, file, store, now } = fixture(t);
  store.transaction((tx) => {
    tx.db.exec(controlsSchema);
    tx.db.prepare(`INSERT INTO control_target_map(from_target, to_target, kind, state, created_at, updated_at)
      VALUES (?,?,?,?,?,?)`).run("A", "B", "alias", "active", now, now);
    const recorded = tx.recordContribution({
      rootType: "inbound", rootId: "root-shared-alias", rootVersion: "1", purpose: "observation.control",
      subjectId: "owner", factId: "w02:shared-alias-stop", signal: "stop",
      quoteSpan: "先别推 A 和 B", occurredAt: now,
    });
    assert.ok(recorded.evidence);
    for (const target of ["A", "B"]) {
      tx.db.prepare(`INSERT INTO control_log(incident_id, event_id, input_seq, ordinal, action, target_id,
        source_target, purpose, effective_version, result, reason, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        "inc-shared-alias", "root-shared-alias", 0, 0, "stop", target, target, "opening", 1, "applied", null, now,
      );
      tx.db.prepare("INSERT INTO control_evidence_link(target_id, root_id, purpose, created_at) VALUES (?,?,?,?)")
        .run(target, "root-shared-alias", "control", now);
    }
  });
  const journal = join(dir, "shared-alias-journal.sqlite");
  const backup = join(dir, "shared-alias-backup.sqlite");
  markBackupCheckpoint(store, journal, now);
  copyFileSync(file, backup);
  chmodSync(backup, 0o600);
  const controls = new ControlBook(store, { now: () => now });
  const text = "忘记 A 的全部记录";
  const observed = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "alias-shared-forget", contentFingerprint: "fp:alias-shared-forget",
    receivedAt: now, text, incidentId: "alias-shared-forget",
    controls: [{ kind: "forget", target: "A", purpose: "all", quote: text }],
    catalog: { targets: [{ id: "A" }, { id: "B" }], globalTargets: [], newSlots: [] },
  });
  assert.equal(observed.outcome, "applied");
  const record = observed.results.find((entry) => entry.kind === "forget")!;
  assert.equal(record.result, "applied");
  assert.deepEqual([...(record.forgetTargets ?? [])].sort(), ["A", "B"]);
  assert.ok((record.revokedRootIds ?? []).includes("root-shared-alias"),
    "live W03 forget revokes the control root shared by both expanded alias targets");
  const liveRoot = () => store.evidence().find((row) => row.rootId === "root-shared-alias" && row.signal === "stop");
  assert.notEqual(liveRoot()?.state, "current");
  requestAppliedForgetCleanup({
    store, now: now + 1_000, targetId: "A", purpose: "all", targets: record.forgetTargets,
    wholeTargetControl: true, evidenceRoots: record.revokedRootIds, journalFile: journal,
    reason: "owner_control_forget",
  });
  store.close();
  const restoredFile = join(dir, "restored-shared-alias.sqlite");
  const restored = restoreBackup({
    backupFile: backup, targetFile: restoredFile, scopeRef, bindingEpoch, journalFile: journal,
    requiredSeq: latestIncrementSeq(journal), now: () => now + 2_000,
  });
  assert.equal(restored.state, "complete", JSON.stringify(restored));
  assert.equal(restored.usable, true);
  const copy = LayerStore.open({ file: restoredFile, scopeRef, bindingEpoch, readOnly: true });
  t.after(() => { try { copy.close(); } catch { /* closed */ } });
  const restoredRoot = copy.evidence().find((row) => row.rootId === "root-shared-alias" && row.signal === "stop");
  assert.notEqual(restoredRoot?.state, "current",
    "restore resolves both alias targets together so the captured shared root stays revoked");
});

test("F/W12: reflection-only forget retires experiences backed only by target research evidence", (t) => {
  const { store, now } = fixture(t);
  const evidence = store.transaction((tx) => {
    tx.db.exec(RESEARCH_SCHEMA);
    insertSynthetic(tx.db, "research_subject", {
      subject_id: "subj-reflection-research", kind: "owner_watch", ref: "watch_7",
      label: "REFLECTION-RESEARCH-LABEL", created_at: now, updated_at: now, version: 1,
    });
    insertSynthetic(tx.db, "research_question", {
      question_id: "q-reflection-research", subject_id: "subj-reflection-research",
      hypothesis: "REFLECTION-RESEARCH-HYPOTHESIS", importance: 1, single_source_ok: 0,
      status: "open", claims_json: JSON.stringify([{ claimRef: "c1", text: "REFLECTION-RESEARCH-CLAIM" }]),
      excluded_json: "[]", next_due: now, priority_value: 1, grant_target: "watch_7",
      grant_revision: "1", grant_state: "granted", created_at: now, updated_at: now, version: 1,
    });
    const recorded = tx.recordContribution({
      rootType: "research_source", rootId: "research:q-reflection-research", rootVersion: "v1",
      purpose: "research", subjectId: "q-reflection-research", factId: "c1", signal: "supports",
      quoteSpan: "REFLECTION-RESEARCH-QUOTE", occurredAt: now, expiresAt: now + 7 * DAY,
    });
    assert.ok(recorded.evidence);
    insertSynthetic(tx.db, "research_evidence_link", {
      question_id: "q-reflection-research", claim_ref: "c1",
      canonical_url: "https://alpha.example/updates/alpha", source_id: "source-reflection",
      origin_family: "fam-reflection", lineage: "original", role: "official", role_applicable: 1,
      independent: 1, version: "v1", quote: "REFLECTION-RESEARCH-QUOTE", verdict: "supports",
      evidence_id: recorded.evidence.id, evidence_revision: recorded.evidence.revision,
      state: "current", created_at: now, updated_at: now, row_version: 1,
    });
    return recorded.evidence;
  });
  const reflection = new ReflectionBook(store, { now: () => now });
  const experience = reflection.declareExperience({
    goal: "rank releases", baselineAction: "read_once", chosenAction: "read_three",
    actualAction: "read_three", result: { outcome: "improved", verified: true }, influence: ["tool_preference"],
    experienceId: "exp-reflection-research", conditions: { domain: "release-notes" },
    supportGroups: [[evidence.id]], stage: "trial",
  });
  assert.equal(experience.outcome, "applied");
  assert.ok(reflection.experience("exp-reflection-research"));
  const forget = requestForget({ store, now, targetId: "watch_7", purpose: "reflection" });
  assert.equal(forget.state, "clearing");
  assert.equal(reflection.experience("exp-reflection-research"), undefined,
    "a reflection-only forget retires an experience backed only by the target's W08 research evidence");
  assert.equal(store.evidence().find((row) => row.id === evidence.id)?.state, "current",
    "the W08 evidence itself remains current for the reflection-only data purpose");
});

test("F/W12: research evidence for another subject on a control-linked root keeps the root shared", (t) => {
  const { store, now } = fixture(t);
  const ids = store.transaction((tx) => {
    tx.db.exec(controlsSchema);
    const a = tx.recordContribution({
      rootType: "inbound", rootId: "root-research-shared", rootVersion: "1", purpose: "research",
      subjectId: "A", factId: "fact-shared-A", signal: "supports", quoteSpan: "QUOTE-A", occurredAt: now,
    });
    const b = tx.recordContribution({
      rootType: "inbound", rootId: "root-research-shared", rootVersion: "1", purpose: "research",
      subjectId: "B", factId: "fact-shared-B", signal: "supports", quoteSpan: "QUOTE-B", occurredAt: now,
    });
    assert.ok(a.evidence && b.evidence);
    tx.db.prepare("INSERT INTO control_evidence_link(target_id, root_id, purpose, created_at) VALUES (?,?,?,?)")
      .run("A", "root-research-shared", "control", now);
    return { a: a.evidence.id, b: b.evidence.id };
  });
  const forget = requestForget({ store, now, targetId: "A", purpose: "research" });
  assert.equal(forget.state, "clearing");
  const state = (id: string) => (store.db.prepare("SELECT state FROM evidence_use WHERE id = ?").get(id) as { state: string } | undefined)?.state;
  assert.notEqual(state(ids.a), "current");
  assert.equal(state(ids.b), "current", "evidence for another explicit subject makes the root shared and survives");
  runCleanup(store, { now: () => now });
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM evidence_use WHERE id = ? AND state = 'current'").get(ids.b) as { n: number }).n), 1);
});

test("F/W12: scoped whole-control replay preserves out-of-scope delegation tombstones", (t) => {
  const { dir, file, store, now } = fixture(t);
  const controls = new ControlBook(store, { now: () => now });
  assert.equal(controls.grant({
    target: "watch_7", purpose: "research", evidence: { eventId: "seed-grant:watch_7", quote: "授权 watch_7" },
    expiresAt: now + 30 * DAY,
  }).result, "applied");
  const delegateText = "帮我查 watch_7 的公开更新";
  const evidenceId = store.transaction((tx) => {
    tx.db.prepare(`INSERT INTO control_decision(decision_id, decision_key, scope_ref, binding_epoch, event_id,
      incident_id, input_seq, target_id, purpose, action, quote_span, meaning_fingerprint, result,
      received_at, effective_version, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "dec-restore", "key-restore", scopeRef, bindingEpoch, "root-deleg-restore", "inc-restore", 1,
      "watch_7", "research", "delegate", delegateText, "fp-restore", "applied", now, 1, now, now,
    );
    tx.db.prepare(`INSERT INTO control_log(incident_id, event_id, input_seq, ordinal, action, target_id,
      source_target, purpose, effective_version, result, reason, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "inc-restore", "root-deleg-restore", 1, 0, "delegate", "watch_7", "watch_7", "research", 1, "applied", null, now,
    );
    tx.db.prepare("INSERT INTO control_evidence_link(target_id, root_id, purpose, created_at) VALUES (?,?,?,?)")
      .run("watch_7", "root-deleg-restore", "research", now);
    const recorded = tx.recordContribution({
      rootType: "inbound", rootId: "root-deleg-restore", rootVersion: "1", purpose: "observation.request",
      subjectId: "owner", factId: "w02:deleg-restore", signal: "delegate", quoteSpan: delegateText, occurredAt: now,
    });
    assert.ok(recorded.evidence);
    return recorded.evidence.id;
  });
  const journal = join(dir, "tombstone-journal.sqlite");
  const backup = join(dir, "tombstone-backup.sqlite");
  markBackupCheckpoint(store, journal, now);
  copyFileSync(file, backup);
  chmodSync(backup, 0o600);
  const forgetOpening = "忘记 watch_7 的开场资料";
  const opening = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "tombstone-opening", contentFingerprint: "fp:tombstone-opening",
    receivedAt: now, text: forgetOpening, incidentId: "tombstone-opening",
    controls: [{ kind: "forget", target: "watch_7", purpose: "opening", quote: forgetOpening }],
    catalog: { targets: [{ id: "watch_7" }, { id: "watch_8" }], globalTargets: [], newSlots: [] },
  });
  assert.equal(opening.outcome, "applied");
  const record = opening.results.find((entry) => entry.kind === "forget")!;
  assert.equal(Number((store.db.prepare(
    "SELECT count(*) AS n FROM control_grant WHERE target_id = 'watch_7'").get() as { n: number }).n), 0,
  "live opening-only forget removes active authority");
  assert.equal(store.evidence().find((row) => row.id === evidenceId)?.state, "current");
  requestAppliedForgetCleanup({
    store, now: now + 1_000, targetId: "watch_7", purpose: "opening",
    targets: record.forgetTargets, wholeTargetControl: true, evidenceRoots: record.revokedRootIds,
    journalFile: journal, reason: "owner_control_forget",
  });
  store.close();
  const restoredFile = join(dir, "restored-tombstone.sqlite");
  const restored = restoreBackup({
    backupFile: backup, targetFile: restoredFile, scopeRef, bindingEpoch, journalFile: journal,
    requiredSeq: latestIncrementSeq(journal), now: () => now + 2_000,
  });
  assert.equal(restored.state, "complete", JSON.stringify(restored));
  assert.equal(restored.usable, true);
  const copy = LayerStore.open({ file: restoredFile, scopeRef, bindingEpoch, now: () => now + 2_000 });
  t.after(() => { try { copy.close(); } catch { /* closed */ } });
  assert.equal(Number((copy.db.prepare(
    "SELECT count(*) AS n FROM control_grant WHERE target_id = 'watch_7'").get() as { n: number }).n), 0,
  "restore still removes the whole target's active authority");
  assert.equal(Number((copy.db.prepare(
    "SELECT count(*) AS n FROM control_decision WHERE target_id = 'watch_7' AND purpose = 'research'"
  ).get() as { n: number }).n), 1, "out-of-scope research decision tombstone survives restore");
  assert.equal(Number((copy.db.prepare(
    "SELECT count(*) AS n FROM control_evidence_link WHERE target_id = 'watch_7' AND root_id = 'root-deleg-restore'"
  ).get() as { n: number }).n), 1, "the generic evidence link survives restore");
  const restoredLog = copy.db.prepare(
    "SELECT target_id FROM control_log WHERE event_id = 'root-deleg-restore' AND action = 'delegate'"
  ).get() as { target_id: string | null } | undefined;
  assert.equal(restoredLog?.target_id, "watch_7", "out-of-scope delegation log attribution survives restore");
  assert.equal(copy.evidence().find((row) => row.id === evidenceId)?.state, "current");
  const recovered = new ControlBook(copy, { now: () => now + 2_000 });
  const forgetAll = "忘记 watch_7 的全部资料";
  const all = recovered.observe({
    sourceNamespace: "pet", sourceMessageId: "tombstone-all", contentFingerprint: "fp:tombstone-all",
    receivedAt: now + 2_000, text: forgetAll, incidentId: "tombstone-all",
    controls: [{ kind: "forget", target: "watch_7", purpose: "all", quote: forgetAll }],
    catalog: { targets: [{ id: "watch_7" }, { id: "watch_8" }], globalTargets: [], newSlots: [] },
  });
  assert.equal(all.results?.[0]?.result, "applied");
  assert.notEqual(copy.evidence().find((row) => row.id === evidenceId)?.state, "current",
    "the later all-purpose forget can still revoke the retained delegation quote after restore");
});

test("F/W12: target forget resolves question research evidence and invalidates dependent experiences", (t) => {
  const { store, now } = fixture(t);
  const evidence = store.transaction((tx) => {
    tx.db.exec(RESEARCH_SCHEMA);
    const recorded = tx.recordContribution({
      rootType: "research_source", rootId: "research:q-forget-research", rootVersion: "v1", purpose: "research",
      subjectId: "q-forget-research", factId: "c1", signal: "supports",
      quoteSpan: "FORGOTTEN-RESEARCH-QUOTE", occurredAt: now, expiresAt: now + 7 * DAY,
    });
    assert.ok(recorded.evidence);
    insertSynthetic(tx.db, "research_subject", {
      subject_id: "q-forget-research", kind: "topic", ref: "watch_7",
      label: "PRIVATE-RESEARCH-LABEL", created_at: now, updated_at: now, version: 1,
    });
    insertSynthetic(tx.db, "research_subject", {
      subject_id: "subj-separate", kind: "owner_watch", ref: "subject-separate",
      label: "PRIVATE-SEPARATE-LABEL", created_at: now, updated_at: now, version: 1,
    });
    insertSynthetic(tx.db, "research_subject", {
      subject_id: "subj-shared", kind: "owner_watch", ref: "shared-ref",
      label: "PRIVATE-SHARED-LABEL", created_at: now, updated_at: now, version: 1,
    });
    insertSynthetic(tx.db, "research_question", {
      question_id: "q-forget-research", subject_id: "q-forget-research",
      hypothesis: "PRIVATE-RESEARCH-HYPOTHESIS", domain: "PRIVATE-RESEARCH-DOMAIN",
      importance: 1, single_source_ok: 0, status: "open",
      claims_json: JSON.stringify([{ claimRef: "c1", text: "PRIVATE-RESEARCH-CLAIM" }]),
      excluded_json: JSON.stringify(["PRIVATE-RESEARCH-EXCLUDED"]),
      gap_summary: "PRIVATE-RESEARCH-GAP", last_reason: "PRIVATE-RESEARCH-LAST",
      next_reason: "PRIVATE-RESEARCH-NEXT", priority_reason: "PRIVATE-RESEARCH-PRIORITY",
      saved_reason: "PRIVATE-RESEARCH-SAVED", change_reason: "PRIVATE-RESEARCH-CHANGE",
      gap_ref: "PRIVATE-RESEARCH-GAPREF", next_due: now,
      priority_value: 1, grant_target: "watch_7", grant_revision: "1", grant_state: "granted",
      created_at: now, updated_at: now, version: 1,
    });
    insertSynthetic(tx.db, "research_question", {
      question_id: "q-forget-grant-separate", subject_id: "subj-separate",
      hypothesis: "PRIVATE-SEPARATE-HYPOTHESIS", importance: 1, single_source_ok: 0,
      status: "open", claims_json: "[]", excluded_json: "[]", next_due: now,
      priority_value: 1, grant_target: "watch_7", grant_revision: "1", grant_state: "granted",
      created_at: now, updated_at: now, version: 1,
    });
    insertSynthetic(tx.db, "research_question", {
      question_id: "q-forget-shared", subject_id: "subj-shared",
      hypothesis: "PRIVATE-SHARED-HYPOTHESIS", importance: 1, single_source_ok: 0,
      status: "open", claims_json: "[]", excluded_json: "[]", next_due: now,
      priority_value: 1, grant_target: "watch_7", grant_revision: "1", grant_state: "granted",
      created_at: now, updated_at: now, version: 1,
    });
    insertSynthetic(tx.db, "research_question", {
      question_id: "q-keep-shared", subject_id: "subj-shared",
      hypothesis: "UNRELATED-QUESTION-HYPOTHESIS", importance: 1, single_source_ok: 0,
      status: "open", claims_json: "[]", excluded_json: "[]", next_due: now,
      priority_value: 1, grant_target: "other_target", grant_revision: "1", grant_state: "granted",
      created_at: now, updated_at: now, version: 1,
    });
    insertSynthetic(tx.db, "research_round", {
      round_id: "round-forget-research", question_id: "q-forget-research", round_number: 1,
      status: "finished", outcome: "found", subject: "PRIVATE-RESEARCH-ROUND", grant_revision: "1",
      claim_ids_json: JSON.stringify(["PRIVATE-RESEARCH-CLAIM-ID"]),
      source_plan_json: JSON.stringify(["PRIVATE-RESEARCH-PLANS"]),
      excluded_json: JSON.stringify(["PRIVATE-RESEARCH-ROUND-EXCLUDED"]),
      gap_json: JSON.stringify(["PRIVATE-RESEARCH-ROUND-GAP"]),
      next_reason: "PRIVATE-RESEARCH-ROUND-NEXT", cursor_before: "PRIVATE-RESEARCH-CURSOR-BEFORE",
      cursor_after: "PRIVATE-RESEARCH-CURSOR-AFTER", budget_refs_json: "[]",
      items_json: JSON.stringify([{ text: "PRIVATE-RESEARCH-ITEM" }]),
      candidates_json: JSON.stringify([{ text: "PRIVATE-RESEARCH-CANDIDATE" }]),
      started_at: now, finished_at: now, version: 1,
    });
    insertSynthetic(tx.db, "research_reputation_event", {
      event_id: "rep-forget-research", source_id: "source-forget-research", origin_family: "fam-forget",
      result_id: "result-forget", kind: "confirmation", observed_at: now, weight: 1, state: "current",
      question_id: "q-forget-research", created_at: now, updated_at: now, version: 1,
    });
    insertSynthetic(tx.db, "research_source_reputation", {
      source_id: "source-forget-research", origin_family: "fam-forget", score_milli: 600,
      events: 1, positive: 1, negative: 0, updated_at: now, version: 1,
    });
    insertSynthetic(tx.db, "research_reputation_event", {
      event_id: "rep-unrelated-source", source_id: "source-unrelated", origin_family: "fam-unrelated",
      result_id: "result-unrelated", kind: "confirmation", observed_at: now, weight: 1, state: "current",
      question_id: "q-unrelated", created_at: now, updated_at: now, version: 1,
    });
    insertSynthetic(tx.db, "research_source_reputation", {
      source_id: "source-unrelated", origin_family: "fam-unrelated", score_milli: 600,
      events: 1, positive: 1, negative: 0, updated_at: now, version: 1,
    });
    insertSynthetic(tx.db, "research_evidence_link", {
      question_id: "q-forget-research", claim_ref: "c1", canonical_url: "https://alpha.example/updates/alpha",
      source_id: "source-forget", origin_family: "fam-forget", lineage: "original", role: "official",
      role_applicable: 1, independent: 1, version: "v1", quote: "FORGOTTEN-RESEARCH-QUOTE",
      verdict: "supports", evidence_id: recorded.evidence.id, evidence_revision: recorded.evidence.revision,
      state: "current", created_at: now, updated_at: now, row_version: 1,
    });
    return recorded.evidence;
  });
  const reflection = new ReflectionBook(store, { now: () => now });
  const experience = reflection.declareExperience({
    goal: "verify release", baselineAction: "read_once", chosenAction: "read_three",
    actualAction: "read_three", result: { outcome: "improved", verified: true }, influence: ["tool_preference"],
    experienceId: "exp-research-forget", conditions: { domain: "release-notes" },
    supportGroups: [[evidence.id]], stage: "trial",
  });
  assert.equal(experience.outcome, "applied");
  assert.ok(reflection.experience("exp-research-forget"));
  const research = new ResearchBook(store, { now: () => now, sources: {} as never });
  assert.equal(research.question("q-forget-research")?.label, "PRIVATE-RESEARCH-LABEL");
  assert.equal(JSON.stringify(research.question("q-forget-research")).includes("PRIVATE-RESEARCH"), true,
    "the fixture exposes owner-derived research fields before forget");

  const forget = requestForget({ store, now, targetId: "watch_7", purpose: "all" });
  assert.equal(forget.state, "clearing");
  const evidenceState = (store.db.prepare("SELECT state FROM evidence_use WHERE id = ?").get(evidence.id) as { state: string } | undefined)?.state;
  assert.equal(evidenceState, "invalid", "the question's W01 research evidence is revoked immediately");
  assert.equal(reflection.experience("exp-research-forget"), undefined,
    "an experience supported solely by the forgotten research evidence is unreadable immediately");
  const question = store.db.prepare("SELECT status, hypothesis, grant_state FROM research_question WHERE question_id = ?")
    .get("q-forget-research") as { status: string; hypothesis: string; grant_state: string };
  assert.equal(question.status, "closed");
  assert.equal(question.hypothesis, "");
  assert.equal(question.grant_state, "revoked");
  const link = store.db.prepare("SELECT quote FROM research_evidence_link WHERE question_id = ?").get("q-forget-research") as { quote: string | null };
  assert.equal(link.quote, null, "the research evidence link no longer exposes the forgotten quote");
  const sanitized = research.question("q-forget-research");
  assert.ok(sanitized, "the sanitized closed question remains addressable for audit");
  assert.equal(JSON.stringify(sanitized).includes("PRIVATE-RESEARCH"), false,
    "W08 public question reads expose no owner-derived hypothesis, claims, exclusions, gap, priority or round text");
  assert.equal(sanitized.label, "");
  const subject = research.subjects().find((row) => row.subjectId === "q-forget-research");
  assert.ok(subject);
  assert.equal(subject.label, "");
  assert.equal(subject.ref, "forgotten:q-forget-research");
  const grantSelected = research.question("q-forget-grant-separate");
  assert.ok(grantSelected);
  assert.equal(grantSelected.label, "",
    "a grant-selected question's subject is redacted even when subjectRef differs from grantTarget");
  assert.equal(JSON.stringify(grantSelected).includes("PRIVATE"), false);
  assert.equal(research.subjects().find((row) => row.subjectId === "subj-separate")?.ref, "forgotten:subj-separate");
  const sharedForgotten = research.question("q-forget-shared");
  assert.ok(sharedForgotten);
  assert.equal(sharedForgotten.label, "", "a forgotten question moves to an opaque subject when the subject is shared");
  const unrelatedQuestion = research.question("q-keep-shared");
  assert.ok(unrelatedQuestion);
  assert.equal(unrelatedQuestion.label, "PRIVATE-SHARED-LABEL", "an unrelated question sharing the subject keeps its label");
  assert.equal(unrelatedQuestion.hypothesis, "UNRELATED-QUESTION-HYPOTHESIS");
  assert.equal(research.subjects().find((row) => row.subjectId === "subj-shared")?.label, "PRIVATE-SHARED-LABEL");
  assert.equal(research.subjects().find((row) => row.subjectId === "forgotten-subject:subj-shared")?.ref, "forgotten:subj-shared");
  const savedRound = research.rounds("q-forget-research")[0]!;
  assert.equal(JSON.stringify(savedRound).includes("PRIVATE-RESEARCH"), false,
    "W08 round reads expose no owner-derived subject, cursor, plan, items or candidates");
  assert.equal(Number((store.db.prepare(
    "SELECT count(*) AS n FROM research_reputation_event WHERE event_id = 'rep-forget-research' AND state = 'current'"
  ).get() as { n: number }).n), 0, "the forgotten question's reputation event is invalid");
  const forgottenReputation = research.reputation("source-forget-research");
  assert.equal(forgottenReputation?.events, 0, "the affected source reputation is recomputed");
  assert.equal(forgottenReputation?.score, null);
  assert.equal(forgottenReputation?.positive, 0);
  const unrelatedReputation = research.reputation("source-unrelated");
  assert.equal(unrelatedReputation?.events, 1, "an unrelated question's reputation event survives");
  assert.equal(unrelatedReputation?.score, 0.6);

  runCleanup(store, { now: () => now });
  const run = cleanupStatus(store).runs.find((entry) => entry.kind === "forget");
  assert.ok(run && run.stepsDone === run.stepsTotal, "the research-target forget cleanup completes");
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM evidence_use WHERE id = ?").get(evidence.id) as { n: number }).n), 0,
    "the invalid research evidence row is physically removed by W12");
});

test("F/W12: restore replays expanded targets and W03 whole-control deletion without losing purpose", (t) => {
  const { dir, file, store, now } = fixture(t);
  const controls = new ControlBook(store, { now: () => now });
  for (const target of ["A", "B"]) {
    const grant = controls.grant({
      target, purpose: "research", evidence: { eventId: "seed-grant:" + target, quote: "授权 " + target },
      expiresAt: now + 30 * DAY,
    });
    assert.equal(grant.result, "applied");
  }
  store.transaction((tx) => {
    tx.db.prepare(`INSERT INTO control_target_map(from_target, to_target, kind, state, created_at, updated_at)
      VALUES (?,?,?,?,?,?)`).run("A", "B", "alias", "active", now, now);
  });
  const journal = join(dir, "alias-journal.sqlite");
  const backup = join(dir, "alias-backup.sqlite");
  markBackupCheckpoint(store, journal, now);
  copyFileSync(file, backup);
  chmodSync(backup, 0o600);
  const text = "忘记 A 的开场资料";
  const observed = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "alias-forget", contentFingerprint: "fp:alias-forget",
    receivedAt: now, text, incidentId: "alias-forget",
    controls: [{ kind: "forget", target: "A", purpose: "opening", quote: text }],
    catalog: { targets: [{ id: "A" }, { id: "B" }], globalTargets: [], newSlots: [] },
  });
  assert.equal(observed.outcome, "applied");
  const forget = observed.results.find((entry) => entry.kind === "forget")!;
  assert.equal(forget.result, "applied");
  assert.deepEqual([...(forget.forgetTargets ?? [])].sort(), ["A", "B"],
    "W03 captures every alias-expanded target for deletion journal replay");
  assert.equal(Number((store.db.prepare(
    "SELECT count(*) AS n FROM control_grant WHERE target_id IN ('A','B')").get() as { n: number }).n), 0,
  "live W03 forget removes the whole control surface of both expanded targets");
  assert.equal(feedbackRows(store).find((row) => row.id === "fb-jia")?.state, "current",
    "the opening-only data purpose retains W06 learning");
  requestAppliedForgetCleanup({
    store, now: now + 1_000, targetId: "A", purpose: "opening", targets: forget.forgetTargets,
    wholeTargetControl: true, evidenceRoots: forget.revokedRootIds, journalFile: journal,
    reason: "owner_control_forget",
  });
  store.close();
  const restoredFile = join(dir, "restored-alias.sqlite");
  const restored = restoreBackup({
    backupFile: backup, targetFile: restoredFile, scopeRef, bindingEpoch, journalFile: journal,
    requiredSeq: latestIncrementSeq(journal), now: () => now + 2_000,
  });
  assert.equal(restored.state, "complete", JSON.stringify(restored));
  assert.equal(restored.usable, true);
  const copy = LayerStore.open({ file: restoredFile, scopeRef, bindingEpoch, readOnly: true });
  t.after(() => { try { copy.close(); } catch { /* closed */ } });
  assert.equal(Number((copy.db.prepare(
    "SELECT count(*) AS n FROM control_grant WHERE target_id IN ('A','B')").get() as { n: number }).n), 0,
  "restored deletion increment removes both expanded targets' whole control surface");
  assert.equal(feedbackRows(copy).find((row) => row.id === "fb-jia")?.state, "current",
    "the same replay keeps the original purpose's retained learning");
});

test("F/W12: a colon-containing target id replays only its own forget marks", (t) => {
  const { store, now } = fixture(t);
  const insertFeedback = (id: string, target: string, root: string) => insertSynthetic(store.db, "interest_feedback", {
    id, subject: "owner", target_id: target, axis: "style", value: "positive",
    root_type: "inbound", root_id: root, root_version: "1", purpose: "feedback.style",
    occurred_at: now, local_date: "2027-01-04", evidence_expires_at: now + 7 * DAY,
    stat_expires_at: now + 30 * DAY, rule_version: "c07@1.0", state: "current", created_at: now, updated_at: now,
  });
  insertFeedback("fb-colon-target", "T:followup", "root-colon-target");
  insertFeedback("fb-colon-independent", "followup", "root-colon-independent");
  const targetState = (id: string) => (store.db.prepare("SELECT state FROM interest_feedback WHERE id = ?")
    .get(id) as { state: string } | undefined)?.state;
  const forget = requestForget({ store, now: now + 1_000, targetId: "T:followup", purpose: "all" });
  assert.equal(forget.state, "clearing");
  assert.equal(targetState("fb-colon-independent"), "current", "request-time scoping does not touch the independent target");
  runCleanup(store, { now: () => now + 1_000 });
  assert.equal(targetState("fb-colon-independent"), "current", "cleanup replay does not erase the independent followup target");
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM interest_feedback WHERE target_id = 'T:followup'").get() as { n: number }).n), 0,
    "the colon-containing target is physically cleaned");
  const run = cleanupStatus(store).runs.find((entry) => entry.kind === "forget");
  assert.ok(run && run.stepsDone === run.stepsTotal, "the colon-target cleanup completes");
});

test("F/W12: a restored backup replays the target-scoped deletion increment; the old shared-root backup cannot revive甲", (t) => {
  const { dir, store, now, ids, backup, journal } = fixture(t, { backup: true });
  const forget = requestForget({
    store, now: now + 1_000, targetId: "watch_7", purpose: "all", journalFile: journal,
  });
  assert.equal(forget.state, "clearing");
  runCleanup(store, { now: () => now + 1_000 });
  store.close();
  const restoredFile = join(dir, "restored.sqlite");
  const restored = restoreBackup({
    backupFile: backup, targetFile: restoredFile, scopeRef, bindingEpoch, journalFile: journal,
    requiredSeq: latestIncrementSeq(journal), now: () => now + 2_000,
  });
  assert.equal(restored.state, "complete");
  assert.equal(restored.usable, true);
  const copy = LayerStore.open({ file: restoredFile, scopeRef, bindingEpoch, readOnly: true });
  t.after(() => { try { copy.close(); } catch { /* closed */ } });
  // The deletion increment re-applied the target scope.
  const rows = copy.db.prepare("SELECT id, target_id, state FROM interest_feedback ORDER BY id").all() as { id: string; target_id: string; state: string }[];
  assert.notEqual(rows.find((row) => row.id === "fb-jia")?.state, "current", "甲 is not revived");
  assert.equal(rows.find((row) => row.id === "fb-yi")?.state, "current", "乙 survives the restore");
  const evidence = copy.evidence();
  assert.notEqual(evidence.find((row) => row.id === ids.jia)?.state, "current");
  assert.equal(evidence.find((row) => row.id === ids.yi)?.state, "current");
  assert.equal(evidence.find((row) => row.id === ids.photo)?.state, "current");
  const book = new InterestBook(copy, { now: () => now + 2_000, timeZone: "Asia/Shanghai" });
  assert.deepEqual(book.feedbackSummary().map((row) => row.targetId), ["watch_8"]);
  assert.deepEqual(book.readPersonalization().interests.map((item) => item.label), ["摄影"]);
});
