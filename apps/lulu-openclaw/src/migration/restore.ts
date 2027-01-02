import { chmodSync, copyFileSync, existsSync, lstatSync, openSync, closeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { StorageError } from "../../core/store/errors.ts";
import { openLayerDatabase } from "../../core/store/open.ts";
import { LayerStore } from "../../core/store/store.ts";
import { BUDGET_SCHEMA } from "../../core/budget/schema.ts";
import { controlsSchema } from "../../core/controls/schema.ts";
import { OPENINGS_SCHEMA } from "../../core/openings/schema.ts";
import { ensurePublicationSchema } from "../publication/schema.ts";
import type { LayerTx } from "../../core/store/tx.ts";
import { applyForgetTx, applyWholeTargetControlForgetTx, runExpiryCleanup, type ForgetSelectors } from "./cleanup.ts";
import { applyTargetForgetTx } from "../../core/controls/forget-scope.ts";
import { appendIncrement, latestIncrementSeq, readIncrements, type Increment } from "./journal.ts";
import { MIGRATION_SCHEMA } from "./schema.ts";

type Row = Record<string, unknown>;

export interface BackupRestoreOptions {
  readonly backupFile: string;
  readonly targetFile: string;
  readonly scopeRef: string;
  readonly bindingEpoch: string;
  readonly journalFile: string;
  /** If known, the newest increment that must be present for a complete restore. */
  readonly requiredSeq?: number;
  readonly now?: () => number;
}

export type RestoreState = "complete" | "partial" | "quarantined";

export interface RestoreResult {
  readonly state: RestoreState;
  readonly reason: string | null;
  readonly usable: boolean;
  readonly isolated: boolean;
  readonly targetFile: string;
  readonly baselineSeq: number;
  readonly appliedSeq: number;
  readonly increments: number;
  readonly conversation: "available";
  readonly reminders: "available";
  readonly isolatedCapabilities: readonly string[];
}

function has(db: DatabaseSync, table: string): boolean {
  return !!db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
}

function upsertRow(db: DatabaseSync, table: string, row: Row): void {
  const columns = (db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Row[]).map((item) => String(item.name));
  const usable = columns.filter((column) => Object.hasOwn(row, column));
  if (usable.length === 0) return;
  db.prepare(`INSERT OR REPLACE INTO ${table} (${usable.join(", ")}) VALUES (${usable.map(() => "?").join(", ")})`)
    .run(...usable.map((column) => (row[column] ?? null) as string | number | bigint | null | Uint8Array));
}

function applyJournalIncrement(tx: LayerTx, increment: Increment, now: number): void {
  const db = tx.db;
  const payload = (increment.payload ?? {}) as Row;
  if (increment.kind === "deletion") {
    const selectors: ForgetSelectors = {
      ...(typeof payload.purpose === "string" ? { purpose: payload.purpose } : {}),
      ...(Array.isArray(payload.evidenceRoots) ? { evidenceRoots: payload.evidenceRoots.map(String) } : {}),
      ...(Array.isArray(payload.experienceIds) ? { experienceIds: payload.experienceIds.map(String) } : {}),
      ...(Array.isArray(payload.attemptIds) ? { attemptIds: payload.attemptIds.map(String) } : {}),
      ...(Array.isArray(payload.contentKeys) ? { contentKeys: payload.contentKeys.map(String) } : {}),
    };
    const targets = [...new Set([
      ...(Array.isArray(payload.targets) ? payload.targets.map(String) : []),
      ...(typeof payload.targetId === "string" ? [payload.targetId] : []),
    ].filter((value) => value.length > 0))];
    if (targets.length > 0) {
      // Resolve the complete expanded target set in ONE attribution pass.
      // Replaying alias targets separately would clear the first target's
      // control log before the second target can attribute a shared root.
      applyTargetForgetTx(tx, {
        targets, purpose: selectors.purpose ?? "all", now,
        ...(selectors.evidenceRoots ? { extraRoots: selectors.evidenceRoots } : {}),
      });
      for (const targetId of targets) applyForgetTx(tx, { ...selectors, targetId }, now);
      if (payload.wholeTargetControl === true) {
        applyWholeTargetControlForgetTx(tx, targets, now, selectors.purpose ?? "all");
      }
    } else {
      applyForgetTx(tx, selectors, now);
    }
    return;
  }
  if (increment.kind === "restriction") {
    db.exec(controlsSchema);
    const row = payload.row as Row | undefined;
    if (row) upsertRow(db, "control_restriction", row);
    return;
  }
  if (increment.kind === "attempt") {
    const attempt = payload.attempt as Row | undefined;
    if (attempt) upsertRow(db, "opening_attempt", attempt);
    if (payload.meta || Array.isArray(payload.receipts)) ensurePublicationSchema(db);
    if (payload.meta) upsertRow(db, "publication_attempt_meta", payload.meta as Row);
    if (payload.context) upsertRow(db, "publication_attempt_context", payload.context as Row);
    if (Array.isArray(payload.receipts)) {
      for (const receipt of payload.receipts as Row[]) upsertRow(db, "publication_receipt", receipt);
    }
    if (Array.isArray(payload.provenance)) {
      for (const row of payload.provenance as Row[]) upsertRow(db, "publication_provenance", row);
    }
    if (Array.isArray(payload.segments)) {
      for (const row of payload.segments as Row[]) upsertRow(db, "publication_segment", row);
    }
    if (payload.invitation) {
      db.exec(OPENINGS_SCHEMA);
      upsertRow(db, "opening_invitation", payload.invitation as Row);
    }
    if (Array.isArray(payload.invitationEvidence)) {
      db.exec(OPENINGS_SCHEMA);
      for (const row of payload.invitationEvidence as Row[]) upsertRow(db, "opening_invitation_evidence", row);
    }
    return;
  }
  if (increment.kind === "invitation") {
    db.exec(OPENINGS_SCHEMA);
    if (payload.invitation) upsertRow(db, "opening_invitation", payload.invitation as Row);
    if (Array.isArray(payload.evidence)) {
      for (const row of payload.evidence as Row[]) upsertRow(db, "opening_invitation_evidence", row);
    }
    return;
  }
  if (increment.kind === "term") {
    if (payload.term) {
      db.exec("CREATE TABLE IF NOT EXISTS grant_term_v2 (grant_id TEXT PRIMARY KEY, term_kind TEXT NOT NULL, term_source TEXT NOT NULL, expires_at INTEGER, next_review_at INTEGER, received_at INTEGER, version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)");
      upsertRow(db, "grant_term_v2", payload.term as Row);
    }
    if (payload.controlTerm || payload.grant) {
      db.exec(controlsSchema);
      if (payload.grant) upsertRow(db, "control_grant", payload.grant as Row);
      if (payload.controlTerm) upsertRow(db, "control_grant_term", payload.controlTerm as Row);
    }
    return;
  }
  if (increment.kind === "usage") {
    db.exec(BUDGET_SCHEMA);
    if (Array.isArray(payload.days)) for (const day of payload.days as Row[]) upsertRow(db, "budget_day", day);
    if (Array.isArray(payload.entries)) for (const entry of payload.entries as Row[]) upsertRow(db, "budget_entry", entry);
    return;
  }
  if (increment.kind === "input") {
    const row = payload.row as Row | undefined;
    if (row) {
      upsertRow(db, "inbound_event", row);
      const seq = Number(row.input_seq);
      if (Number.isSafeInteger(seq) && seq > 0) {
        db.prepare("UPDATE scope_state SET input_seq = max(input_seq, ?) WHERE id = 1").run(seq);
      }
      // Keep processed_seq inside the restored input range. The new input
      // itself is admitted but not yet observed/processed.
      db.prepare("UPDATE scope_state SET processed_seq = min(processed_seq, input_seq) WHERE id = 1").run();
      // A post-backup input invalidates drafts that were open in the restored
      // snapshot, exactly like a normal W01 admission barrier, and advances
      // the ledger revision so readers cannot treat the old view as current.
      db.prepare(`UPDATE draft SET state = 'invalidated', reason = 'new_input',
        revision = revision + 1, updated_at = ? WHERE state = 'open'`).run(now);
      db.prepare("UPDATE scope_state SET ledger_revision = ledger_revision + 1 WHERE id = 1").run();
    }
    return;
  }
  if (increment.kind === "hold") {
    const row = payload.row as Row | undefined;
    if (row) upsertRow(db, "hold", row);
    return;
  }
  throw new StorageError("invalid", `Unknown recovery increment kind: ${increment.kind}`);
}

/** Record the journal high-water in the store before its backup copy is
 * taken. Restoring that copy applies only increments newer than this. */
export function markBackupCheckpoint(store: LayerStore, journalFile: string, now = Date.now()): number {
  const baseline = latestIncrementSeq(journalFile);
  store.transaction((tx) => {
    tx.db.exec(MIGRATION_SCHEMA);
    tx.db.prepare(`INSERT INTO w12_backup(id, journal_baseline, at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET journal_baseline = excluded.journal_baseline, at = excluded.at`).run(baseline, now);
  });
  return baseline;
}

function missingCapabilities(state: RestoreState): string[] {
  return state === "complete" ? [] : ["observation", "learning", "research", "reflection", "opening"];
}

/**
 * Restore a backup into a fresh, isolated file. It is never copied over a
 * live store. Safety increments newer than the backup checkpoint are applied
 * before the result may be enabled; when increments are missing the restored
 * file stays quarantined and every content capability is isolated while chat
 * and explicit reminders remain independently available.
 */
export function restoreBackup(options: BackupRestoreOptions): RestoreResult {
  const now = options.now ?? Date.now;
  if (!options.backupFile || options.backupFile.startsWith("file:")) {
    throw new StorageError("invalid", "Expected a local backup file");
  }
  if (options.backupFile === options.targetFile) {
    throw new StorageError("invalid", "A restore must write a separate isolated target");
  }
  let backupInfo;
  try {
    backupInfo = lstatSync(options.backupFile);
  } catch {
    throw new StorageError("missing", "Backup file is missing");
  }
  if (backupInfo.isSymbolicLink() || !backupInfo.isFile() || backupInfo.nlink !== 1 || (backupInfo.mode & 0o077) !== 0) {
    throw new StorageError("invalid", "Use a private, unshared backup file");
  }
  if (existsSync(options.backupFile + "-wal") || existsSync(options.backupFile + "-journal")) {
    throw new StorageError("unavailable", "Backup has a pending journal; use a quiet snapshot");
  }
  const source = openLayerDatabase({
    file: options.backupFile, scopeRef: options.scopeRef, bindingEpoch: options.bindingEpoch, readOnly: true,
  });
  try {
    const row = source.db.prepare("SELECT format FROM store_meta WHERE id = 1").get() as Row | undefined;
    if (!row) throw new StorageError("invalid", "Backup metadata is missing");
  } finally {
    source.db.close();
  }
  if (existsSync(options.targetFile)) {
    throw new StorageError("conflict", "A restore target must be fresh; an existing file is never overwritten");
  }
  const fd = openSync(options.targetFile, "wx", 0o600);
  closeSync(fd);
  copyFileSync(options.backupFile, options.targetFile);
  chmodSync(options.targetFile, 0o600);
  const store = LayerStore.open({
    file: options.targetFile, scopeRef: options.scopeRef, bindingEpoch: options.bindingEpoch, now,
  });
  let baselineSeq = 0;
  try {
    store.transaction((tx) => {
      tx.db.exec(MIGRATION_SCHEMA);
      const checkpoint = tx.db.prepare("SELECT journal_baseline FROM w12_backup WHERE id = 1").get() as Row | undefined;
      baselineSeq = checkpoint ? Number(checkpoint.journal_baseline) : 0;
    });
    let increments: Increment[] = [];
    let latest = baselineSeq;
    let incrementsUnavailable = false;
    try {
      increments = readIncrements(options.journalFile, baselineSeq);
      latest = increments.length > 0 ? increments[increments.length - 1]!.seq : baselineSeq;
    } catch {
      incrementsUnavailable = true;
    }
    if (!incrementsUnavailable) {
      store.transaction((tx) => {
        for (const increment of increments) applyJournalIncrement(tx, increment, increment.at);
        tx.db.prepare("INSERT INTO w12_recovery(migration_id, at, kind, detail_json, log_position) VALUES (?, ?, 'restore', ?, ?)")
          .run(`restore:${baselineSeq}`, now(), JSON.stringify({
            baselineSeq, appliedSeq: latest, increments: increments.length, reason: "backup_restore",
          }), latest);
      });
    }
    const check = store.db.prepare("PRAGMA quick_check").get() as Row | undefined;
    if (String(check?.quick_check) !== "ok") {
      return {
        state: "quarantined", reason: "restored_store_corrupt", usable: false, isolated: true,
        targetFile: options.targetFile, baselineSeq, appliedSeq: latest, increments: increments.length,
        conversation: "available", reminders: "available", isolatedCapabilities: missingCapabilities("quarantined"),
      };
    }
    // A backup may itself contain late data (for example a racing writer's
    // evidence re-introduced under an existing replay mark). Run the same
    // self-ordered cleanup as startup before this isolated copy can be
    // enabled: block revoked/withdrawn content, let W09 reconcile, only then
    // physically remove invalid basis. This never repairs a missing journal;
    // the state below stays quarantined/partial in that case.
    try {
      runExpiryCleanup(store, { now });
    } catch {
      return {
        state: "quarantined", reason: "cleanup_unavailable", usable: false, isolated: true,
        targetFile: options.targetFile, baselineSeq,
        appliedSeq: incrementsUnavailable ? baselineSeq : latest,
        increments: incrementsUnavailable ? 0 : increments.length,
        conversation: "available", reminders: "available", isolatedCapabilities: missingCapabilities("quarantined"),
      };
    }
    if (incrementsUnavailable) {
      return {
        state: "quarantined", reason: "increments_unavailable", usable: false, isolated: true,
        targetFile: options.targetFile, baselineSeq, appliedSeq: baselineSeq, increments: 0,
        conversation: "available", reminders: "available", isolatedCapabilities: missingCapabilities("quarantined"),
      };
    }
    const incomplete = options.requiredSeq !== undefined && latest < options.requiredSeq;
    if (incomplete) {
      return {
        state: "partial", reason: "increments_missing", usable: false, isolated: true,
        targetFile: options.targetFile, baselineSeq, appliedSeq: latest, increments: increments.length,
        conversation: "available", reminders: "available", isolatedCapabilities: missingCapabilities("partial"),
      };
    }
    return {
      state: "complete", reason: null, usable: true, isolated: true, targetFile: options.targetFile,
      baselineSeq, appliedSeq: latest, increments: increments.length,
      conversation: "available", reminders: "available", isolatedCapabilities: [],
    };
  } finally {
    store.close();
  }
}

function rowOrUndefined(db: DatabaseSync, sql: string, id: string): Row | undefined {
  return db.prepare(sql).get(id) as Row | undefined;
}

/** Append safety increments for facts that happened after a backup. These
 * helpers are explicit integration hooks for W03/W04/W11; the safety journal
 * is a separate file so an ordinary backup cannot roll it back. */
export function journalRestriction(store: LayerStore, restrictionId: string, journalFile: string, now = Date.now()): number | null {
  const row = rowOrUndefined(store.db, "SELECT * FROM control_restriction WHERE id = ?", restrictionId);
  return row ? appendIncrement(journalFile, "restriction", { row }, now) : null;
}

export function journalAttempt(store: LayerStore, attemptId: string, journalFile: string, now = Date.now()): number | null {
  const attempt = rowOrUndefined(store.db, "SELECT * FROM opening_attempt WHERE attempt_id = ?", attemptId);
  if (!attempt) return null;
  const meta = has(store.db, "publication_attempt_meta")
    ? rowOrUndefined(store.db, "SELECT * FROM publication_attempt_meta WHERE attempt_id = ?", attemptId) : undefined;
  const receipts = has(store.db, "publication_receipt")
    ? store.db.prepare("SELECT * FROM publication_receipt WHERE attempt_id = ? ORDER BY id").all(attemptId) as Row[] : [];
  const context = has(store.db, "publication_attempt_context")
    ? rowOrUndefined(store.db, "SELECT * FROM publication_attempt_context WHERE attempt_id = ?", attemptId) : undefined;
  const provenance = has(store.db, "publication_provenance")
    ? store.db.prepare("SELECT * FROM publication_provenance WHERE attempt_id = ? ORDER BY id").all(attemptId) as Row[] : [];
  const segments = has(store.db, "publication_segment")
    ? store.db.prepare("SELECT * FROM publication_segment WHERE attempt_id = ? ORDER BY segment_seq").all(attemptId) as Row[] : [];
  const invitation = has(store.db, "opening_invitation")
    ? rowOrUndefined(store.db, "SELECT * FROM opening_invitation WHERE attempt_id = ?", attemptId) : undefined;
  const invitationEvidence = has(store.db, "opening_invitation_evidence")
    ? store.db.prepare("SELECT * FROM opening_invitation_evidence WHERE attempt_id = ? ORDER BY recorded_at").all(attemptId) as Row[] : [];
  return appendIncrement(journalFile, "attempt", {
    attempt, ...(meta ? { meta } : {}), ...(context ? { context } : {}), receipts,
    provenance, segments, ...(invitation ? { invitation } : {}), invitationEvidence,
  }, now);
}

/** Append an invitation (with evidence) increment for restore. */
export function journalInvitation(store: LayerStore, attemptId: string, journalFile: string, now = Date.now()): number | null {
  if (!has(store.db, "opening_invitation")) return null;
  const invitation = rowOrUndefined(store.db, "SELECT * FROM opening_invitation WHERE attempt_id = ?", attemptId);
  if (!invitation) return null;
  const evidence = has(store.db, "opening_invitation_evidence")
    ? store.db.prepare("SELECT * FROM opening_invitation_evidence WHERE attempt_id = ? ORDER BY recorded_at").all(attemptId) as Row[] : [];
  return appendIncrement(journalFile, "invitation", { invitation, evidence }, now);
}

/** Append a grant-term increment (fixed or until_cancelled) for restore. */
export function journalGrantTerm(store: LayerStore, grantId: string, journalFile: string, now = Date.now()): number | null {
  const term = has(store.db, "grant_term_v2")
    ? rowOrUndefined(store.db, "SELECT * FROM grant_term_v2 WHERE grant_id = ?", grantId) : undefined;
  const controlTerm = has(store.db, "control_grant_term")
    ? rowOrUndefined(store.db, "SELECT * FROM control_grant_term WHERE grant_id = ?", grantId) : undefined;
  const grant = has(store.db, "control_grant")
    ? rowOrUndefined(store.db, "SELECT * FROM control_grant WHERE id = ?", grantId) : undefined;
  if (!term && !controlTerm && !grant) return null;
  return appendIncrement(journalFile, "term", {
    ...(term ? { term } : {}), ...(controlTerm ? { controlTerm } : {}), ...(grant ? { grant } : {}),
  }, now);
}

export function journalBudgetUsage(store: LayerStore, dayId: string, journalFile: string, now = Date.now()): number | null {
  if (!has(store.db, "budget_entry") || !has(store.db, "budget_day")) return null;
  const day = store.db.prepare("SELECT * FROM budget_day WHERE day_id = ?").get(dayId) as Row | undefined;
  const entries = store.db.prepare("SELECT * FROM budget_entry WHERE day_id = ? ORDER BY job_id, step_id, meter").all(dayId) as Row[];
  if (!day && entries.length === 0) return null;
  return appendIncrement(journalFile, "usage", { days: day ? [day] : [], entries }, now);
}
