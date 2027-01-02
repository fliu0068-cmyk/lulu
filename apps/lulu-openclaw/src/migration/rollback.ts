import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { StorageError } from "../../core/store/errors.ts";
import { LayerStore } from "../../core/store/store.ts";
import { LAYER_SCHEMA_VERSION } from "../../core/store/schema.ts";
import { readPlan, readPointer, writePlan, writePointer } from "./pointer.ts";
import { planFileOf, pointerFileOf, verifySourceUnchanged } from "./plan.ts";
import { MIGRATION_SCHEMA } from "./schema.ts";
import type { ActiveWriterPointer, MigrationOptions, MigrationPlan } from "./types.ts";
import { inspectSemantics } from "./terms.ts";

export interface IncrementSet {
  readonly inputs?: readonly string[];
  readonly revocations?: readonly number[];
  readonly attempts?: readonly string[];
}

export interface NewFacts {
  readonly inputs: readonly string[];
  readonly revocations: readonly number[];
  readonly attempts: readonly string[];
  readonly ledgerRevision: number;
  readonly budgetRevision: number;
  readonly budgetChanged: boolean;
  readonly changed: boolean;
}

export interface RollbackOptions extends MigrationOptions {
  readonly increments?: IncrementSet;
  readonly forwardFix?: boolean;
}

export type RollbackAction = "rollback" | "forward_fix" | null;

export interface RollbackResult {
  readonly outcome: "applied" | "denied" | "duplicate" | "stale";
  readonly reason: string | null;
  readonly action: RollbackAction;
  readonly plan: MigrationPlan;
}

type Row = Record<string, unknown>;

/** Facts written to the target after cutover. Rollback is allowed without
 * increments only when there are none. */
export function newFactsSince(plan: MigrationPlan): NewFacts {
  const db = new DatabaseSync(plan.targetFile, { readOnly: true, timeout: 100 });
  try {
    const state = db.prepare("SELECT input_seq, ledger_revision FROM scope_state WHERE id = 1").get() as Row | undefined;
    const inputSeq = Number(state?.input_seq ?? 0);
    const ledgerRevision = Number(state?.ledger_revision ?? 0);
    const inputs = (db.prepare("SELECT id FROM inbound_event WHERE input_seq > ? ORDER BY input_seq").all(plan.lastInboundSeq) as Row[])
      .map((row) => String(row.id));
    const revocations = (db.prepare("SELECT seq FROM revocation WHERE seq > ? ORDER BY seq").all(plan.lastRevocationSeq) as Row[])
      .map((row) => Number(row.seq));
    const knownAttempts = new Set(plan.attemptKeys);
    const attempts = (db.prepare("SELECT attempt_id FROM opening_attempt").all() as Row[])
      .map((row) => String(row.attempt_id)).filter((id) => !knownAttempts.has(id));
    const budgetMeta = db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = 'budget_meta'").get()
      ? db.prepare("SELECT revision FROM budget_meta WHERE id = 1").get() as Row | undefined
      : undefined;
    const budgetRevision = Number(budgetMeta?.revision ?? 0);
    const budgetChanged = budgetRevision > Number(plan.cutoverBudgetRevision ?? 0);
    return {
      inputs, revocations, attempts, ledgerRevision, budgetRevision, budgetChanged,
      changed: inputs.length > 0 || revocations.length > 0 || attempts.length > 0
        || inputSeq > plan.lastInboundSeq || ledgerRevision > plan.cutoverRevision || budgetChanged,
    };
  } finally {
    db.close();
  }
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function copyRows(target: DatabaseSync, source: DatabaseSync, table: string, where: string, params: readonly (string | number | null)[]): number {
  const exists = (db: DatabaseSync) => !!db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type='table' AND name=?").get(table);
  if (!exists(target) || !exists(source)) return 0;
  const columns = (target.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Row[]).map((row) => String(row.name));
  const sourceColumns = new Set((source.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Row[]).map((row) => String(row.name)));
  const usable = columns.filter((column) => sourceColumns.has(column));
  const rows = source.prepare(`SELECT * FROM ${table} WHERE ${where}`).all(...params) as Row[];
  let copied = 0;
  for (const row of rows) {
    try {
      target.prepare(`INSERT OR REPLACE INTO ${table} (${usable.join(", ")}) VALUES (${usable.map(() => "?").join(", ")})`)
        .run(...usable.map((column) => (row[column] ?? null) as string | number | bigint | null | Uint8Array));
      copied++;
    } catch { /* a dependent row that cannot be represented stays behind */ }
  }
  return copied;
}

/** Apply the supplied newer increments to the old source before switching the
 * pointer back. Preview sources can only carry opening attempts; layer
 * sources can also carry revocations and input deltas. */
function applyIncrements(options: RollbackOptions, plan: MigrationPlan, increments: IncrementSet): void {
  const inputs = increments.inputs ?? [];
  const revocations = increments.revocations ?? [];
  const attempts = increments.attempts ?? [];
  const target = new DatabaseSync(plan.targetFile, { readOnly: true, timeout: 100 });
  try {
    if (plan.source.kind === "preview") {
      if (inputs.length > 0 || revocations.length > 0) {
        throw new StorageError("invalid", "not_representable_in_source");
      }
      const db = new DatabaseSync(plan.sourceFile, { timeout: 500 });
      try {
        db.exec("BEGIN IMMEDIATE");
        for (const attemptId of attempts) {
          const row = target.prepare("SELECT attempt_id, claimed_at, day_id, state FROM opening_attempt WHERE attempt_id = ?")
            .get(attemptId) as Row | undefined;
          if (!row) continue;
          db.prepare(`INSERT OR IGNORE INTO attempts(id, kind, at, localDay, receipt) VALUES (?, 'update', ?, ?, ?)`)
            .run(String(row.attempt_id), Number(row.claimed_at), String(row.day_id), String(row.state));
        }
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      } finally {
        db.close();
      }
      return;
    }
    const store = LayerStore.open({
      file: plan.sourceFile, scopeRef: plan.scopeRef, bindingEpoch: plan.bindingEpoch, now: options.now ?? Date.now,
    });
    try {
      store.transaction((tx) => {
        const db = tx.db;
        db.exec(MIGRATION_SCHEMA);
        if (revocations.length > 0) {
          const seqs = revocations.map((seq) => Number(seq));
          copyRows(db, target, "revocation", `seq IN (${seqs.map(() => "?").join(",")})`, seqs);
          copyRows(db, target, "replay_mark", "1", []);
          copyRows(db, target, "pending_task", "kind = 'cleanup' AND target_id IN (SELECT target_id FROM revocation)", []);
          copyRows(db, target, "evidence_use", "state != 'current'", []);
          copyRows(db, target, "derived_object", "state != 'current'", []);
          copyRows(db, target, "draft", "state = 'invalidated'", []);
          const max = Math.max(...seqs);
          db.prepare("UPDATE scope_state SET revocation_seq = max(revocation_seq, ?) WHERE id = 1").run(max);
        }
        if (inputs.length > 0) {
          const ids = [...inputs];
          const placeholders = ids.map(() => "?").join(",");
          copyRows(db, target, "inbound_event", `id IN (${placeholders})`, ids);
          const observationPredicate = ids.map(() => `inbound_ids LIKE '%' || ? || '%'`).join(" OR ");
          copyRows(db, target, "observation", observationPredicate, ids);
          const state = target.prepare("SELECT input_seq, processed_seq FROM scope_state WHERE id = 1").get() as Row | undefined;
          if (state) {
            db.prepare("UPDATE scope_state SET input_seq = max(input_seq, ?) WHERE id = 1").run(Number(state.input_seq));
            db.prepare("UPDATE scope_state SET processed_seq = min(max(processed_seq, ?), input_seq) WHERE id = 1")
              .run(Number(state.processed_seq));
          }
        }
        if (attempts.length > 0) {
          for (const attemptId of attempts) {
            copyRows(db, target, "opening_attempt", "attempt_id = ?", [attemptId]);
            copyRows(db, target, "publication_attempt_meta", "attempt_id = ?", [attemptId]);
            copyRows(db, target, "publication_receipt", "attempt_id = ?", [attemptId]);
            copyRows(db, target, "opening_attempt_link", "attempt_id = ?", [attemptId]);
            copyRows(db, target, "opening_invitation", "attempt_id = ?", [attemptId]);
          }
        }
        const targetState = target.prepare("SELECT ledger_revision FROM scope_state WHERE id = 1").get() as Row | undefined;
        if (targetState) {
          db.prepare("UPDATE scope_state SET ledger_revision = max(ledger_revision, ?) WHERE id = 1")
            .run(Number(targetState.ledger_revision));
        }
      });
    } finally {
      store.close();
    }
  } finally {
    target.close();
  }
}

/**
 * Roll back to the old source only when no new facts exist, or when the
 * caller supplies a complete, representable increment set. Otherwise the
 * caller must keep the target and use `forwardFix`. The pointer generation
 * always increases; files are identified by the pointer, never by mtime.
 */
export function rollbackMigration(options: RollbackOptions): RollbackResult {
  if (!options.migrationId || !options.writerId) throw new StorageError("invalid", "A rollback needs migration and writer ids");
  const plan = readPlan(planFileOf(options));
  if (!plan) throw new StorageError("missing", "No migration plan exists for rollback");
  if (plan.phase === "rolled_back") return { outcome: "duplicate", reason: null, action: null, plan };
  if (plan.phase === "forward_fix") return { outcome: "stale", reason: "forward_fix_active", action: null, plan };
  if (plan.phase !== "verified" && plan.phase !== "cutover") {
    throw new StorageError("conflict", "Migration has not cut over; the source is already active");
  }
  const pointer = readPointer(pointerFileOf(options));
  if (!pointer || pointer.profile !== "target" || pointer.file !== plan.targetFile
    || pointer.migrationId !== plan.migrationId || pointer.generation !== plan.cutoverGeneration) {
    return { outcome: "stale", reason: "active_writer_changed", action: null, plan };
  }
  if (options.forwardFix === true) {
    const next: MigrationPlan = { ...plan, phase: "forward_fix", updatedAt: (options.now ?? Date.now)() };
    writePlan(planFileOf(options), next);
    const db = new DatabaseSync(next.targetFile, { timeout: 500 });
    try {
      db.exec("BEGIN IMMEDIATE");
      if (db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type='table' AND name='w12_migration'").get()) {
        db.prepare("UPDATE w12_migration SET phase = 'verified', updated_at = ? WHERE migration_id = ?")
          .run(next.updatedAt, next.migrationId);
        db.prepare("INSERT INTO w12_recovery(migration_id, at, kind, detail_json, log_position) VALUES (?, ?, 'forward_fix', ?, ?)")
          .run(next.migrationId, next.updatedAt, JSON.stringify({ reason: "new_facts_after_cutover", writerId: next.writerId }),
            next.recoveryLogPosition);
      }
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    } finally {
      db.close();
    }
    return { outcome: "applied", reason: "new_facts_after_cutover", action: "forward_fix", plan: next };
  }
  // 2.1 rollback guard: a continuation (until_cancelled) or an unknown term
  // semantic cannot be represented by a pre-2.1 source. Finite grants can.
  try {
    const targetDb = new DatabaseSync(plan.targetFile, { readOnly: true, timeout: 100 });
    try {
      const semantics = inspectSemantics(targetDb, options.now ? options.now() : Date.now());
      if (semantics.terms.unknownSemantics.length > 0) {
        return { outcome: "denied", reason: "unknown_term_semantics", action: null, plan };
      }
      if (semantics.terms.ongoing.length > 0) {
        return { outcome: "denied", reason: "ongoing_term_unrepresentable", action: null, plan };
      }
      if (semantics.publicationRule === "c11@2.0") {
        // The pre-2.1 reader would drop provenance/segments/recovery claims;
        // keep the target and use forward-fix instead of reviving an old snapshot.
        return { outcome: "denied", reason: "publication_semantics_unrepresentable", action: null, plan };
      }
    } finally {
      targetDb.close();
    }
  } catch {
    return { outcome: "denied", reason: "target_semantics_unreadable", action: null, plan };
  }
  const facts = newFactsSince(plan);
  if (facts.changed) {
    if (!options.increments) {
      return { outcome: "denied", reason: "new_facts_after_cutover", action: null, plan };
    }
    if (facts.budgetChanged) {
      return { outcome: "denied", reason: "budget_changed_after_cutover", action: null, plan };
    }
    if (!sameSet(facts.inputs, options.increments.inputs ?? []) || !sameSet(facts.attempts, options.increments.attempts ?? [])
      || !sameSet(facts.revocations.map(String), (options.increments.revocations ?? []).map(String))) {
      return { outcome: "denied", reason: "incomplete_increments", action: null, plan };
    }
    if (plan.source.kind === "layer" && plan.source.version !== LAYER_SCHEMA_VERSION) {
      return { outcome: "denied", reason: "legacy_source_increments_require_forward_fix", action: "forward_fix", plan };
    }
    try {
      applyIncrements(options, plan, options.increments);
    } catch (error) {
      if (error instanceof StorageError && error.message === "not_representable_in_source") {
        return { outcome: "denied", reason: "not_representable_in_source", action: null, plan };
      }
      throw error;
    }
  }
  // The source itself must still match the snapshot before it becomes active
  // again (unless increments were just applied by this call).
  if (!facts.changed) verifySourceUnchanged(options, plan);
  const next: MigrationPlan = { ...plan, phase: "rolled_back", updatedAt: (options.now ?? Date.now)() };
  const pointerNext: ActiveWriterPointer = {
    format: "lulu.w12.writer.v1", generation: pointer.generation + 1, writerId: plan.writerId, profile: "source",
    file: plan.sourceFile, migrationId: null, scopeRef: plan.scopeRef, bindingEpoch: plan.bindingEpoch,
    cutoverRevision: plan.restoreCheckpoint.ledgerRevision, recoveryLogPosition: plan.inputHighWater,
    legacyOptionalClosed: true, updatedAt: next.updatedAt,
  };
  writePointer(pointerFileOf(options), pointerNext);
  const store = LayerStore.open({
    file: plan.targetFile, scopeRef: plan.scopeRef, bindingEpoch: plan.bindingEpoch, now: () => next.updatedAt,
  });
  try {
    store.transaction((tx) => {
      tx.db.exec(MIGRATION_SCHEMA);
      tx.db.prepare("UPDATE w12_migration SET phase = 'rolled_back', plan_json = ?, updated_at = ? WHERE migration_id = ?")
        .run(JSON.stringify(next), next.updatedAt, plan.migrationId);
      tx.db.prepare("INSERT INTO w12_recovery(migration_id, at, kind, detail_json, log_position) VALUES (?, ?, 'rollback', ?, ?)")
        .run(plan.migrationId, next.updatedAt, JSON.stringify({ generation: pointerNext.generation }), next.recoveryLogPosition);
    });
  } finally {
    store.close();
  }
  writePlan(planFileOf(options), next);
  return { outcome: "applied", reason: null, action: "rollback", plan: next };
}
