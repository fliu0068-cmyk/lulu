// L10-1231-D W12 (E1, synthetic only): runExpiryCleanup is self-ordered
// (block invalid/withdrawn content -> W09 reconcile -> W12 cleanup) and safe
// for standalone, Service startup/periodic, interrupted and old-backup paths.
// Temporary SQLite only; fixed clocks; no network, model or personal data.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import { LayerStore } from "../core/index.ts";
import { REFLECTION_SCHEMA } from "../core/reflection/schema.ts";
import { OPENINGS_SCHEMA } from "../core/openings/schema.ts";
import { privateDir, startAt } from "../core/test/store-support.ts";
import {
  appendIncrement, cleanupStatus, markBackupCheckpoint, migrate, requestForget, restoreBackup, runCleanup, runExpiryCleanup,
} from "../src/migration/index.ts";
import { MIGRATION_SCHEMA } from "../src/migration/schema.ts";
import { main, sessionKey, type Config } from "../src/config.ts";
import type { Model } from "../src/model.ts";
import { Service, type Port } from "../src/service.ts";
import { insertSynthetic, seedLayerSource } from "./w12-fixtures.ts";

const scopeRef = "scope-d-w12";
const bindingEpoch = "binding-d-w12";
const DAY = 86_400_000;
const MARKER = "D-W12-SECRET-MARKER";

function allText(db: DatabaseSync): string {
  const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[])
    .map((row) => row.name).filter((name) => !name.startsWith("sqlite_"));
  let text = "";
  for (const table of tables) {
    for (const row of db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]) text += JSON.stringify(row);
  }
  return text;
}

function fileHash(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function userVersion(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  } finally {
    db.close();
  }
}

function readStore<T>(file: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function newStore(t: TestContext, dir: string, file: string, now: () => number): LayerStore {
  const store = LayerStore.open({
    file, scopeRef, bindingEpoch, sessionEpoch: "s1", timeZone: "Asia/Shanghai", create: true, now,
  });
  t.after(() => { try { store.close(); } catch { /* closed */ } });
  return store;
}

function contribution(
  tx: Parameters<Parameters<LayerStore["transaction"]>[0]>[0], rootId: string, excerpt: string, now: number, expiresAt: number,
) {
  const result = tx.recordContribution({
    rootType: "inbound", rootId, rootVersion: "1", purpose: "learning", subjectId: "h-target",
    factId: "fact:" + rootId, signal: "explicit", excerpt, occurredAt: now, expiresAt,
  });
  if (!result.evidence) throw Error("fixture evidence missing");
  return result.evidence;
}

interface OrderIds {
  lateId: string;
  lateRevision: number;
  keepId: string;
  keepRevision: number;
}

/** Synthetic late data: root-late was forgotten (replay mark) but a backup or
 * racing writer re-introduced it as current evidence. A stale experience has
 * only that basis; an independent experience can be rebuilt from root-keep. */
function orderFixture(t: TestContext) {
  const dir = privateDir(t, "lulu-d-w12-order-");
  const file = join(dir, "live.sqlite");
  const now = startAt;
  const store = newStore(t, dir, file, () => now);
  const ids: OrderIds = { lateId: "", lateRevision: 0, keepId: "", keepRevision: 0 };
  store.transaction((tx) => {
    const late = contribution(tx, "root-late", `${MARKER}-late`, now, now + 7 * DAY);
    const keep = contribution(tx, "root-keep", "INDEPENDENT-KEEP-MARKER", now, now + 7 * DAY);
    contribution(tx, "root-expired", `${MARKER}-expired`, now, now + 7 * DAY);
    // Mature the synthetic excerpt past its expiry (recordContribution does
    // not admit an already-expired contribution).
    tx.db.prepare("UPDATE evidence_use SET expires_at = ? WHERE root_id = 'root-expired'").run(now - 1);
    ids.lateId = late.id; ids.lateRevision = late.revision;
    ids.keepId = keep.id; ids.keepRevision = keep.revision;
    const lateGroup = [{ kind: "evidence" as const, id: late.id, revision: late.revision }];
    const keepGroup = [{ kind: "evidence" as const, id: keep.id, revision: keep.revision }];
    tx.addDerived({
      type: "summary.v1", id: "derived-late", payload: { marker: `${MARKER}-derived`, rootId: "root-late" }, groups: [lateGroup],
    });
    tx.addDerived({
      type: "summary.v1", id: "derived-keep", payload: { marker: "UNRELATED-KEEP-DERIVED" }, groups: [keepGroup],
    });
    // Reflection derived payloads carry their support groups, as W09 writes them,
    // so the W12 replay block can invalidate the stale derived revisions.
    tx.addDerived({
      type: "reflection_experience", id: "exp-retire",
      payload: { experienceId: "exp-retire", groups: [lateGroup] }, groups: [lateGroup],
    });
    tx.addDerived({
      type: "reflection_experience", id: "exp-rebuild",
      payload: { experienceId: "exp-rebuild", groups: [lateGroup, keepGroup] }, groups: [lateGroup, keepGroup],
    });
  });
  const db = store.db;
  db.exec(REFLECTION_SCHEMA);
  db.exec(OPENINGS_SCHEMA);
  insertSynthetic(db, "reflection_experience", {
    experience_id: "exp-retire", revision: 1, goal: "opening.competition", conditions_json: "{}",
    baseline_action: "a", chosen_action: "b", actual_action: "b", result_json: "{}",
    support_groups_json: JSON.stringify([[{ kind: "evidence", id: ids.lateId, revision: ids.lateRevision }]]),
    applicability_json: "{}", influence_json: "[]", stage: "trial", status: "active",
    created_at: now, updated_at: now,
  });
  insertSynthetic(db, "reflection_experience", {
    experience_id: "exp-rebuild", revision: 1, goal: "opening.competition", conditions_json: "{}",
    baseline_action: "a", chosen_action: "b", actual_action: "b", result_json: "{}",
    support_groups_json: JSON.stringify([
      [{ kind: "evidence", id: ids.lateId, revision: ids.lateRevision }],
      [{ kind: "evidence", id: ids.keepId, revision: ids.keepRevision }],
    ]),
    applicability_json: "{}", influence_json: "[]", stage: "trial", status: "active",
    created_at: now, updated_at: now,
  });
  // A cancelled attempt whose invitation an older writer left pending, plus an
  // unrelated live invitation that cleanup must not touch.
  insertSynthetic(db, "opening_attempt", {
    attempt_id: "att:cancelled", state: "cancelled_before_call", content_event_id: "ce:cancelled",
    effective_version: "v1", substance_key: "sub:cancelled", idempotency_key: "idem:cancelled",
  });
  insertSynthetic(db, "opening_attempt", {
    attempt_id: "att:open", state: "claimed", content_event_id: "ce:open",
    effective_version: "v1", substance_key: "sub:open", idempotency_key: "idem:open",
  });
  insertSynthetic(db, "opening_invitation", {
    invitation_id: "inv:cancelled", attempt_id: "att:cancelled", proposal_id: "proposal:cancelled",
    class_id: "class", origin: "owner_update", content_key: "key:cancelled", invited_at: now,
    response_state: "pending", ineligible_reason: null, ineligible_at: null, created_at: now, updated_at: now,
  });
  insertSynthetic(db, "opening_invitation", {
    invitation_id: "inv:open", attempt_id: "att:open", proposal_id: "proposal:open",
    class_id: "class", origin: "owner_update", content_key: "key:open", invited_at: now,
    response_state: "pending", ineligible_reason: null, ineligible_at: null, created_at: now, updated_at: now,
  });
  insertSynthetic(db, "opening_invitation_evidence", {
    evidence_id: "ieve:cancelled", attempt_id: "att:cancelled", invitation_id: "inv:cancelled",
    proposal_id: "proposal:cancelled", source: "host", trust: "verified", observed_at: now,
    evidence_ref: "ref:cancelled", disposition: "observed", recorded_at: now, updated_at: now,
  });
  insertSynthetic(db, "opening_invitation_evidence", {
    evidence_id: "ieve:open", attempt_id: "att:open", invitation_id: "inv:open",
    proposal_id: "proposal:open", source: "host", trust: "verified", observed_at: now,
    evidence_ref: "ref:open", disposition: "observed", recorded_at: now, updated_at: now,
  });
  // root-late was forgotten before this late row arrived.
  store.transaction((tx) => {
    tx.db.prepare("INSERT INTO replay_mark(key, first_at, seq, reason) VALUES ('evidence_root:root-late', ?, 1, 'owner_forget')")
      .run(now - 1000);
  });
  // Deletion/withdrawal order probe: each trigger records the stale
  // experience's status at the moment cleanup acts.
  db.exec(`CREATE TABLE d_w12_audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, reflection_status TEXT, target TEXT);
    CREATE TRIGGER d_w12_audit_invite AFTER UPDATE OF response_state ON opening_invitation
      WHEN new.response_state = 'withdrawn' AND old.response_state <> 'withdrawn'
      BEGIN
        INSERT INTO d_w12_audit(event, reflection_status, target) VALUES (
          'invitation_withdrawn',
          (SELECT status FROM reflection_experience WHERE experience_id = 'exp-retire'), new.attempt_id);
      END;
    CREATE TRIGGER d_w12_audit_evidence AFTER DELETE ON evidence_use
      WHEN old.root_id = 'root-late'
      BEGIN
        INSERT INTO d_w12_audit(event, reflection_status, target) VALUES (
          'evidence_deleted',
          (SELECT status FROM reflection_experience WHERE experience_id = 'exp-retire'), old.root_id);
      END;
    CREATE TRIGGER d_w12_audit_derived AFTER DELETE ON derived_object
      WHEN old.id = 'derived-late'
      BEGIN
        INSERT INTO d_w12_audit(event, reflection_status, target) VALUES (
          'derived_deleted',
          (SELECT status FROM reflection_experience WHERE experience_id = 'exp-retire'), old.id);
      END;`);
  return { dir, file, store, now, ids };
}

test("X16 direct: standalone runExpiryCleanup blocks withdrawal/invalid data, lets W09 reconcile, then cleans old bases", (t) => {
  const { store, now, ids } = orderFixture(t);
  const expiry = runExpiryCleanup(store, { now: () => now });
  assert.equal(expiry.state, "complete");
  assert.ok(expiry.deleted >= 4, "blocked evidence/derived plus expired basis are counted");

  const audit = store.db.prepare("SELECT event, reflection_status, target FROM d_w12_audit ORDER BY seq").all() as {
    event: string; reflection_status: string | null; target: string | null;
  }[];
  assert.deepEqual(audit.map((row) => row.event), ["invitation_withdrawn", "evidence_deleted", "derived_deleted"]);
  assert.equal(audit[0]?.reflection_status, "active", "the cancelled invitation is withdrawn before W09 reconcile");
  assert.equal(audit[0]?.target, "att:cancelled");
  assert.equal(audit[1]?.reflection_status, "retired", "W09 retired the stale experience before its old basis was deleted");
  assert.equal(audit[1]?.target, "root-late");
  assert.equal(audit[2]?.reflection_status, "retired");

  const detail = (store.db.prepare("SELECT detail FROM w12_cleanup_step WHERE step = 'expiry'").get() as { detail: string }).detail;
  assert.match(detail, /blocked=\d+;w09_reconcile=0\/1\/0\/1;deleted=\d+;phase_order=block_invalid>w09_reconcile>w12_cleanup/);

  const latest = (id: string) => store.db.prepare(
    "SELECT revision, status, status_reason, support_groups_json FROM reflection_experience WHERE experience_id = ? ORDER BY revision DESC LIMIT 1",
  ).get(id) as { revision: number; status: string; status_reason: string | null; support_groups_json: string };
  const retired = latest("exp-retire");
  assert.equal(retired.revision, 1);
  assert.equal(retired.status, "retired");
  assert.equal(retired.status_reason, "basis_revoked");
  assert.deepEqual(JSON.parse(retired.support_groups_json), []);
  const rebuilt = latest("exp-rebuild");
  assert.equal(rebuilt.revision, 2, "W09 rebuilt the experience from remaining independent support");
  assert.equal(rebuilt.status, "active");
  assert.equal(rebuilt.status_reason, "rebuilt_from_remaining_roots");
  const groups = JSON.parse(rebuilt.support_groups_json) as { id: string }[][];
  assert.equal(groups.flat().some((member) => member.id === ids.lateId), false, "the rebuilt experience no longer references the invalid basis");
  assert.equal(groups.flat().some((member) => member.id === ids.keepId), true);

  assert.equal(store.currentDerived("derived-late"), undefined);
  assert.equal(store.currentDerived("derived-keep") !== undefined, true, "independent derived data survives");
  assert.equal(store.currentDerived("exp-retire"), undefined);
  assert.equal(store.currentDerived("exp-rebuild")?.revision, 2);
  assert.equal(store.evidence().some((row) => row.rootId === "root-late"), false, "invalid late evidence is physically removed");
  assert.equal(store.evidence().some((row) => row.rootId === "root-expired"), false, "expired evidence is still removed");
  assert.equal(store.evidence().some((row) => row.rootId === "root-keep"), true, "independent evidence stays");
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM replay_mark WHERE key = 'evidence_root:root-late' AND reason = 'owner_forget'").get() as { n: number }).n), 1,
    "the content-free replay mark remains");
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM reflection_recompute_log WHERE experience_id = 'exp-retire' AND action = 'retired' AND reason = 'basis_revoked'").get() as { n: number }).n), 1);
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM reflection_recompute_log WHERE experience_id = 'exp-rebuild' AND action = 'rebuilt' AND reason = 'remaining_independent_groups'").get() as { n: number }).n), 1);

  const invitations = store.db.prepare("SELECT attempt_id, response_state, ineligible_reason FROM opening_invitation ORDER BY attempt_id").all() as {
    attempt_id: string; response_state: string; ineligible_reason: string | null;
  }[];
  assert.deepEqual(invitations.map((row) => ({ ...row })), [
    { attempt_id: "att:cancelled", response_state: "withdrawn", ineligible_reason: "withdrawn" },
    { attempt_id: "att:open", response_state: "pending", ineligible_reason: null },
  ]);
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM opening_invitation_evidence WHERE attempt_id = 'att:cancelled'").get() as { n: number }).n), 0);
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM opening_invitation_evidence WHERE attempt_id = 'att:open'").get() as { n: number }).n), 1);
});

test("X16/J2: an interrupted expiry cleanup stays unreadable and a resumed standalone run finishes before the forget worker", (t) => {
  const dir = privateDir(t, "lulu-d-w12-interrupt-");
  const file = join(dir, "live.sqlite");
  const now = startAt;
  const store = newStore(t, dir, file, () => now);
  store.transaction((tx) => {
    const forget = contribution(tx, "root-forget", `${MARKER}-forget`, now, now + 7 * DAY);
    const keep = contribution(tx, "root-keep", "INTERRUPT-KEEP-MARKER", now, now + 7 * DAY);
    tx.addDerived({
      type: "summary.v1", id: "derived-forget",
      payload: { marker: `${MARKER}-derived`, rootId: "root-forget" },
      groups: [[{ kind: "evidence", id: forget.id, revision: forget.revision }]],
    });
    tx.addDerived({
      type: "summary.v1", id: "derived-keep", payload: { marker: "INTERRUPT-KEEP-DERIVED" },
      groups: [[{ kind: "evidence", id: keep.id, revision: keep.revision }]],
    });
  });
  const forget = requestForget({ store, now, evidenceRoots: ["root-forget"] });
  assert.equal(forget.state, "clearing");
  assert.equal(store.currentDerived("derived-forget"), undefined, "revocation denies reads before any cleanup");
  const before = store.db.prepare("SELECT state FROM evidence_use WHERE root_id = 'root-forget'").get() as { state: string };
  assert.equal(before.state, "invalid");
  // Simulate a crash between W09 reconcile and physical deletion. The whole
  // expiry transaction rolls back; revoked content must stay invalid.
  store.db.exec(`CREATE TRIGGER d_w12_interrupt BEFORE DELETE ON evidence_use
    WHEN old.root_id = 'root-forget' BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END;`);
  assert.throws(() => runExpiryCleanup(store, { now: () => now }), /simulated interruption/);
  const afterCrash = store.db.prepare("SELECT state FROM evidence_use WHERE root_id = 'root-forget'").get() as { state: string };
  assert.equal(afterCrash.state, "invalid", "the rolled-back cleanup did not revive revoked content");
  assert.equal(store.currentDerived("derived-forget"), undefined);
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM w12_cleanup_run WHERE kind = 'expiry'").get() as { n: number }).n), 0,
    "the aborted expiry transaction left no half-finished run row");
  assert.equal(cleanupStatus(store).state, "clearing", "the original forget run is still pending");

  store.db.exec("DROP TRIGGER d_w12_interrupt");
  const resumed = runExpiryCleanup(store, { now: () => now });
  assert.ok(resumed.deleted >= 2);
  assert.equal(store.db.prepare("SELECT 1 AS ok FROM evidence_use WHERE root_id = 'root-forget'").get(), undefined);
  assert.equal(store.db.prepare("SELECT 1 AS ok FROM derived_object WHERE id = 'derived-forget'").get(), undefined);
  assert.equal(store.currentDerived("derived-keep") !== undefined, true, "independent data survives the interrupted cleanup");
  assert.equal(allText(store.db).includes(`${MARKER}-forget`), false);
  assert.equal(allText(store.db).includes(`${MARKER}-derived`), false);

  const cleaned = runCleanup(store, { now: () => now });
  assert.equal(cleaned.halted, false);
  const status = cleanupStatus(store);
  assert.equal(status.runs.find((run) => run.kind === "forget")?.stepsDone, 8);
  assert.equal(status.state, "partial", "unverified external copies keep the forget status partial");
  assert.ok(status.unverifiedCopies.includes("backup"));
  assert.equal(store.evidence().some((row) => row.rootId === "root-keep"), true);
});

test("X16/J2: repeated standalone expiry cleanup at one fixed clock is idempotent and never updates a different run", (t) => {
  const dir = privateDir(t, "lulu-d-w12-idempotent-");
  const file = join(dir, "live.sqlite");
  const now = startAt;
  const store = newStore(t, dir, file, () => now);
  store.transaction((tx) => {
    const late = contribution(tx, "root-late", `${MARKER}-late`, now, now + 7 * DAY);
    const keep = contribution(tx, "root-keep", "IDEMPOTENT-KEEP-MARKER", now, now + 7 * DAY);
    tx.addDerived({
      type: "summary.v1", id: "derived-late", payload: { marker: `${MARKER}-derived`, rootId: "root-late" },
      groups: [[{ kind: "evidence", id: late.id, revision: late.revision }]],
    });
    tx.addDerived({
      type: "summary.v1", id: "derived-keep", payload: { marker: "IDEMPOTENT-KEEP-DERIVED" },
      groups: [[{ kind: "evidence", id: keep.id, revision: keep.revision }]],
    });
  });
  store.transaction((tx) => {
    tx.db.prepare("INSERT INTO replay_mark(key, first_at, seq, reason) VALUES ('evidence_root:root-late', ?, 1, 'owner_forget')")
      .run(now - 1000);
  });
  const first = runExpiryCleanup(store, { now: () => now });
  assert.equal(first.state, "complete");
  assert.ok(first.deleted >= 4, "blockInvalidTx re-invalidated the late evidence and derived before deletion");
  assert.equal(store.evidence().some((row) => row.rootId === "root-late"), false);
  assert.equal(store.currentDerived("derived-late"), undefined);
  assert.equal(store.currentDerived("derived-keep") !== undefined, true);
  assert.equal(store.evidence().some((row) => row.rootId === "root-keep"), true);

  // A pre-existing expiry row whose run_id sorts after any fresh UUID and has
  // the same requested_at used to be selected by ORDER BY requested_at, run_id
  // DESC, so the new run was left "clearing". The new run must keep its own id.
  store.db.exec(MIGRATION_SCHEMA);
  store.db.prepare(`INSERT INTO w12_cleanup_run
    (run_id, kind, state, requested_at, updated_at, cursor, steps_json, selectors_json, deleted_json, notes_json)
    VALUES ('zzzz-legacy-expiry', 'expiry', 'complete', ?, ?, 1, '["expiry"]', '{}', '{"expiry":424242}', '[]')`).run(now, now);
  const second = runExpiryCleanup(store, { now: () => now });
  assert.equal(second.state, "complete");
  const runs = cleanupStatus(store).runs.filter((run) => run.kind === "expiry");
  assert.equal(runs.length, 3, "first run + unrelated legacy run + second run");
  assert.equal(runs.every((run) => run.state === "complete"), true, "the second run is complete even at the same clock tick");
  const legacy = store.db.prepare("SELECT cursor, deleted_json FROM w12_cleanup_run WHERE run_id = 'zzzz-legacy-expiry'").get() as {
    cursor: number; deleted_json: string;
  };
  assert.equal(legacy.cursor, 1);
  assert.equal(legacy.deleted_json, '{"expiry":424242}', "the second run never overwrites another run row");
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM w12_cleanup_step WHERE run_id = 'zzzz-legacy-expiry'").get() as { n: number }).n), 0);
  assert.equal(store.evidence().some((row) => row.rootId === "root-keep"), true);
  assert.equal(store.currentDerived("derived-keep") !== undefined, true);
  assert.equal(store.evidence().some((row) => row.rootId === "root-late"), false);
  assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM replay_mark WHERE key = 'evidence_root:root-late'").get() as { n: number }).n), 1);
});

test("X16: an old v3 backup is never restored directly; v3 migration then v4 deletion-increment replay cannot revive forgotten data", (t) => {
  const dir = privateDir(t, "lulu-d-w12-v3-");
  const sourceFile = join(dir, "old-v3-backup.sqlite");
  const now = startAt;
  const source = LayerStore.open({
    file: sourceFile, scopeRef, bindingEpoch, sessionEpoch: "sL", timeZone: "Asia/Shanghai", create: true, now: () => now,
  });
  let forgetEvidenceId = "";
  try {
    seedLayerSource(source, now);
    source.transaction((tx) => {
      const forget = contribution(tx, "root-oldbackup", `${MARKER}-oldbackup`, now, now + 7 * DAY);
      contribution(tx, "root-oldbackup-keep", "OLD-BACKUP-KEEP-MARKER", now, now + 7 * DAY);
      forgetEvidenceId = forget.id;
      tx.addDerived({
        type: "summary.v1", id: "derived-oldbackup",
        payload: { marker: `${MARKER}-oldbackup-derived`, rootId: "root-oldbackup" },
        groups: [[{ kind: "evidence", id: forget.id, revision: forget.revision }]],
      });
    });
  } finally {
    source.close();
  }
  const raw = new DatabaseSync(sourceFile);
  raw.exec("PRAGMA user_version = 3");
  raw.close();
  chmodSync(sourceFile, 0o600);
  const beforeHash = fileHash(sourceFile);
  assert.equal(userVersion(sourceFile), 3);

  // No unsafe direct v3 restore: the active v4 reader rejects it before any
  // target is created or the backup is modified.
  const directTarget = join(dir, "direct-v3-restore.sqlite");
  assert.throws(() => restoreBackup({
    backupFile: sourceFile, targetFile: directTarget, journalFile: join(dir, "no-journal.db"),
    scopeRef, bindingEpoch, now: () => now,
  }), /Unknown layer store format version/);
  assert.equal(existsSync(directTarget), false, "a refused v3 restore leaves no isolated target");
  assert.equal(userVersion(sourceFile), 3);
  assert.equal(fileHash(sourceFile), beforeHash, "the v3 source stays byte-identical");

  // W12 migration is the only path to v4: read-only source, independent target.
  const options = {
    migrationId: "mig-d-w12-oldbackup", writerId: "writer-d", sourceFile,
    targetFile: join(dir, "migrated-v4.sqlite"), pointerFile: join(dir, "active-writer.json"),
    planFile: join(dir, "plan-oldbackup.json"), lockFile: join(dir, "lock-oldbackup"),
    scopeRef, bindingEpoch, oldWriterStopped: true, now: () => now,
  };
  const migrated = migrate(options);
  assert.equal(migrated.outcome, "applied", JSON.stringify(migrated));
  assert.equal(migrated.report?.sourceVersion, "lulu.layer10.v1/3");
  assert.equal(migrated.report?.targetVersion, "lulu.layer10.v1/4");
  assert.equal(userVersion(sourceFile), 3);
  assert.equal(fileHash(sourceFile), beforeHash, "migration never upgrades the old backup in place");
  assert.equal(userVersion(options.targetFile), 4);

  // Take a v4 backup at a checkpoint, then forget after it with a separate
  // safety journal (the deletion increment is what an old snapshot replays).
  const journal = join(dir, "increments.db");
  const backup = join(dir, "v4-backup.sqlite");
  const migratedStore = LayerStore.open({ file: options.targetFile, scopeRef, bindingEpoch, now: () => now });
  try {
    assert.ok(migratedStore.db.prepare("SELECT 1 AS ok FROM evidence_use WHERE id = ?").get(forgetEvidenceId), "v3 evidence was migrated");
    assert.equal(markBackupCheckpoint(migratedStore, journal, now), 0);
    migratedStore.db.exec("PRAGMA wal_checkpoint(FULL)");
    copyFileSync(options.targetFile, backup);
    chmodSync(backup, 0o600);
    const forget = requestForget({ store: migratedStore, now: now + 1000, evidenceRoots: ["root-oldbackup"], journalFile: journal });
    assert.equal(forget.state, "clearing");
    assert.ok(forget.invalidatedEvidence >= 1);
  } finally {
    migratedStore.close();
  }
  const restoredTarget = join(dir, "restored-v4.sqlite");
  const restored = restoreBackup({
    backupFile: backup, targetFile: restoredTarget, scopeRef, bindingEpoch, journalFile: journal, now: () => now + 2000,
  });
  assert.equal(restored.state, "complete", JSON.stringify(restored));
  assert.equal(restored.usable, true);
  const restoredStore = LayerStore.open({ file: restoredTarget, scopeRef, bindingEpoch, now: () => now + 2000 });
  try {
    assert.equal(restoredStore.evidence().some((row) => row.rootId === "root-oldbackup"), false,
      "the deletion increment and restore cleanup keep forgotten evidence out of the usable copy");
    assert.equal(restoredStore.db.prepare("SELECT 1 AS ok FROM derived_object WHERE id = 'derived-oldbackup'").get(), undefined,
      "forgotten derived content is not revived");
    assert.equal((restoredStore.db.prepare("SELECT reason FROM replay_mark WHERE key = 'evidence_root:root-oldbackup'").get() as { reason: string } | undefined)?.reason, "owner_forget");
    assert.equal(restoredStore.evidence().some((row) => row.rootId === "root-oldbackup-keep" && row.state === "current"), true);

    // The recovered old backup already went through the same self-ordered
    // cleanup before it was usable; repeating it standalone is idempotent.
    const cleaned = runExpiryCleanup(restoredStore, { now: () => now + 2000 });
    assert.equal(cleaned.state, "complete");
    assert.equal(restoredStore.db.prepare("SELECT 1 AS ok FROM evidence_use WHERE root_id = 'root-oldbackup'").get(), undefined);
    assert.equal(restoredStore.db.prepare("SELECT 1 AS ok FROM derived_object WHERE id = 'derived-oldbackup'").get(), undefined);
    assert.equal(Number((restoredStore.db.prepare("SELECT count(*) AS n FROM replay_mark WHERE key = 'evidence_root:root-oldbackup'").get() as { n: number }).n), 1);
    assert.equal(restoredStore.evidence().some((row) => row.rootId === "root-oldbackup-keep"), true);
    const detail = restoredStore.db.prepare("SELECT detail FROM w12_cleanup_step WHERE step = 'expiry'").get() as { detail: string };
    assert.match(detail.detail, /phase_order=block_invalid>w09_reconcile>w12_cleanup/);
    const repeated = runExpiryCleanup(restoredStore, { now: () => now + 2000 });
    assert.equal(repeated.state, "complete");
    assert.equal(restoredStore.evidence().some((row) => row.rootId === "root-oldbackup-keep"), true);
  } finally {
    restoredStore.close();
  }
});

test("X16/J2: restoring a backup with replay-marked late evidence blocks and cleans it before the copy is usable", (t) => {
  const dir = privateDir(t, "lulu-d-w12-latebackup-");
  const file = join(dir, "live.sqlite");
  const now = startAt;
  const store = newStore(t, dir, file, () => now);
  store.transaction((tx) => {
    const late = contribution(tx, "root-late", `${MARKER}-late`, now, now + 7 * DAY);
    const keep = contribution(tx, "root-keep", "LATE-BACKUP-KEEP-MARKER", now, now + 7 * DAY);
    tx.addDerived({
      type: "summary.v1", id: "derived-late", payload: { marker: `${MARKER}-derived`, rootId: "root-late" },
      groups: [[{ kind: "evidence", id: late.id, revision: late.revision }]],
    });
    tx.addDerived({
      type: "summary.v1", id: "derived-keep", payload: { marker: "LATE-BACKUP-KEEP-DERIVED" },
      groups: [[{ kind: "evidence", id: keep.id, revision: keep.revision }]],
    });
  });
  // The snapshot itself contains both the mark and re-introduced current
  // evidence (a racing writer or an older replay wrote late data).
  store.transaction((tx) => {
    tx.db.prepare("INSERT INTO replay_mark(key, first_at, seq, reason) VALUES ('evidence_root:root-late', ?, 1, 'owner_forget')")
      .run(now - 1000);
  });
  const journal = join(dir, "journal.db");
  assert.equal(appendIncrement(journal, "restriction", {}, now), 1);
  assert.equal(markBackupCheckpoint(store, journal, now), 1);
  store.db.exec("PRAGMA wal_checkpoint(FULL)");
  const backup = join(dir, "late-backup.sqlite");
  copyFileSync(file, backup);
  chmodSync(backup, 0o600);
  const target = join(dir, "restored-late.sqlite");
  const restored = restoreBackup({
    backupFile: backup, targetFile: target, scopeRef, bindingEpoch, journalFile: journal, now: () => now,
  });
  assert.equal(restored.state, "complete", JSON.stringify(restored));
  assert.equal(restored.usable, true);
  const restoredStore = LayerStore.open({ file: target, scopeRef, bindingEpoch, now: () => now });
  try {
    assert.equal(restoredStore.evidence().some((row) => row.rootId === "root-late"), false,
      "late evidence under a replay mark is blocked and removed before restore returns usable");
    assert.equal(restoredStore.currentDerived("derived-late"), undefined);
    assert.equal(restoredStore.currentDerived("derived-keep") !== undefined, true, "independent derived data survives");
    assert.equal(restoredStore.evidence().some((row) => row.rootId === "root-keep"), true);
    assert.equal(Number((restoredStore.db.prepare("SELECT count(*) AS n FROM replay_mark WHERE key = 'evidence_root:root-late'").get() as { n: number }).n), 1);
    const detail = restoredStore.db.prepare("SELECT detail FROM w12_cleanup_step WHERE step = 'expiry'").get() as { detail: string };
    assert.match(detail.detail, /phase_order=block_invalid>w09_reconcile>w12_cleanup/);
  } finally {
    restoredStore.close();
  }
});

test("X16/J2 Service startup and periodic maintenance: W09 reconcile happens before expiry deletes an old basis", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lulu-d-w12-service-"));
  const root = join(directory, "layer10");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
  const owner = "owner-d-w12";
  const device = "device-d-w12";
  const serviceScope = "lulu.scope." + sha([owner]);
  const serviceBinding = "b." + sha([owner, device, null, null, null]);
  const file = join(root, serviceBinding + ".db");
  const at = startAt;
  const clock = { now: at };
  let retiringId = "";
  let retiringRevision = 0;
  const seed = LayerStore.open({
    file, scopeRef: serviceScope, bindingEpoch: serviceBinding, create: true, timeZone: "Asia/Shanghai", now: () => clock.now,
  });
  try {
    seed.transaction((tx) => {
      const retiring = contribution(tx, "root-periodic", `${MARKER}-periodic`, at, at + 60_000);
      const keep = contribution(tx, "root-periodic-keep", "PERIODIC-KEEP-MARKER", at, at + 7 * DAY);
      retiringId = retiring.id;
      retiringRevision = retiring.revision;
      const retiringGroup = [{ kind: "evidence" as const, id: retiring.id, revision: retiring.revision }];
      tx.addDerived({
        type: "reflection_experience", id: "exp-periodic",
        payload: { experienceId: "exp-periodic", groups: [retiringGroup] }, groups: [retiringGroup],
      });
      tx.addDerived({
        type: "summary.v1", id: "derived-periodic-keep", payload: { marker: "PERIODIC-KEEP-DERIVED" },
        groups: [[{ kind: "evidence" as const, id: keep.id, revision: keep.revision }]],
      });
    });
    seed.db.exec(REFLECTION_SCHEMA);
    insertSynthetic(seed.db, "reflection_experience", {
      experience_id: "exp-periodic", revision: 1, goal: "opening.competition", conditions_json: "{}",
      baseline_action: "a", chosen_action: "b", actual_action: "b", result_json: "{}",
      support_groups_json: JSON.stringify([[{ kind: "evidence", id: retiringId, revision: retiringRevision }]]),
      applicability_json: "{}", influence_json: "[]", stage: "trial", status: "active",
      created_at: at, updated_at: at,
    });
    seed.db.exec(`CREATE TABLE d_w12_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, reflection_status TEXT, target TEXT);
      CREATE TRIGGER d_w12_audit_delete AFTER DELETE ON evidence_use
        WHEN old.root_id = 'root-periodic'
        BEGIN
          INSERT INTO d_w12_audit(event, reflection_status, target) VALUES (
            'evidence_deleted',
            (SELECT status FROM reflection_experience WHERE experience_id = 'exp-periodic'), old.root_id);
        END;`);
  } finally {
    seed.close();
  }

  const jobs = new Map<string, { job: Parameters<PluginServiceSchedulerV1["schedule"]>[0]; dueAt: number }>();
  const logs: string[] = [];
  const model: Model = async () => ({ format: "observation.v2", items: [] });
  const port: Port = {
    directory, signal: new AbortController().signal, now: () => clock.now,
    log: (event) => { logs.push(event); },
    schedule: (job) => {
      const delay = "delayMs" in job ? job.delayMs : Math.max(0, job.atMs - clock.now);
      jobs.set(job.id, { job, dueAt: clock.now + delay });
    },
    capture: async () => ({ ...main, storePath: "fixture", sessionId: "session", lifecycleRevision: null }),
    session: async () => ({ sessionId: "session", updatedAt: clock.now }),
    post: async () => ({ status: "posted", delivered: false }),
    model,
  };
  const base: Config = {
    enabled: true, ownerId: owner, deviceId: device, sessionKey, proactive: false,
    policy: { social: false, quietStart: 0, quietEnd: 0, idleMs: 0, cooldownMs: 0 },
    layer10: { observation: true, learning: false, opening: false, store: { root, provision: true } },
  };
  const service = new Service(base, port, {
    layer10: { root, create: false, observationFormat: "v2" }, recomputeIntervalMinutes: 1,
  });
  t.after(() => { service.close(); rmSync(directory, { recursive: true, force: true }); });

  // Startup (#startLayer10 -> #maintain) ran before any capability is ready.
  assert.equal(logs.includes("layer10-cleanup-unavailable"), false);
  const startup = service.cleanup();
  assert.equal(startup?.runs.some((run) => run.kind === "expiry" && run.state === "complete"), true);
  readStore(file, (db) => {
    assert.equal(Number((db.prepare("SELECT count(*) AS n FROM d_w12_audit").get() as { n: number }).n), 0,
      "nothing is deleted while the evidence is still valid at startup");
    assert.equal((db.prepare("SELECT state FROM evidence_use WHERE root_id = 'root-periodic'").get() as { state: string }).state, "current");
    assert.equal((db.prepare("SELECT status FROM reflection_experience WHERE experience_id = 'exp-periodic' ORDER BY revision DESC LIMIT 1").get() as { status: string }).status, "active");
  });

  // Advance to expiry and run the periodic "lulu-cleanup" job (the wrapper
  // also runs W09 before/after; only runExpiryCleanup itself can retire the
  // experience before its old basis is physically deleted).
  clock.now = at + 60_000;
  const cleanupJob = jobs.get("lulu-cleanup");
  assert.ok(cleanupJob, "periodic cleanup job was scheduled");
  assert.equal(cleanupJob.dueAt <= clock.now, true);
  await cleanupJob.job.run();
  assert.equal(logs.includes("layer10-cleanup-unavailable"), false);
  const periodic = service.cleanup();
  const expiryRuns = periodic?.runs.filter((run) => run.kind === "expiry") ?? [];
  assert.equal(expiryRuns.length, 2, "startup + periodic expiry runs");
  assert.equal(expiryRuns.every((run) => run.state === "complete"), true);
  readStore(file, (db) => {
    const audit = db.prepare("SELECT event, reflection_status, target FROM d_w12_audit ORDER BY seq").all() as {
      event: string; reflection_status: string | null; target: string | null;
    }[];
    assert.deepEqual(
      audit.map((row) => `${row.event}:${row.reflection_status}:${row.target}`),
      ["evidence_deleted:retired:root-periodic"],
      "W09 retired the experience before the periodic expiry cleanup deleted its old basis");
    assert.equal(db.prepare("SELECT 1 AS ok FROM evidence_use WHERE root_id = 'root-periodic'").get(), undefined);
    assert.equal(db.prepare("SELECT 1 AS ok FROM derived_object WHERE id = 'exp-periodic' AND state = 'current'").get(), undefined);
    assert.equal((db.prepare("SELECT status FROM reflection_experience WHERE experience_id = 'exp-periodic' ORDER BY revision DESC LIMIT 1").get() as { status: string }).status, "retired");
    assert.equal((db.prepare("SELECT state FROM evidence_use WHERE root_id = 'root-periodic-keep'").get() as { state: string }).state, "current");
    assert.equal((db.prepare("SELECT state FROM derived_object WHERE id = 'derived-periodic-keep'").get() as { state: string }).state, "current");
    const detail = (db.prepare("SELECT detail FROM w12_cleanup_step WHERE step = 'expiry' ORDER BY updated_at DESC, run_id DESC LIMIT 1").get() as { detail: string }).detail;
    assert.match(detail, /phase_order=block_invalid>w09_reconcile>w12_cleanup/);
  });

  // Repeating the periodic maintenance at the same tick is idempotent.
  await cleanupJob.job.run();
  const repeated = service.cleanup();
  const repeatedRuns = repeated?.runs.filter((run) => run.kind === "expiry") ?? [];
  assert.equal(repeatedRuns.length, 3);
  assert.equal(repeatedRuns.every((run) => run.state === "complete"), true);
  readStore(file, (db) => {
    assert.equal(Number((db.prepare("SELECT count(*) AS n FROM d_w12_audit").get() as { n: number }).n), 1, "no second physical deletion event");
    assert.equal((db.prepare("SELECT state FROM evidence_use WHERE root_id = 'root-periodic-keep'").get() as { state: string }).state, "current");
    assert.equal((db.prepare("SELECT state FROM derived_object WHERE id = 'derived-periodic-keep'").get() as { state: string }).state, "current");
  });
});
