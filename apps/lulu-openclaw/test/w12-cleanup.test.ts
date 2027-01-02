import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ControlBook, LayerStore } from "../core/index.ts";
import { RESEARCH_SCHEMA } from "../core/research/schema.ts";
import { REFLECTION_SCHEMA } from "../core/reflection/schema.ts";
import { OPENINGS_SCHEMA } from "../core/openings/schema.ts";
import { ensurePublicationSchema } from "../src/publication/schema.ts";
import {
  cleanupStatus, markCleanupCopy, requestForget, restoreBackup, runCleanup, runExpiryCleanup,
} from "../src/migration/index.ts";
import { CLEANUP_COPY_CATEGORIES } from "../src/migration/schema.ts";
import { interestsSchema } from "../core/interests/schema.ts";
import { insertSynthetic } from "./w12-fixtures.ts";
import { privateDir, startAt } from "../core/test/store-support.ts";

const scopeRef = "scope-cleanup";
const bindingEpoch = "binding-cleanup";
const MARKER = "F3-FORGOTTEN-MARKER";

function allText(db: DatabaseSync): string {
  const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[])
    .map((row) => row.name).filter((name) => !name.startsWith("sqlite_"));
  let text = "";
  for (const table of tables) {
    for (const row of db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]) {
      text += JSON.stringify(row);
    }
  }
  return text;
}

function fixture(t: Parameters<typeof privateDir>[0]) {
  const dir = privateDir(t, "lulu-w12-cleanup-");
  const file = join(dir, "live.sqlite");
  const now = startAt;
  const store = LayerStore.open({
    file, scopeRef, bindingEpoch, sessionEpoch: "s1", timeZone: "Asia/Shanghai", create: true, now: () => now,
  });
  let roots: Record<string, string> = {};
  store.transaction((tx) => {
    const contribution = (rootId: string, excerpt: string) => {
      const result = tx.recordContribution({
        rootType: "inbound", rootId, rootVersion: "1", purpose: "learning", subjectId: "h-target", factId: "fact:" + rootId,
        signal: "explicit", excerpt, occurredAt: now, expiresAt: now + 7 * 86_400_000,
      });
      if (!result.evidence) throw Error("fixture evidence missing");
      return result.evidence;
    };
    const e1 = contribution("root-e1", `${MARKER}-e1`);
    const e2 = contribution("root-e2", `${MARKER}-e2`);
    const e3 = contribution("root-e3", "independent-e3");
    const z = contribution("root-z", "unrelated-z");
    const d1 = tx.addDerived({
      type: "summary.v1", id: "d1", payload: { marker: `${MARKER}-d1` },
      groups: [[{ kind: "evidence", id: e1.id, revision: e1.revision }]],
    });
    if (!d1.object) throw Error("fixture d1 missing");
    tx.addDerived({
      type: "summary.v1", id: "h", payload: { marker: `${MARKER}-h` },
      groups: [
        [{ kind: "evidence", id: e1.id, revision: e1.revision }, { kind: "evidence", id: e2.id, revision: e2.revision }],
        [{ kind: "derived", id: d1.object.id, revision: d1.object.revision }],
      ],
    });
    tx.addDerived({ type: "summary.v1", id: "z", payload: { marker: "UNRELATED-Z-MARKER" }, groups: [[{ kind: "evidence", id: z.id, revision: z.revision }]] });
    roots = { e1: "root-e1", e2: "root-e2", e3: "root-e3", z: "root-z" };
  });
  const controls = new ControlBook(store, { now: () => now });
  const grant = controls.grant({
    target: "h-target", purpose: "opening", evidence: { eventId: roots.e1!, quote: "关注" },
    ownerText: "关注", expiresAt: now + 14 * 86_400_000,
  });
  assert.equal(grant.result, "applied");
  // Research/reflection/opening/publication drafts with the forget marker.
  const db = store.db;
  db.exec(interestsSchema);
  db.exec(RESEARCH_SCHEMA);
  insertSynthetic(db, "research_subject", { subject_id: "subject:1", kind: "owner_watch", ref: roots.e1!, label: "topic", created_at: now, updated_at: now, version: 1 });
  insertSynthetic(db, "research_question", {
    question_id: "question:1", subject_id: "subject:1", hypothesis: `${MARKER}-hypothesis`, claims_json: "[]", excluded_json: "[]",
    grant_target: roots.e1!, grant_revision: "v1", grant_state: "granted", created_at: now, updated_at: now, version: 1,
  });
  insertSynthetic(db, "research_document", { question_id: "question:1", canonical_url: "https://example.org/a", version: "v1", lineage: "origin", role: "shared", role_scope_json: "{}", record_json: JSON.stringify({ marker: `${MARKER}-doc` }), state: "invalid", created_at: now, updated_at: now, row_version: 1 });
  db.exec(REFLECTION_SCHEMA);
  insertSynthetic(db, "reflection_experience", {
    experience_id: "exp-1", revision: 1, goal: "opening.competition", conditions_json: "{}", baseline_action: "a", chosen_action: "b",
    actual_action: "b", result_json: "{}", support_groups_json: JSON.stringify([[{ kind: "evidence", id: roots.e1!, revision: 1 }]]),
    applicability_json: "{}", influence_json: "{}", stage: "trial", status: "trial", created_at: now, updated_at: now,
  });
  insertSynthetic(db, "reflection_trial", { trial_id: "trial:1", experience_id: "exp-1", task_id: "task:1", goal: "opening.competition", conditions_json: "{}", chosen_action: "b", actual_action: "b", result_outcome: "ok", result_verified: 1, result_json: JSON.stringify({ marker: `${MARKER}-trial` }), applicability_json: "{}", comparable: 1, baseline_present: 1, action_changed: 1, qualifies: 1, reason: "ok", independent_sample: 1, occurred_at: now, created_at: now });
  insertSynthetic(db, "reflection_strategy_suggestion", { suggestion_id: "suggestion:1", target: "opening.competition", experience_id: "exp-1", trigger: "manual", input_versions_digest: "d", kind: "change_source", reason: "r", payload_json: JSON.stringify({ marker: `${MARKER}-suggestion` }), priority: 1, owner_requested: 0, status: "proposed", review_id: "r1", created_at: now });
  db.exec(OPENINGS_SCHEMA);
  insertSynthetic(db, "opening_candidate", { candidate_id: "cand:1", version: "v1", content_event_id: "c1", content_key: "key:1", origin: "owner_update", purpose: "opening", target: "h-target", class_id: "class", valid_until: now - 1, title: `${MARKER}-title`, body: `${MARKER}-body`, state: "current", registered_at: now, updated_at: now });
  insertSynthetic(db, "opening_proposal", { proposal_id: "proposal:1", decision_id: "decision:1", candidate_id: "cand:1", content_event_id: "c1", version: "v1", content_key: "key:1", origin: "owner_update", class_id: "class", text: `${MARKER}-proposal`, created_at: now, expires_at: now - 1, state: "proposed", snapshot_json: JSON.stringify({ marker: `${MARKER}-snapshot` }), updated_at: now });
  ensurePublicationSchema(db);
  insertSynthetic(db, "publication_reference", { reference_id: "ref:1", attempt_id: "att:1", content_event_id: "c1", effective_version: "v1", platform_message_id: `${MARKER}-platform`, channel: "openclaw-weixin", account_id: "bot", provenance: "host", trusted: 1, created_at: now, expires_at: now - 1 });
  // Unrelated W06 note-like idea and a host notes file must survive.
  insertSynthetic(db, "interest_topic", { topic_id: "topic-z", subject: "owner", label: "unrelated", label_key: "unrelated", origin: "owner_inferred", created_at: now, updated_at: now });
  insertSynthetic(db, "lulu_idea", { idea_id: "idea-z", subject: "lulu", topic_id: "topic-z", label: "UNRELATED-NOTE-MARKER", origin: "curiosity", novelty: 0.5, support: "[]", state: "active", expires_at: now + 7 * 86_400_000, created_at: now, updated_at: now });
  insertSynthetic(db, "interest_contribution", { id: "expired-contribution", subject: "owner", topic_id: "topic-z", root_type: "inbound", root_id: "root-old", root_version: "1", purpose: "interest.observed", fact_id: "fact-old", signal: "explicit", attribution: "owner", counted: 1, quote_span: `${MARKER}-expired-quote`, occurred_at: now - 10 * 86_400_000, local_date: "2026-12-01", evidence_expires_at: now - 1, stat_expires_at: now + 1, rule_version: "c07@1.0", state: "current", created_at: now, updated_at: now });
  const note = join(dir, "host-notes.txt");
  writeFileSync(note, "host note marker HOST-NOTE-MARKER\n", { mode: 0o600 });
  const backup = join(dir, "backup.sqlite");
  copyFileSync(file, backup);
  chmodSync(backup, 0o600);
  return { dir, file, store, now, roots, backup, note };
}

test("P12.b whole forget denies immediately, survives interruption, restarts cleanup and never reports complete while copies are unverified", (t) => {
  const { dir, file, store, now, roots, backup, note } = fixture(t);
  const before = allText(store.db);
  assert.ok(before.includes(MARKER));
  assert.ok(store.currentDerived("h"));
  const forget = requestForget({
    store, now, targetId: "h-target", evidenceRoots: [roots.e1!, roots.e2!], experienceIds: ["exp-1"],
  });
  assert.equal(forget.state, "clearing");
  assert.ok(forget.invalidatedEvidence >= 2);
  // Immediate deny happens before any physical cleanup: the invalid evidence
  // row is still present, but no longer current and the grant is gone.
  assert.equal(store.currentDerived("h"), undefined);
  assert.equal(store.currentDerived("d1"), undefined);
  assert.ok(store.currentDerived("z"), "unrelated derived z stays current");
  const evidence = store.evidence();
  assert.ok(evidence.some((row) => row.rootId === roots.e1 && row.state === "invalid"));
  const evaluation = new ControlBook(store, { now: () => now }).evaluate({ target: "h-target", purpose: "opening" });
  assert.notEqual(evaluation.allowed, true, "an opening is denied before physical cleanup");
  assert.ok(allText(store.db).includes(`${MARKER}-h`), "physical cleanup has not started yet");
  const statusBefore = cleanupStatus(store);
  assert.equal(statusBefore.state, "clearing");
  assert.ok(statusBefore.unverifiedCopies.includes("backup"));
  assert.ok(statusBefore.unverifiedCopies.includes("logs"));
  assert.ok(statusBefore.unverifiedCopies.includes("cache"));
  assert.ok(statusBefore.unverifiedCopies.includes("metrics"));

  // Interrupt after two steps: progress is durable.
  const partialRun = runCleanup(store, { now: () => now, haltAfter: 2 });
  assert.equal(partialRun.halted, true);
  const half = cleanupStatus(store);
  assert.equal(half.state, "clearing");
  assert.equal(half.runs[0]?.stepsDone, 2);
  assert.equal(half.runs[0]?.stepsTotal, 8);
  assert.ok(allText(store.db).includes(`${MARKER}-expired-quote`), "expired W06 excerpt is still not cleaned at the half-way point");
  assert.equal(store.evidence().some((row) => row.rootId === roots.e1), false, "invalid evidence rows were physically removed");
  assert.equal(store.currentDerived("z") !== undefined, true, "z survives interruption");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM interest_contribution WHERE id = ?").get("expired-contribution")?.n, 1);

  // Restart: a new store instance on the same file continues from the cursor.
  store.close();
  const reopened = LayerStore.open({ file, scopeRef, bindingEpoch, now: () => now });
  t.after(() => { try { reopened.close(); } catch { /* closed */ } });
  const resumed = runCleanup(reopened, { now: () => now });
  assert.equal(resumed.halted, false);
  const done = cleanupStatus(reopened);
  assert.equal(done.runs[0]?.stepsDone, 8);
  assert.equal(done.state, "partial", "unverified copies keep the status partial");
  assert.ok(done.unverifiedCopies.includes("backup"));
  const after = allText(reopened.db);
  assert.equal(after.includes(MARKER), false, "no forgotten content marker remains in the main database");
  assert.ok(after.includes("UNRELATED-Z-MARKER"), "unrelated derived z is preserved");
  assert.ok(after.includes("UNRELATED-NOTE-MARKER"), "unrelated host-note material is preserved");
  assert.ok(after.includes("independent-e3"), "unrelated root e3 is preserved");
  assert.equal(existsSync(note), true, "the host notes file is untouched");
  assert.equal(reopened.currentDerived("z")?.id, "z");
  assert.equal(reopened.evidence().some((row) => row.rootId === roots.e3), true);
  const pending = reopened.tasks().filter((task) => task.kind === "cleanup" && task.state !== "done");
  assert.equal(pending.length, 0, "pending cleanup tasks are resolved");
  // Owner notes and explicit reminders belong to the host and are not managed here.
  assert.equal(done.copies.find((copy) => copy.category === "host_notes")?.state, "not_managed");
  assert.equal(done.copies.find((copy) => copy.category === "host_chat")?.state, "not_managed");

  // An isolated backup never restores over the live file.
  assert.throws(() => restoreBackup({
    backupFile: backup, targetFile: file, scopeRef, bindingEpoch, journalFile: join(dir, "missing-journal.db"), now: () => now,
  }), /restore target must be fresh/);
  assert.equal(existsSync(file), true, "the live file is untouched");

  // Only host/operator evidence moves copies from unverified. The backup is
  // still unverified, so status remains partial, then complete after purge.
  for (const category of CLEANUP_COPY_CATEGORIES) {
    if (category === "backup" || category === "host_chat" || category === "host_notes") continue;
    markCleanupCopy(reopened, category, "cleared", "operator verified", now);
  }
  const stillPartial = cleanupStatus(reopened);
  assert.equal(stillPartial.state, "partial");
  assert.deepEqual(stillPartial.unverifiedCopies, ["backup"]);
  markCleanupCopy(reopened, "backup", "purged", "old copy destroyed", now);
  const complete = cleanupStatus(reopened);
  assert.equal(complete.state, "complete");
  assert.deepEqual(complete.unverifiedCopies, []);
});

test("P12.b startup expiry cleanup removes expired excerpts and drafts before reads and keeps unrelated data", (t) => {
  const { file, store, now, roots } = fixture(t);
  const expiry = runExpiryCleanup(store, { now: () => now, retention: { researchDays: 0, draftDays: 0, suggestionDays: 0 } });
  assert.ok(expiry.deleted >= 0);
  const after = allText(store.db);
  assert.equal(after.includes(`${MARKER}-expired-quote`), false, "expired W06 excerpt is gone");
  assert.equal(after.includes(`${MARKER}-proposal`), false, "expired W10 proposal draft is gone");
  assert.ok(after.includes("UNRELATED-Z-MARKER"));
  assert.ok(after.includes(`${MARKER}-h`), "non-expired invalid evidence stays until its cleanup step/forget run");
  assert.equal(store.evidence().some((row) => row.rootId === roots.e1), true);
  // The expired proposal row is removed, but unrelated data and z remain.
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM opening_proposal").get()?.n, 0);
  const status = cleanupStatus(store);
  // Expiry-only maintenance reports the main-store steps complete; external
  // backups are tracked only when a whole-item forget run asks for attestations.
  assert.equal(status.state, "complete");
  assert.equal(status.unverifiedCopies.length, 0);
  void file;
});

test("P12.b a request without any selector is rejected and no cleanup tables are touched", (t) => {
  const { store } = fixture(t);
  assert.throws(() => requestForget({ store }), /needs a target/);
  assert.equal(cleanupStatus(store).state, "disabled");
  assert.ok(CLEANUP_COPY_CATEGORIES.includes("backup"));
});

test("W12 review: target-only forget removes contributions/quoted text and feedback without requiring evidence roots", (t) => {
  const { store, now } = fixture(t);
  insertSynthetic(store.db, "interest_feedback", {
    id: "feedback-target-z", subject: "owner", target_id: "topic-z", axis: "content", value: "useful",
    root_type: "inbound", root_id: "root-z-feedback", root_version: "1", purpose: "feedback.content",
    occurred_at: now, local_date: "2027-01-04", evidence_expires_at: now + 7 * 86_400_000,
    stat_expires_at: now + 30 * 86_400_000, rule_version: "c07@1.0", state: "current",
    created_at: now, updated_at: now,
  });
  assert.equal(requestForget({ store, now, targetId: "topic-z" }).state, "clearing");
  const counts = () => ({
    contributions: Number((store.db.prepare("SELECT count(*) AS n FROM interest_contribution WHERE topic_id = ?").get("topic-z") as { n: number }).n),
    feedback: Number((store.db.prepare("SELECT count(*) AS n FROM interest_feedback WHERE target_id = ?").get("topic-z") as { n: number }).n),
    topics: Number((store.db.prepare("SELECT count(*) AS n FROM interest_topic WHERE topic_id = ?").get("topic-z") as { n: number }).n),
  });
  assert.deepEqual(counts(), { contributions: 0, feedback: 0, topics: 0 }, "target-scoped learning is invalidated immediately");
  const run = runCleanup(store, { now: () => now });
  assert.equal(run.halted, false);
  for (const category of CLEANUP_COPY_CATEGORIES) {
    if (category === "host_chat" || category === "host_notes") continue;
    markCleanupCopy(store, category, "cleared", "test verified", now);
  }
  assert.equal(cleanupStatus(store).state, "complete");
  assert.deepEqual(counts(), { contributions: 0, feedback: 0, topics: 0 });
  assert.equal(allText(store.db).includes(`${MARKER}-expired-quote`), false, "quoted owner text is removed from the main DB");
});

test("W12 review: configured feedbackDays and interestExcerptDays remove old W06 feedback and quoted excerpts", (t) => {
  const { store, now } = fixture(t);
  const old = now - 86_400_000;
  insertSynthetic(store.db, "interest_feedback", {
    id: "feedback-retention-old", subject: "owner", target_id: "topic-z", axis: "style", value: "concise",
    root_type: "inbound", root_id: "root-retention-feedback", root_version: "1", purpose: "feedback.style",
    occurred_at: old, local_date: "2027-01-03", evidence_expires_at: now + 6 * 86_400_000,
    stat_expires_at: now + 29 * 86_400_000, rule_version: "c07@1.0", state: "current",
    created_at: old, updated_at: old,
  });
  insertSynthetic(store.db, "interest_contribution", {
    id: "contribution-retention-old", subject: "owner", topic_id: "topic-z", root_type: "inbound",
    root_id: "root-retention-contribution", root_version: "1", purpose: "interest.observed", fact_id: "fact-retention",
    signal: "explicit", attribution: "owner", counted: 1, quote_span: "synthetic retained quote",
    occurred_at: old, local_date: "2027-01-03", evidence_expires_at: now + 6 * 86_400_000,
    stat_expires_at: now + 29 * 86_400_000, rule_version: "c07@1.0", state: "current",
    created_at: old, updated_at: old,
  });
  const expiry = runExpiryCleanup(store, {
    now: () => now,
    retention: { feedbackDays: 0, interestExcerptDays: 0, researchDays: 0, draftDays: 0, suggestionDays: 0 },
  });
  assert.ok(expiry.deleted > 0);
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM interest_feedback WHERE id = ?").get("feedback-retention-old") as { n: number }).n), 0);
  const contribution = store.db.prepare("SELECT quote_span, state FROM interest_contribution WHERE id = ?").get("contribution-retention-old") as
    { quote_span: string | null; state: string } | undefined;
  assert.ok(contribution, "non-expired contribution survives");
  assert.equal(contribution.quote_span, null, "configured excerpt retention removes quoted owner text");
  assert.equal(contribution.state, "current");
});
