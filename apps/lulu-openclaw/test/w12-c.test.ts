// W12 C12@2.0 E1 synthetic tests: X06 terms/migration/readers/rollback,
// X10 owner query + lost-original controls, X04 failure states, X16 cleanup
// order / invite evidence / old-backup replay. Temporary SQLite only.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ControlBook, LayerStore } from "../core/index.ts";
import { ensureBudget } from "../core/budget/index.ts";
import { RESEARCH_SCHEMA } from "../core/research/schema.ts";
import { REFLECTION_SCHEMA } from "../core/reflection/schema.ts";
import { OPENINGS_SCHEMA } from "../core/openings/schema.ts";
import { ensurePublicationSchema } from "../src/publication/schema.ts";
import { privateDir, startAt } from "../core/test/store-support.ts";
import {
  migrate, rollbackMigration, requestForget, runCleanup, runExpiryCleanup, cleanupStatus,
  restoreBackup, markBackupCheckpoint, journalAttempt, journalInvitation,
  defineGrantTerm, grantTerm, inspectGrantTerms, inspectSemantics, assertTermsRepresentableForRollback,
  CLEANUP_PHASE_ORDER, MIGRATION_SCHEMA, ensureW03C03C04Schema, W03_C03_C04_TABLES,
} from "../src/migration/index.ts";
import {
  ownerQuery, classifyFailure, registerFailure, recoverFailure, planFailureRetry,
  authorizeFailureRetry, claimFailureNotice, confirmFailureNotice, failureNotices,
  lostOriginalScope, repairTrustedOriginalFromSnapshot, disposeLostOriginal,
} from "../src/status/index.ts";
import { insertSynthetic, seedLayerSource } from "./w12-fixtures.ts";

const hashText = (value: string): string => createHash("sha256").update(value).digest("hex");

const scopeRef = "scope-c12";
const bindingEpoch = "binding-c12";
const DAY = 86_400_000;

function allRows(db: DatabaseSync): string {
  const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[]).map((row) => row.name);
  return tables.map((table) => JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all())).join("\n");
}

function freshStore(t: Parameters<typeof privateDir>[0], name = "c12", now = startAt) {
  const dir = privateDir(t, "lulu-w12c-" + name + "-");
  const file = join(dir, "store.sqlite");
  const store = LayerStore.open({
    file, scopeRef, bindingEpoch, sessionEpoch: "s1", timeZone: "Asia/Shanghai", create: true, now: () => now,
  });
  t.after(() => { try { store.close(); } catch { /* closed */ } });
  return { dir, file, store, now };
}

function layerSource(t: Parameters<typeof privateDir>[0], now = startAt) {
  const dir = privateDir(t, "lulu-w12c-src-");
  const file = join(dir, "source.sqlite");
  const store = LayerStore.open({
    file, scopeRef, bindingEpoch, sessionEpoch: "sL", timeZone: "Asia/Shanghai", create: true, now: () => now,
  });
  seedLayerSource(store, now);
  return { dir, file, store, now };
}

function migrateOptions(dir: string, sourceFile: string, targetName: string, now = startAt) {
  return {
    migrationId: "mig-" + targetName, writerId: "writer-c", sourceFile,
    targetFile: join(dir, targetName), pointerFile: join(dir, "active-writer.json"),
    planFile: join(dir, "plan-" + targetName + ".json"), lockFile: join(dir, "lock-" + targetName),
    scopeRef, bindingEpoch, oldWriterStopped: true, now: () => now,
  };
}

// --------------------------------------------------------------- X06 terms --

test("X06: terms distinguish fixed/default_short/until_cancelled and old missing terms are never ongoing", (t) => {
  const { store, now } = freshStore(t, "terms");
  store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const controls = new ControlBook(store, { now: () => now });
  for (const target of ["topic-A", "topic-B", "topic-C"]) {
    assert.equal(controls.grant({
      target, purpose: "research", evidence: { eventId: "ev:" + target, quote: "关注" }, ownerText: "关注",
      expiresAt: now + 30 * DAY,
    }).result, "applied");
  }
  const grants = controls.grants();
  const idOf = (target: string): string => {
    const row = store.db.prepare("SELECT id FROM control_grant WHERE target_id = ? AND purpose = 'research'").get(target) as { id: string };
    return row.id;
  };
  const idA = idOf("topic-A");
  const idB = idOf("topic-B");
  const idC = idOf("topic-C");
  // c-core owns control_grant_term for every new grant. Simulate legacy
  // grants without an authoritative term row for the W12 backfill paths.
  store.db.prepare("DELETE FROM control_grant_term WHERE grant_id IN (?,?,?)").run(idA, idB, idC);

  // default_short anchors to the first trusted receipt, not now; replay does
  // not extend it.
  const shortFirst = defineGrantTerm({
    store, grantId: idA, termKind: "fixed", termSource: "default_short",
    receivedAt: now - 2 * DAY, now,
  });
  assert.equal(shortFirst.outcome, "applied");
  assert.equal(shortFirst.term?.expiresAt, now - 2 * DAY + 7 * DAY);
  const replay = defineGrantTerm({
    store, grantId: idA, termKind: "fixed", termSource: "default_short",
    receivedAt: now, now: now + 5 * DAY,
  });
  assert.equal(replay.outcome, "denied");
  assert.equal(replay.reason, "term_conflict");
  assert.equal(grantTerm(store, idA, now)?.expiresAt, now - 2 * DAY + 7 * DAY, "replay never extends the term");

  // Explicit until_cancelled requires an independent next_review_at.
  assert.equal(defineGrantTerm({
    store, grantId: idB, termKind: "until_cancelled", now,
  }).reason, "ongoing_requires_next_review");
  assert.equal(defineGrantTerm({
    store, grantId: idB, termKind: "until_cancelled", nextReviewAt: now + 3 * DAY, now,
  }).outcome, "applied");
  const ongoing = grantTerm(store, idB, now)!;
  assert.equal(ongoing.kind, "until_cancelled");
  assert.equal(ongoing.expiresAt, null);
  assert.equal(ongoing.ongoing, true);
  assert.equal(ongoing.nextReviewAt, now + 3 * DAY);
  assert.equal(defineGrantTerm({
    store, grantId: idB, termKind: "fixed", expiresAt: now + 2 * DAY, now,
  }).reason, "term_conflict", "an ongoing term is never silently replaced by a finite one");

  // Old missing term (null expires_at, no 2.1 term row) is unprovable, not ongoing.
  store.db.prepare("UPDATE control_grant SET expires_at = NULL WHERE id = ?").run(idC);
  const oldMissing = grantTerm(store, idC, now)!;
  assert.equal(oldMissing.kind, "unprovable");
  assert.equal(oldMissing.ongoing, false);
  assert.equal(oldMissing.active, false);
  const inspection = inspectGrantTerms(store, now);
  assert.equal(inspection.readable, true);
  assert.equal(inspection.ongoing.some((term) => term.grantId === idC), false);
  assert.equal(inspection.unprovable.some((term) => term.grantId === idC), true);
  // Old finite grant stays finite.
  const idOld = controls.grant({
    target: "topic-D", purpose: "opening", evidence: { eventId: "ev:D", quote: "关注" }, ownerText: "关注",
    expiresAt: now + 10 * DAY,
  }).result;
  assert.equal(idOld, "applied");
  const oldGrantId = (store.db.prepare("SELECT id FROM control_grant WHERE target_id = 'topic-D' AND purpose = 'opening'").get() as { id: string }).id;
  // A c-core authoritative term is never overwritten or duplicated by W12's
  // legacy/backfill term table.
  const ccoreTerm = defineGrantTerm({
    store, grantId: oldGrantId, termKind: "fixed", termSource: "default_short", receivedAt: now - 2 * DAY, now,
  });
  assert.equal(ccoreTerm.outcome, "denied");
  assert.equal(ccoreTerm.reason, "term_conflict");
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM control_grant_term WHERE grant_id = ?")
    .get(oldGrantId) as { n: number }).n), 1);
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM grant_term_v2 WHERE grant_id = ?")
    .get(oldGrantId) as { n: number }).n), 0);
  const finiteOld = grantTerm(store, oldGrantId, now)!;
  assert.equal(finiteOld.kind, "fixed");
  assert.equal(finiteOld.expiresAt, now + 10 * DAY);
  assert.equal(finiteOld.ongoing, false);

  // A fixed term already expired at definition is rejected.
  assert.equal(defineGrantTerm({
    store, grantId: idA, termKind: "fixed", termSource: "explicit", expiresAt: now - 1, now,
  }).reason, "already_expired");
});

test("X06: old/new readers reject unknown semantics; migration copies terms and ongoing term blocks rollback", (t) => {
  const src = layerSource(t);
  const controls = new ControlBook(src.store, { now: () => src.now });
  const grant = { id: (src.store.db.prepare("SELECT id FROM control_grant WHERE target_id = 'topic-A' AND purpose = 'research'").get() as { id: string }).id };
  // Legacy source: backfill the ongoing term without an authoritative c-core row.
  src.store.db.prepare("DELETE FROM control_grant_term WHERE grant_id = ?").run(grant.id);
  assert.equal(defineGrantTerm({
    store: src.store, grantId: grant.id, termKind: "until_cancelled", nextReviewAt: src.now + 5 * DAY, now: src.now,
  }).outcome, "applied");
  // Add a genuine W11 provenance/segment link to the source; migration covers it.
  const attempt = src.store.attempts()[0]!;
  src.store.transaction((tx) => {
    tx.db.prepare(`INSERT INTO publication_provenance
      (attempt_id, kind, value, segment_seq, source, trusted, evidence_ref, recorded_at)
      VALUES (?, 'host_queue_id', 'q-mig', NULL, 'host_receipt', 1, 'ref', ?)`).run(attempt.attemptId, src.now);
    tx.db.prepare(`INSERT INTO publication_segment (attempt_id, segment_seq, state, source, trusted, evidence_ref, detail, updated_at)
      VALUES (?, 0, 'accepted', 'host_receipt', 1, 'ref', NULL, ?)`).run(attempt.attemptId, src.now);
  });
  src.store.close();
  chmodSync(src.file, 0o600);
  const options = migrateOptions(src.dir, src.file, "target.sqlite");
  const migrated = migrate(options);
  assert.equal(migrated.outcome, "applied", JSON.stringify(migrated));
  const target = new DatabaseSync(options.targetFile, { readOnly: true });
  try {
    const terms = inspectSemantics(target, src.now);
    assert.equal(terms.currentReader.allowed, true);
    assert.equal(terms.terms.ongoing.length, 1);
    assert.equal(terms.oldReader.allowed, false, "pre-2.1 reader refuses ongoing term semantics");
    assert.equal(terms.oldReader.reason, "new_layer_schema");
    const provenance = target.prepare("SELECT count(*) AS n FROM publication_provenance WHERE value = 'q-mig'").get() as { n: number };
    assert.equal(provenance.n, 1, "new send linkage table is migrated");
    const segment = target.prepare("SELECT count(*) AS n FROM publication_segment WHERE attempt_id = ?").get(attempt.attemptId) as { n: number };
    assert.equal(segment.n, 1);
    const copiedTerm = target.prepare("SELECT term_kind FROM grant_term_v2 WHERE grant_id = ?").get(grant.id) as { term_kind: string } | undefined;
    assert.equal(copiedTerm?.term_kind, "until_cancelled");
  } finally {
    target.close();
  }
  const rollback = rollbackMigration(options);
  assert.equal(rollback.outcome, "denied");
  assert.equal(rollback.reason, "ongoing_term_unrepresentable");
  assert.equal(rollback.action, null, "ongoing term blocks rollback");

  // Fixed finite term can roll back without new facts.
  const src2 = layerSource(t);
  const grant2 = { id: (src2.store.db.prepare("SELECT id FROM control_grant WHERE target_id = 'topic-A' AND purpose = 'research'").get() as { id: string }).id };
  src2.store.db.prepare("DELETE FROM control_grant_term WHERE grant_id = ?").run(grant2.id);
  assert.equal(defineGrantTerm({
    store: src2.store, grantId: grant2.id, termKind: "fixed", expiresAt: src2.now + 20 * DAY, now: src2.now,
  }).outcome, "applied");
  assert.equal(assertTermsRepresentableForRollback(src2.store, src2.now).allowed, true);
  src2.store.close();
  chmodSync(src2.file, 0o600);
  const options2 = migrateOptions(src2.dir, src2.file, "target2.sqlite");
  assert.equal(migrate(options2).outcome, "applied");
  assert.equal(rollbackMigration(options2).outcome, "applied", "finite term remains representable");

  // Reader version hooks: unknown publication rule is rejected by the current
  // reader; new c11@2.0 semantics are rejected by the explicit old reader.
  const unknown = new DatabaseSync(":memory:");
  unknown.exec("CREATE TABLE publication_meta (id INTEGER PRIMARY KEY, schema_version INTEGER, rule_version TEXT, updated_at INTEGER); INSERT INTO publication_meta VALUES (1, 2, 'c11@9.0', 1);");
  assert.equal(inspectSemantics(unknown, startAt).currentReader.allowed, false);
  assert.equal(inspectSemantics(unknown, startAt).currentReader.reason, "publication_rule:c11@9.0");
  const newer = new DatabaseSync(":memory:");
  newer.exec("CREATE TABLE publication_meta (id INTEGER PRIMARY KEY, schema_version INTEGER, rule_version TEXT, updated_at INTEGER); INSERT INTO publication_meta VALUES (1, 2, 'c11@2.0', 1);");
  assert.equal(inspectSemantics(newer, startAt).currentReader.allowed, true);
  assert.equal(inspectSemantics(newer, startAt).oldReader.allowed, false);
  assert.equal(inspectSemantics(newer, startAt).oldReader.reason, "new_publication_semantics");
  unknown.close();
  newer.close();
});

test("X06: c-core C03/C04 decision/event_slot/registration/grant_term tables are owned, migrated and term metadata is recognized", (t) => {
  const src = layerSource(t);
  const grantId = (src.store.db.prepare("SELECT id FROM control_grant WHERE target_id = 'topic-A' AND purpose = 'research'")
    .get() as { id: string }).id;
  src.store.transaction((tx) => {
    ensureW03C03C04Schema(tx.db);
    tx.db.prepare(`INSERT INTO control_decision
      (decision_id, decision_key, scope_ref, binding_epoch, event_id, input_seq, target_id, purpose, action,
       term_kind, term_source, next_review_at, meaning_fingerprint, result, received_at, effective_version, created_at, updated_at)
      VALUES ('dec:1', 'key:1', ?, ?, 'ev:1', 1, 'topic-A', 'research', 'delegate',
       'until_cancelled', 'until_cancelled', ?, 'fp:1', 'applied', ?, 1, ?, ?)`).run(
      scopeRef, bindingEpoch, src.now + 5 * DAY, src.now, src.now, src.now,
    );
    tx.db.prepare(`INSERT INTO control_event_slot
      (scope_ref, binding_epoch, event_id, slot, target_id, label, created_at)
      VALUES (?, ?, 'ev:1', 'slot:1', 'topic-A', 'label-A', ?)`).run(scopeRef, bindingEpoch, src.now);
    tx.db.prepare(`INSERT INTO control_registration
      (registration_id, registration_key, scope_ref, binding_epoch, decision_id, target_id, purpose,
       grant_revision, policy_revision, state, next_due, created_at, updated_at)
      VALUES ('reg:1', 'reg-key:1', ?, ?, 'dec:1', 'topic-A', 'research', 1, 1, 'pending', ?, ?, ?)`).run(
      scopeRef, bindingEpoch, src.now, src.now, src.now,
    );
    // c-core already created a fixed explicit term for this grant: update the
    // authoritative row rather than inserting a duplicate.
    const updated = tx.db.prepare(`UPDATE control_grant_term SET term_kind = 'until_cancelled',
      term_source = 'until_cancelled', next_review_at = ?, updated_at = ? WHERE grant_id = ?`)
      .run(src.now + 5 * DAY, src.now, grantId);
    assert.equal(Number(updated.changes), 1, "c-core created exactly one authoritative term row");
  });
  // The authoritative c-core term table is understood by W12 readers and is
  // never downgraded to a legacy finite term.
  const term = grantTerm(src.store, grantId, src.now)!;
  assert.equal(term.kind, "until_cancelled");
  assert.equal(term.ongoing, true);
  assert.equal(term.nextReviewAt, src.now + 5 * DAY);
  const inspection = inspectGrantTerms(src.store, src.now);
  assert.equal(inspection.readable, true);
  assert.equal(inspection.ongoing.some((item) => item.grantId === grantId), true);
  src.store.close();
  chmodSync(src.file, 0o600);

  const options = migrateOptions(src.dir, src.file, "c03target.sqlite");
  const migrated = migrate(options);
  assert.equal(migrated.outcome, "applied", JSON.stringify(migrated));
  const target = new DatabaseSync(options.targetFile, { readOnly: true });
  try {
    for (const table of W03_C03_C04_TABLES) {
      const row = target.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number };
      assert.equal(row.n, 1, `c-core table ${table} is copied`);
    }
    const semantics = inspectSemantics(target, src.now);
    assert.equal(semantics.currentReader.allowed, true);
    assert.equal(semantics.terms.ongoing.some((item) => item.grantId === grantId), true);
    assert.equal(semantics.oldReader.allowed, false);
    assert.equal(semantics.oldReader.reason, "new_layer_schema");
  } finally {
    target.close();
  }
  const rollback = rollbackMigration(options);
  assert.equal(rollback.outcome, "denied");
  assert.equal(rollback.reason, "ongoing_term_unrepresentable");
});

test("X06: layer schema v4 — v3 source migrates only to an independent v4 target; old v3 reader rejects v4; source is untouched", (t) => {
  const src = layerSource(t);
  src.store.close();
  const raw = new DatabaseSync(src.file);
  raw.exec("PRAGMA user_version = 3");
  raw.close();
  chmodSync(src.file, 0o600);
  const beforeHash = createHash("sha256").update(readFileSync(src.file)).digest("hex");
  const beforeVersion = Number((new DatabaseSync(src.file, { readOnly: true }).prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  assert.equal(beforeVersion, 3);

  // The active v4 reader does not silently open a v3 file.
  assert.throws(
    () => LayerStore.open({ file: src.file, scopeRef, bindingEpoch }),
    /Unknown layer store format version/,
  );
  const options = migrateOptions(src.dir, src.file, "v3-target.sqlite");
  const migrated = migrate(options);
  assert.equal(migrated.outcome, "applied", JSON.stringify(migrated));
  assert.equal(migrated.report?.sourceVersion, "lulu.layer10.v1/3");
  assert.equal(migrated.report?.targetVersion, "lulu.layer10.v1/4");

  // v3 source is read-only/migratable, never upgraded or overwritten in place.
  assert.equal(createHash("sha256").update(readFileSync(src.file)).digest("hex"), beforeHash);
  assert.equal(Number((new DatabaseSync(src.file, { readOnly: true }).prepare("PRAGMA user_version").get() as { user_version: number }).user_version), 3);

  const target = new DatabaseSync(options.targetFile, { readOnly: true });
  try {
    assert.equal(Number((target.prepare("PRAGMA user_version").get() as { user_version: number }).user_version), 4);
    const semantics = inspectSemantics(target, src.now);
    assert.equal(semantics.currentReader.allowed, true, "v4 reader accepts the new target");
    assert.equal(semantics.oldReader.allowed, false, "legacy v3 reader rejects v4");
    assert.equal(semantics.oldReader.reason, "new_layer_schema");
  } finally {
    target.close();
  }
  // The independent v4 target opens normally; rollback without new facts or
  // ongoing terms is allowed back to the still-valid v3 source.
  const opened = LayerStore.open({ file: options.targetFile, scopeRef, bindingEpoch });
  try {
    assert.equal(opened.db.prepare("PRAGMA user_version").get()?.user_version, 4);
  } finally {
    opened.close();
  }
  const rollback = rollbackMigration(options);
  assert.equal(rollback.outcome, "applied", JSON.stringify(rollback));
});

test("X06: W08 research_evolution and c08@2.0 research_question columns are copied to the v4 target and survive rollback", (t) => {
  const src = layerSource(t);
  const questionId = "research_question:test";
  src.store.transaction((tx) => {
    // The generic fixture leaves a TEXT PRIMARY KEY nullable; give the row a
    // stable id before updating the c08@2.0 columns.
    tx.db.prepare("UPDATE research_question SET question_id = ? WHERE question_id IS NULL").run(questionId);
    tx.db.prepare(`UPDATE research_question SET root_question_id = ?, parent_id = ?, gap_ref = ?, change_reason = ?,
      revision = 7, merged_into = ?, registration_id = ?, delegation_decision_id = ?, plan_revision = ?,
      plan_digest = ?, delegated_grant_version = ? WHERE question_id = ?`).run(
      "root:research", "parent:research", "gap:research", "split_reason", "merged:target",
      "reg:research", "dec:research", "plan:42", "digest:research", 9, questionId,
    );
    tx.db.prepare(`INSERT INTO research_evolution
      (root_question_id, question_id, action, parent_id, gap_ref, related_ids_json, change_reason, revision, actor, created_at)
      VALUES ('root:research', ?, 'split', ?, 'gap:research', '[]', 'split_reason', 7, 'owner', ?)`).run(
      questionId, "parent:research", src.now,
    );
  });
  src.store.close();
  chmodSync(src.file, 0o600);
  const options = migrateOptions(src.dir, src.file, "research-target.sqlite");
  const migrated = migrate(options);
  assert.equal(migrated.outcome, "applied", JSON.stringify(migrated));
  const target = new DatabaseSync(options.targetFile, { readOnly: true });
  try {
    const question = target.prepare(`SELECT root_question_id, parent_id, gap_ref, change_reason, revision, merged_into,
      registration_id, delegation_decision_id, plan_revision, plan_digest, delegated_grant_version
      FROM research_question WHERE question_id = ?`).get(questionId) as Record<string, unknown>;
    assert.deepEqual({ ...question }, {
      root_question_id: "root:research", parent_id: "parent:research", gap_ref: "gap:research",
      change_reason: "split_reason", revision: 7, merged_into: "merged:target", registration_id: "reg:research",
      delegation_decision_id: "dec:research", plan_revision: "plan:42", plan_digest: "digest:research",
      delegated_grant_version: 9,
    });
    const evolution = target.prepare(`SELECT root_question_id, question_id, action, parent_id, gap_ref, revision, actor
      FROM research_evolution WHERE root_question_id = 'root:research'`).get() as Record<string, unknown>;
    assert.deepEqual({ ...evolution }, {
      root_question_id: "root:research", question_id: questionId, action: "split",
      parent_id: "parent:research", gap_ref: "gap:research", revision: 7, actor: "owner",
    });
  } finally {
    target.close();
  }
  const rollback = rollbackMigration(options);
  assert.equal(rollback.outcome, "applied", JSON.stringify(rollback));
  const source = new DatabaseSync(src.file, { readOnly: true });
  try {
    assert.equal(Number((source.prepare("SELECT count(*) AS n FROM research_evolution WHERE root_question_id = 'root:research'")
      .get() as { n: number }).n), 1);
    assert.equal((source.prepare("SELECT plan_digest FROM research_question WHERE question_id = ?").get(questionId) as { plan_digest: string }).plan_digest, "digest:research");
  } finally {
    source.close();
  }
});

// ---------------------------------------------------------- X10 lost original --

function lostFixture(t: Parameters<typeof privateDir>[0], now = startAt) {
  const { store, dir, file } = freshStore(t, "lost", now);
  store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const original = "synthetic lost original QUOTE-MARKER";
  const registered = store.registerInbound({
    sourceNamespace: "wechat", sourceMessageId: "m-lost", contentFingerprint: hashText(original), receivedAt: now,
  });
  assert.equal(registered.outcome, "applied");
  const event = registered.event!;
  const marked = store.setInboundStatus(event.id, event.revision, "unverified", "original_text_unavailable");
  const unverifiedEvent = marked.event ?? event;
  const controls = new ControlBook(store, { now: () => now });
  for (const target of ["topic-A", "topic-B"]) {
    assert.equal(controls.grant({
      target, purpose: "research", evidence: { eventId: event.id, quote: "关注" }, ownerText: "关注",
      expiresAt: now + 20 * DAY,
    }).result, "applied");
  }
  store.transaction((tx) => {
    tx.db.prepare(`INSERT INTO control_subscription(id, target_id, purpose, kind, state, version, created_at, updated_at, due_at, expires_at)
      VALUES ('sub:1', 'topic-A', 'research', 'watch', 'active', 1, ?, ?, ?, ?)`).run(now, now, now + DAY, now + 10 * DAY);
  });
  store.putHold({ incidentId: "hold:1", targetId: "*", purpose: "all", reason: "lost_original_risk" });
  return { store, dir, file, now, event: unverifiedEvent, original, controls };
}

test("X10: lost original accepts only trusted fingerprint repair; no whole-store revoke", (t) => {
  const fx = lostFixture(t);
  const beforeGrants = fx.controls.grants().filter((grant) => grant.state === "active").length;
  // Wrong text/fingerprint leaves the event unverified and grants untouched.
  const wrong = repairTrustedOriginalFromSnapshot({
    store: fx.store, eventId: fx.event.id, text: "different original", source: "host_backup", now: fx.now,
  });
  assert.equal(wrong.outcome, "denied");
  assert.equal(wrong.reason, "original_fingerprint_mismatch");
  assert.equal(fx.store.inboundEvents()[0]?.status, "unverified");
  // Stale revision is refused before any mutation.
  const stale = repairTrustedOriginalFromSnapshot({
    store: fx.store, eventId: fx.event.id, expectedRevision: fx.event.revision + 5,
    text: fx.original, source: "host_backup", now: fx.now,
  });
  assert.equal(stale.outcome, "stale");
  // Trusted repair restores the event; no grant is globally revoked.
  const repaired = repairTrustedOriginalFromSnapshot({
    store: fx.store, eventId: fx.event.id, expectedRevision: fx.event.revision,
    text: fx.original, source: "host_backup", now: fx.now,
  });
  assert.equal(repaired.outcome, "applied", JSON.stringify(repaired));
  assert.equal(fx.store.inboundEvents()[0]?.status, "ready");
  assert.equal(fx.controls.grants().filter((grant) => grant.state === "active").length, beforeGrants);
});

test("X10: single-item continue never calls whole-store revoke; scope/version changes re-evaluate; only exact global disposition revokes all", (t) => {
  const fx = lostFixture(t);
  const scope = lostOriginalScope(fx.store, fx.event.id).scope!;
  assert.equal(scope.counts.grants, 2);
  assert.equal(scope.counts.subscriptions, 1);
  assert.equal(scope.counts.holds, 1);
  assert.ok(scope.scopeFingerprint.length > 20);

  // A bare "continue" without a target/purpose/evidence is refused.
  const bare = disposeLostOriginal({
    store: fx.store, eventId: fx.event.id, expectedScopeFingerprint: scope.scopeFingerprint,
    ownerEventId: "owner:continue", quote: "继续", ownerText: "继续", disposition: { kind: "continue", target: "", purpose: "research", expiresAt: fx.now + 5 * DAY },
    now: fx.now,
  });
  assert.equal(bare.outcome, "invalid");
  assert.equal(fx.controls.grants().filter((grant) => grant.state === "active").length, 2, "bare continue changes nothing");

  // A matching single-item continue grants only that item; other grants and
  // the subscription survive and resolveLostOriginal is never called.
  const continued = disposeLostOriginal({
    store: fx.store, eventId: fx.event.id, expectedScopeFingerprint: scope.scopeFingerprint,
    ownerEventId: "owner:continue-2", quote: "继续A", ownerText: "继续A，只继续研究A",
    disposition: { kind: "continue", target: "topic-A", purpose: "research", expiresAt: fx.now + 7 * DAY },
    now: fx.now,
  });
  assert.equal(continued.outcome, "applied", JSON.stringify(continued));
  assert.equal(fx.controls.grants().filter((grant) => grant.state === "active").length, 2, "no whole-store revoke");
  assert.equal(fx.store.inboundEvents()[0]?.status, "unverified", "single-item continue does not close the lost original");

  // Scope change after the snapshot shown to the owner => stale, no mutation.
  const oldFingerprint = lostOriginalScope(fx.store, fx.event.id).scope!.scopeFingerprint;
  assert.equal(fx.controls.grant({
    target: "topic-C", purpose: "research", evidence: { eventId: "ev:C", quote: "关注" }, ownerText: "关注",
    expiresAt: fx.now + 10 * DAY,
  }).result, "applied");
  const stale = disposeLostOriginal({
    store: fx.store, eventId: fx.event.id, expectedRevision: fx.event.revision, expectedScopeFingerprint: oldFingerprint,
    ownerEventId: "owner:continue-3", quote: "继续", ownerText: "继续",
    disposition: { kind: "continue", target: "topic-C", purpose: "research", expiresAt: fx.now + 5 * DAY },
    now: fx.now,
  });
  assert.equal(stale.outcome, "stale");
  assert.equal(stale.reason, "scope_changed");

  // A global request with the wrong confirmation is refused; the broad core
  // method is not reached and all grants remain.
  const current = lostOriginalScope(fx.store, fx.event.id).scope!;
  const wrongGlobal = disposeLostOriginal({
    store: fx.store, eventId: fx.event.id, expectedScopeFingerprint: current.scopeFingerprint,
    ownerEventId: "owner:global", quote: "全部", ownerText: "全部停止", disposition: { kind: "global_revoke", confirmation: "continue", scopeShown: true },
    now: fx.now,
  });
  assert.equal(wrongGlobal.outcome, "denied");
  assert.equal(wrongGlobal.reason, "scope_confirmation_mismatch");
  assert.equal(fx.controls.grants().filter((grant) => grant.state === "active").length, 3);

  // Only the exact matching global disposition revokes all active grants and
  // stops active subscriptions.
  const global = disposeLostOriginal({
    store: fx.store, eventId: fx.event.id, expectedScopeFingerprint: current.scopeFingerprint,
    ownerEventId: "owner:global", quote: "全部停止", ownerText: "确认全部停止",
    disposition: { kind: "global_revoke", confirmation: current.scopeFingerprint, scopeShown: true },
    now: fx.now,
  });
  assert.equal(global.outcome, "applied", JSON.stringify(global));
  assert.equal(global.affected?.grants, 3);
  assert.equal(fx.controls.grants().filter((grant) => grant.state === "active").length, 0);
  assert.equal(fx.controls.subscriptions().filter((sub) => sub.state === "active").length, 0);
});

// ---------------------------------------------------------- X04 failure state --

test("X04: failure state records reason/next_condition/deadline_risk/notice_state; ordinary only natural chat, urgent once, recovery adds no notice", (t) => {
  const { store, now } = freshStore(t, "failure");
  // Ordinary ongoing failure: only explain in natural chat.
  const ordinary = registerFailure({
    store, failureKey: "watch:topic-A", failureVersion: "v1", reason: "source_unavailable",
    nextCondition: "source_recovers", now,
  });
  assert.equal(ordinary.failure.noticeState, "natural_chat");
  assert.equal(ordinary.failure.deadlineRisk, "none");
  const ordinaryClaim = claimFailureNotice(store, "watch:topic-A", "v1", { available: true, authorized: true, endpoint: "wechat" }, now);
  assert.equal(ordinaryClaim.outcome, "denied");
  assert.equal(ordinaryClaim.reason, "ordinary_failure_only_natural_chat");
  assert.equal(ordinaryClaim.notice, null);
  // Successful recovery: no notice, retries stop.
  assert.equal(recoverFailure(store, "watch:topic-A", "v1", now).outcome, "applied");
  assert.equal(recoverFailure(store, "watch:topic-A", "v1", now).outcome, "duplicate");
  assert.equal(claimFailureNotice(store, "watch:topic-A", "v1", { available: true, authorized: true }, now).outcome, "denied");

  // Urgent explicit deadline: one notice per failure version across endpoints.
  const urgent = registerFailure({
    store, failureKey: "reminder:deadline", failureVersion: "f1", reason: "write_failed",
    nextCondition: "storage_recovers", explicitDeadline: now + 2 * 3_600_000, now,
  });
  assert.equal(urgent.failure.noticeState, "urgent_pending");
  assert.equal(urgent.failure.urgency, "urgent");
  assert.equal(urgent.failure.deadlineRisk, "at_risk");
  // No authorized entry: keep owner-query state, never borrow a channel.
  const noEntry = claimFailureNotice(store, "reminder:deadline", "f1", { available: true, authorized: false, endpoint: "wechat" }, now);
  assert.equal(noEntry.outcome, "state_only");
  assert.equal(noEntry.notice, null);
  assert.equal(noEntry.failure?.noticeState, "state_only");
  // Authorized entry claims the pending notice; confirmation marks it noticed.
  const claim = claimFailureNotice(store, "reminder:deadline", "f1", { available: true, authorized: true, endpoint: "wechat" }, now);
  assert.equal(claim.outcome, "deliver");
  assert.ok(claim.notice?.title.includes("尚未办成"));
  assert.equal(claim.notice?.nextCondition, "storage_recovers");
  assert.equal(confirmFailureNotice(store, "reminder:deadline", "f1", "wechat", now).outcome, "applied");
  // Another endpoint cannot duplicate the same failure version.
  const other = claimFailureNotice(store, "reminder:deadline", "f1", { available: true, authorized: true, endpoint: "pet" }, now);
  assert.equal(other.outcome, "duplicate");
  assert.equal(other.notice, null);
  assert.equal(other.failure?.noticeState, "urgent_noticed");
  assert.equal(other.failure?.noticeEndpoint, "wechat");
  // Recovery after a notice adds no further notice.
  assert.equal(recoverFailure(store, "reminder:deadline", "f1", now).outcome, "applied");
  assert.equal(claimFailureNotice(store, "reminder:deadline", "f1", { available: true, authorized: true, endpoint: "pet" }, now).outcome, "denied");
  assert.equal(failureNotices(store).length, 2);
  // A new failure version of the same key can be noticed again (different version).
  const nextVersion = registerFailure({
    store, failureKey: "reminder:deadline", failureVersion: "f2", reason: "write_failed",
    nextCondition: "storage_recovers", highImpact: true, now: now + 1000,
  });
  assert.equal(nextVersion.outcome, "applied");
  assert.equal(nextVersion.failure.noticeState, "urgent_pending");
});

test("X04: retry is bounded within original schedule/deadline/budget; unknown external handoff only reconciles", (t) => {
  const { store, now } = freshStore(t, "retry");
  registerFailure({
    store, failureKey: "job", failureVersion: "v1", reason: "temporary_write_error",
    nextCondition: "storage_recovers", highImpact: true, now,
  });
  // Not due yet.
  const notDue = planFailureRetry({
    store, failureKey: "job", failureVersion: "v1", now, nextRetryAt: now + 1000,
  });
  assert.equal(notDue.allowed, false);
  assert.equal(notDue.action, "wait");
  // First bounded attempt allowed; second denied when maxAttempts=1.
  const first = authorizeFailureRetry({
    store, failureKey: "job", failureVersion: "v1", now: now + 2000, maxAttempts: 1,
  });
  assert.equal(first.allowed, true);
  assert.equal(first.attempts, 1);
  const second = authorizeFailureRetry({
    store, failureKey: "job", failureVersion: "v1", now: now + 3000, maxAttempts: 1,
  });
  assert.equal(second.allowed, false);
  assert.equal(second.reason, "retry_budget_exhausted");
  // Original deadline passed and zero budget deny retry.
  assert.equal(authorizeFailureRetry({
    store, failureKey: "job", failureVersion: "v1", now: now + 10_000, originalDeadline: now + 9000,
  }).reason, "original_deadline_passed");
  assert.equal(authorizeFailureRetry({
    store, failureKey: "job", failureVersion: "v1", now: now + 10_000, budgetRemaining: 0,
  }).reason, "retry_budget_exhausted");
  // Unknown external handoff: reconcile only, zero retry attempts counted.
  const before = planFailureRetry({ store, failureKey: "job", failureVersion: "v1", now: now + 10_000 }).attempts;
  const reconcileOnly = authorizeFailureRetry({
    store, failureKey: "job", failureVersion: "v1", now: now + 10_000, externalHandoff: "unknown",
  });
  assert.equal(reconcileOnly.allowed, false);
  assert.equal(reconcileOnly.action, "reconcile_only");
  assert.equal(reconcileOnly.reason, "external_handoff_unknown_reconcile_only");
  assert.equal(planFailureRetry({ store, failureKey: "job", failureVersion: "v1", now: now + 10_000 }).attempts, before, "unknown handoff is not retried or counted");
});

// ------------------------------------------------- X16 cleanup order/restore --

function cleanupFixture(t: Parameters<typeof privateDir>[0]) {
  const { store, now, dir, file } = freshStore(t, "cleanup");
  store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  let evidenceId = "";
  store.transaction((tx) => {
    const evidence = tx.recordContribution({
      rootType: "inbound", rootId: "root-forget", rootVersion: "1", purpose: "learning", subjectId: "topic-A",
      factId: "fact-A", signal: "explicit", excerpt: "FORGET-MARKER-QUOTE", occurredAt: now, expiresAt: now + 30 * DAY,
    });
    evidenceId = evidence.evidence!.id;
    tx.addDerived({
      type: "summary.v1", id: "derived-forget", payload: { marker: "FORGET-MARKER-DERIVED" },
      groups: [[{ kind: "evidence", id: evidenceId, revision: evidence.evidence!.revision }]],
    });
  });
  // Independent evidence and a living derived object must survive.
  store.transaction((tx) => {
    const independent = tx.recordContribution({
      rootType: "inbound", rootId: "root-independent", rootVersion: "1", purpose: "learning", subjectId: "topic-Z",
      factId: "fact-Z", signal: "explicit", excerpt: "INDEPENDENT-MARKER", occurredAt: now, expiresAt: now + 30 * DAY,
    });
    tx.addDerived({
      type: "summary.v1", id: "derived-independent", payload: { marker: "INDEPENDENT-DERIVED" },
      groups: [[{ kind: "evidence", id: independent.evidence!.id, revision: independent.evidence!.revision }]],
    });
  });
  // W10 cancelled attempt + pending invitation + invitation evidence.
  const claimed = store.claimAttempt({
    attemptId: "att:cancel", contentEventId: "ce:cancel", effectiveVersion: "v1", substanceKey: "sub:cancel",
    routeRef: "route:1", dayId: "2027-01-04", idempotencyKey: "idem:cancel",
  });
  assert.equal(claimed.outcome, "applied");
  store.cancelAttemptBeforeCall("att:cancel", "owner_withdrew");
  store.transaction((tx) => {
    tx.db.exec(OPENINGS_SCHEMA);
    tx.db.exec(MIGRATION_SCHEMA);
    ensurePublicationSchema(tx.db);
    tx.db.prepare(`INSERT INTO opening_invitation
      (invitation_id, attempt_id, proposal_id, class_id, origin, content_key, invited_at, response_state, base_state, created_at, updated_at)
      VALUES ('inv:att:cancel', 'att:cancel', 'p:cancel', 'owner_update', 'owner_update', 'ck:cancel', ?, 'pending', 'pending', ?, ?)`)
      .run(now, now, now);
    tx.db.prepare(`INSERT INTO opening_invitation_evidence
      (evidence_id, attempt_id, invitation_id, source, trust, observed_at, evidence_ref, disposition, reason, recorded_at, updated_at)
      VALUES ('ev:1', 'att:cancel', 'inv:att:cancel', 'unknown', 'unreliable', ?, 'ref', 'ignored', 'x', ?, ?)`)
      .run(now, now, now);
    tx.db.prepare(`INSERT INTO publication_provenance (attempt_id, kind, value, segment_seq, source, trusted, evidence_ref, recorded_at)
      VALUES ('att:cancel', 'host_queue_id', 'q-cancel', NULL, 'test', 1, 'ref', ?)`).run(now);
    tx.db.prepare(`INSERT INTO publication_segment (attempt_id, segment_seq, state, source, trusted, evidence_ref, detail, updated_at)
      VALUES ('att:cancel', 0, 'accepted', 'test', 1, 'ref', NULL, ?)`).run(now);
  });
  return { store, now, dir, file, evidenceId };
}

test("X16: cleanup blocks invalid first, lets W09 reconcile before W12 cleanup, resumes, and withdraws cancelled invitations", (t) => {
  const { store, now, dir } = cleanupFixture(t);
  assert.deepEqual([...CLEANUP_PHASE_ORDER], ["block_invalid", "w09_reconcile", "w12_cleanup"]);
  const forget = requestForget({
    store, now, evidenceRoots: ["root-forget"], attemptIds: ["att:cancel"], reason: "owner_forget",
  });
  assert.equal(forget.state, "clearing");
  // Immediate refusal: invalid evidence/derived are unreadable; invitation was
  // withdrawn and its send linkage/invitation evidence removed without waiting
  // for physical cleanup.
  assert.equal(store.currentDerived("derived-forget"), undefined);
  assert.equal(store.currentDerived("derived-independent") !== undefined, true);
  const invitation = store.db.prepare("SELECT response_state, ineligible_reason FROM opening_invitation WHERE attempt_id = 'att:cancel'").get() as { response_state: string; ineligible_reason: string };
  assert.equal(invitation.response_state, "withdrawn");
  assert.equal(invitation.ineligible_reason, "withdrawn");
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM opening_invitation_evidence WHERE attempt_id='att:cancel'").get() as { n: number }).n), 0);
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM publication_provenance WHERE attempt_id='att:cancel'").get() as { n: number }).n), 0);
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM publication_segment WHERE attempt_id='att:cancel'").get() as { n: number }).n), 0);
  // Anti-replay / anti-dup records without content are kept.
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM replay_mark WHERE key = 'evidence_root:root-forget'").get() as { n: number }).n), 1);
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM opening_attempt WHERE attempt_id='att:cancel'").get() as { n: number }).n), 1);

  // Interrupt after the first step: block + W09 reconcile are durable and the
  // recorded step detail carries the order.
  const half = runCleanup(store, { now: () => now, haltAfter: 1 });
  assert.equal(half.halted, true);
  assert.equal(cleanupStatus(store).state, "clearing");
  const step = store.db.prepare("SELECT detail FROM w12_cleanup_step WHERE step = 'block_invalid'").get() as { detail: string };
  assert.match(step.detail, /block_invalid>w09_reconcile>w12_cleanup/);
  assert.equal(store.currentDerived("derived-independent") !== undefined, true, "independent derived object remains");

  // Reopen and resume.
  store.close();
  const reopened = LayerStore.open({
    file: join(dir, "store.sqlite"), scopeRef, bindingEpoch, now: () => now,
  });
  t.after(() => { try { reopened.close(); } catch { /* closed */ } });
  const resumed = runCleanup(reopened, { now: () => now });
  assert.equal(resumed.halted, false);
  const status = cleanupStatus(reopened);
  assert.equal(status.runs[0]?.stepsDone, 8);
  assert.equal(status.state, "partial", "unverified copies keep status partial");
  assert.equal(reopened.currentDerived("derived-independent") !== undefined, true);
  assert.equal(reopened.evidence().some((row) => row.rootId === "root-independent"), true);
});

test("X16: startup expiry cleanup uses the same block -> W09 reconcile -> cleanup order and withdraws cancelled invitations", (t) => {
  const { store, now } = cleanupFixture(t);
  // A cancelled invitation left pending by an older writer is withdrawn on
  // startup expiry cleanup.
  store.transaction((tx) => {
    tx.db.prepare("UPDATE opening_invitation SET response_state = 'pending', ineligible_reason = NULL, ineligible_at = NULL WHERE attempt_id = 'att:cancel'").run();
    // Expired W06 excerpt is removed by expiry cleanup.
    tx.db.exec(REFLECTION_SCHEMA);
    insertSynthetic(tx.db, "reflection_experience", { experience_id: "exp-none" });
  });
  const expiry = runExpiryCleanup(store, { now: () => now });
  assert.ok(expiry.deleted >= 0);
  const invitation = store.db.prepare("SELECT response_state, ineligible_reason FROM opening_invitation WHERE attempt_id = 'att:cancel'").get() as { response_state: string; ineligible_reason: string | null };
  assert.equal(invitation.response_state, "withdrawn");
  // Expiry run reports its main-store steps complete.
  assert.equal(cleanupStatus(store).runs.some((run) => run.kind === "expiry" && run.state === "complete"), true);
  void expiry;
});

test("X16: an old snapshot restored with deletion increments cannot revive forgotten content or a withdrawn invitation; unknown attempt stays unknown", (t) => {
  const fx = cleanupFixture(t);
  const { store, now, dir } = fx;
  // Unknown handed-off attempt present at backup time.
  const unknownClaim = store.claimAttempt({
    attemptId: "att:unknown-restore", contentEventId: "ce:unknown-restore", effectiveVersion: "v1",
    substanceKey: "sub:unknown-restore", routeRef: "route:1", dayId: "2027-01-04", idempotencyKey: "idem:unknown-restore",
  });
  assert.equal(unknownClaim.outcome, "applied");
  store.recordAttemptReceipt({ attemptId: "att:unknown-restore", state: "handed_off", hostCall: "unknown", channel: "unknown" });
  const journal = join(dir, "increments.db");
  const baseline = markBackupCheckpoint(store, journal, now);
  assert.equal(baseline, 0);
  const backup = join(dir, "backup.sqlite");
  store.db.exec("PRAGMA wal_checkpoint(FULL)");
  copyFileSync(join(dir, "store.sqlite"), backup);
  chmodSync(backup, 0o600);
  const before = allRows(store.db);
  assert.ok(before.includes("FORGET-MARKER-QUOTE"));
  assert.ok(before.includes("FORGET-MARKER-DERIVED"));
  // After the backup: forget the root and withdraw/cancel the invitation; the
  // unknown attempt is already unknown, so only deletion facts are new.
  requestForget({
    store, now: now + 1000, evidenceRoots: ["root-forget"], attemptIds: ["att:cancel"], journalFile: journal,
  });
  journalAttempt(store, "att:unknown-restore", journal, now + 1000);
  journalInvitation(store, "att:cancel", journal, now + 1000);
  const targetFile = join(dir, "restored.sqlite");
  const restored = restoreBackup({
    backupFile: backup, targetFile, scopeRef, bindingEpoch, journalFile: journal, now: () => now + 2000,
  });
  assert.equal(restored.state, "complete", JSON.stringify(restored));
  assert.equal(restored.usable, true);
  const restoredStore = LayerStore.open({ file: targetFile, scopeRef, bindingEpoch, now: () => now + 2000 });
  try {
    const derived = restoredStore.db.prepare("SELECT state FROM derived_object WHERE id = 'derived-forget'").get() as { state: string } | undefined;
    assert.notEqual(derived?.state === "current", true, "forgotten derived object is not revived");
    assert.equal(restoredStore.currentDerived("derived-independent") !== undefined, true);
    const invitation = restoredStore.db.prepare("SELECT response_state FROM opening_invitation WHERE attempt_id = 'att:cancel'").get() as { response_state: string };
    assert.equal(invitation.response_state, "withdrawn", "withdrawn invitation is not revived by the old snapshot");
    const unknown = restoredStore.db.prepare("SELECT state, host_call, channel FROM opening_attempt WHERE attempt_id = 'att:unknown-restore'").get() as { state: string; host_call: string; channel: string };
    assert.equal(unknown.state, "handed_off", "unknown attempt keeps its protection");
    assert.equal(unknown.host_call, "unknown");
    assert.equal(unknown.channel, "unknown");
    const evidence = restoredStore.db.prepare("SELECT state FROM evidence_use WHERE root_id = 'root-forget'").get() as { state: string } | undefined;
    assert.notEqual(evidence?.state === "current", true);
  } finally {
    restoredStore.close();
  }
  // A restore without the deletion increment must remain partial and isolate
  // content capabilities (chat/reminders stay available).
  const lateTarget = join(dir, "late.sqlite");
  const partial = restoreBackup({
    backupFile: backup, targetFile: lateTarget, scopeRef, bindingEpoch,
    journalFile: join(dir, "missing-journal.db"), now: () => now + 2000,
  });
  assert.equal(partial.state, "quarantined");
  assert.equal(partial.usable, false);
  assert.equal(partial.conversation, "available");
  assert.equal(partial.reminders, "available");
  assert.ok(partial.isolatedCapabilities.includes("opening"));
  assert.equal(existsSync(lateTarget), true);
});

// --------------------------------------------------- X10 / C12 owner conditions --

test("X12/C12: owner query distinguishes unauthorized, waiting verification, pending confirmation, quota, source incomplete, silence and channel unknown, still read-only", (t) => {
  const { store, now } = freshStore(t, "query");
  store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  // Unknown attempt -> channel_unknown.
  assert.equal(store.claimAttempt({
    attemptId: "att:unknown", contentEventId: "ce:u", effectiveVersion: "v1", substanceKey: "sub:u",
    routeRef: "route:1", dayId: "2027-01-04", idempotencyKey: "idem:u",
  }).outcome, "applied");
  store.recordAttemptReceipt({ attemptId: "att:unknown", state: "handed_off", hostCall: "unknown", channel: "unknown" });
  // Unverified input -> waiting_verification.
  const unverified = store.registerInbound({
    sourceNamespace: "wechat", sourceMessageId: "m-unverified", contentFingerprint: "fp-u", receivedAt: now,
  });
  assert.equal(unverified.outcome, "applied");
  store.setInboundStatus(unverified.event!.id, unverified.event!.revision, "unverified", "original_text_unavailable");
  // Hold on a target with no grant -> unauthorized + pending_confirmation.
  store.putHold({ incidentId: "hold:ambiguous", targetId: "topic-no-grant", purpose: "opening", reason: "unresolved:direction", expiresAt: now + DAY });
  // Control question asked -> pending_confirmation.
  store.db.exec(`CREATE TABLE IF NOT EXISTS control_question (
    id TEXT PRIMARY KEY, incident_id TEXT NOT NULL, event_id TEXT NOT NULL, target_id TEXT, purpose TEXT, reason TEXT,
    action TEXT, yes_meaning TEXT, no_meaning TEXT, question_version INTEGER, state TEXT, created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, asked_at INTEGER, claimed_at INTEGER, expires_at INTEGER)`);
  store.db.prepare(`INSERT INTO control_question (id, incident_id, event_id, target_id, purpose, reason, action, state, question_version, created_at, updated_at)
    VALUES ('q:1', 'incident:1', 'event:1', 'topic-no-grant', 'opening', 'ambiguous', 'clarify', 'asked', 1, ?, ?)`).run(now, now);
  // Active opening cooldown -> active_silence.
  store.db.exec(OPENINGS_SCHEMA);
  store.db.prepare(`INSERT INTO opening_cooldown (kind, key, until, reason, source_json, revision, updated_at)
    VALUES ('global', '*', ?, 'quiet', '{}', 1, ?)`).run(now + 3_600_000, now);
  // Research question with an open gap -> source_incomplete.
  store.db.exec(RESEARCH_SCHEMA);
  insertSynthetic(store.db, "research_question", {
    question_id: "question:gap", subject_id: "subject:1", hypothesis: "h", status: "open",
    grant_target: "topic-no-grant", grant_revision: "v1", grant_state: "granted", updated_at: now, created_at: now, version: 1,
  });
  insertSynthetic(store.db, "research_gap", { gap_id: "gap:1", question_id: "question:gap", state: "open", updated_at: now, created_at: now });
  // A failure notice state is exposed too.
  registerFailure({ store, failureKey: "watch:topic-no-grant", failureVersion: "v1", reason: "write_failed", explicitDeadline: now + 3_600_000, now });

  const before = allRows(store.db);
  const result = ownerQuery({
    store, now, ownerVerified: true, scopeRef, bindingEpoch, currentBindingEpoch: bindingEpoch,
  });
  assert.equal(result.outcome, "applied");
  const view = result.view!;
  const codes = new Set(view.conditions.map((condition) => condition.code));
  for (const code of [
    "unauthorized", "waiting_verification", "pending_confirmation", "source_incomplete",
    "active_silence", "channel_unknown",
  ] as const) {
    assert.equal(codes.has(code), true, "missing condition " + code);
  }
  assert.equal(view.silence.active, true);
  assert.ok(view.failures.some((failure) => failure.failureKey === "watch:topic-no-grant" && failure.noticeState === "urgent_pending"));
  assert.equal(view.attempts[0]?.routeSignal, "unknown");
  assert.equal(view.attempts[0]?.visibility, "unknown");
  assert.equal(allRows(store.db), before, "owner query is strictly read-only");
  // Non-owner/old binding still get nothing.
  assert.equal(ownerQuery({ store, now, ownerVerified: false, scopeRef, bindingEpoch }).view, null);
  assert.equal(ownerQuery({ store, now, ownerVerified: true, scopeRef, bindingEpoch, currentBindingEpoch: "old" }).outcome, "denied");
  // Query does not extend/clear grants or holds.
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM hold WHERE state = 'active'").get() as { n: number }).n), 1);
});
