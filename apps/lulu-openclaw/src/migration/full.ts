import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { controlsSchema } from "../../core/controls/schema.ts";
import { BUDGET_SCHEMA } from "../../core/budget/schema.ts";
import { interestsSchema } from "../../core/interests/schema.ts";
import { RESEARCH_SCHEMA } from "../../core/research/schema.ts";
import { REFLECTION_SCHEMA } from "../../core/reflection/schema.ts";
import { OPENINGS_SCHEMA } from "../../core/openings/schema.ts";
import { ensurePublicationSchema } from "../publication/schema.ts";
import { StorageError } from "../../core/store/errors.ts";
import { LayerStore } from "../../core/store/store.ts";
import { convertPreview } from "../../core/store/convert.ts";
import {
  acquireWriterLock, defaultLockFile, readPlan, readPointer, writePlan, writePointer,
} from "./pointer.ts";
import {
  planFileOf, planMigration, pointerFileOf, sha256File, tableColumns, tableNames,
  verifySourceUnchanged, verifyTargetCounts, rowKey,
} from "./plan.ts";
import { MIGRATION_SCHEMA } from "./schema.ts";
import { OWNER_ORDER, OWNER_TABLES } from "./tables.ts";
import { ensureGrantTermSchema } from "./terms.ts";
import { ensureW03C03C04Schema } from "./w03-schema.ts";
import type {
  ActiveWriterPointer, MigrationOptions, MigrationPlan, MigrationReport, MigrationRunResult, QuarantinedItem,
  RecordCounts,
} from "./types.ts";

type Row = Record<string, unknown>;

export interface MigrationRunOptions extends MigrationOptions {
  /** Stop at a declared boundary without opening the target for new work. */
  readonly haltAt?: "copy" | "frozen" | "cutover";
}

function nowOf(options: MigrationOptions): () => number {
  return options.now ?? Date.now;
}

function lockFileOf(options: MigrationOptions): string {
  return options.lockFile ?? defaultLockFile(options.targetFile);
}

function ensureGroupSchema(owner: string, target: DatabaseSync): void {
  if (owner === "w03") {
    target.exec(controlsSchema);
    ensureGrantTermSchema(target);
    ensureW03C03C04Schema(target);
  }
  else if (owner === "w04") target.exec(BUDGET_SCHEMA);
  else if (owner === "w06") target.exec(interestsSchema);
  else if (owner === "w08") target.exec(RESEARCH_SCHEMA);
  else if (owner === "w09") target.exec(REFLECTION_SCHEMA);
  else if (owner === "w10") target.exec(OPENINGS_SCHEMA);
  else if (owner === "w11") ensurePublicationSchema(target);
}

function groupExists(owner: string, names: Set<string>): boolean {
  return (OWNER_TABLES[owner] ?? []).some((table) => names.has(table));
}

function insertRow(target: DatabaseSync, table: string, columns: readonly string[], row: Row): void {
  const sql = `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
  target.prepare(sql).run(...columns.map((column) => {
    const value = row[column];
    return (value === undefined ? null : value) as string | number | bigint | null | Uint8Array;
  }));
}

function readManifest(targetFile: string, plan: MigrationPlan): Row | undefined {
  const db = new DatabaseSync(targetFile, { readOnly: true, timeout: 100 });
  try {
    const names = tableNames(db);
    if (!names.has("w12_migration")) return undefined;
    return db.prepare("SELECT * FROM w12_migration WHERE migration_id = ?").get(plan.migrationId) as Row | undefined;
  } finally {
    db.close();
  }
}

function hasPreviewImport(targetFile: string, plan: MigrationPlan): boolean {
  const db = new DatabaseSync(targetFile, { readOnly: true, timeout: 100 });
  try {
    const names = tableNames(db);
    if (!names.has("legacy_import")) return false;
    const row = db.prepare("SELECT source_fingerprint FROM legacy_import WHERE migration_id = ?").get(plan.migrationId) as Row | undefined;
    return !!row && String(row.source_fingerprint) === plan.source.fingerprint;
  } finally {
    db.close();
  }
}

/** A target may be resumed only when it carries this exact migration and
 * source fingerprint. Anything else is never adopted. */
function targetIsOurs(plan: MigrationPlan): boolean {
  if (!existsSync(plan.targetFile)) return false;
  const manifest = readManifest(plan.targetFile, plan);
  if (manifest) {
    return String(manifest.source_fingerprint) === plan.source.fingerprint;
  }
  return plan.source.kind === "preview" && hasPreviewImport(plan.targetFile, plan);
}

function saveManifest(plan: MigrationPlan, phase: string, now: number, report?: MigrationReport): void {
  const store = LayerStore.open({
    file: plan.targetFile, scopeRef: plan.scopeRef, bindingEpoch: plan.bindingEpoch, now: () => now,
  });
  try {
    store.transaction((tx) => {
      tx.db.exec(MIGRATION_SCHEMA);
      const existing = tx.db.prepare("SELECT migration_id FROM w12_migration WHERE migration_id = ?").get(plan.migrationId) as Row | undefined;
      if (existing) {
        tx.db.prepare(`UPDATE w12_migration SET phase = ?, plan_json = ?, report_json = COALESCE(?, report_json),
          cutover_generation = ?, cutover_revision = ?, recovery_log_position = ?, updated_at = ? WHERE migration_id = ?`)
          .run(phase, JSON.stringify(plan), report ? JSON.stringify(report) : null, plan.cutoverGeneration,
            plan.cutoverRevision, plan.recoveryLogPosition, now, plan.migrationId);
      } else {
        tx.db.prepare(`INSERT INTO w12_migration
          (migration_id, source_fingerprint, source_version, target_version, phase, plan_json, report_json,
           cutover_generation, cutover_revision, recovery_log_position, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          plan.migrationId, plan.source.fingerprint, sourceVersionOf(plan), plan.targetVersion,
          phase, JSON.stringify(plan), report ? JSON.stringify(report) : null, plan.cutoverGeneration,
          plan.cutoverRevision, plan.recoveryLogPosition, plan.createdAt, now,
        );
      }
      if (phase === "cutover" || phase === "verified" || phase === "forward_fix" || phase === "rolled_back") {
        const kind = phase === "cutover" ? "cutover" : phase;
        tx.db.prepare("INSERT INTO w12_recovery(migration_id, at, kind, detail_json, log_position) VALUES (?, ?, ?, ?, ?)")
          .run(plan.migrationId, now, kind, JSON.stringify({
            generation: plan.cutoverGeneration, revision: plan.cutoverRevision,
            writerId: plan.writerId, sourceFingerprint: plan.source.fingerprint,
          }), plan.recoveryLogPosition);
      }
    });
  } finally {
    store.close();
  }
}

function sourceVersionOf(plan: MigrationPlan): string {
  const format = plan.source.format;
  return format.endsWith(`.v${plan.source.version}`) ? format : `${format}/${plan.source.version}`;
}

export function buildReport(plan: MigrationPlan, importedAt: number): MigrationReport {
  return {
    outcome: "applied", migrationId: plan.migrationId, phase: plan.phase,
    sourceFingerprint: plan.source.fingerprint,
    sourceVersion: sourceVersionOf(plan), targetVersion: plan.targetVersion,
    scopeRef: plan.scopeRef, bindingEpoch: plan.bindingEpoch,
    inputHighWater: plan.inputHighWater, lastInboundSeq: plan.lastInboundSeq,
    lastRevocationSeq: plan.lastRevocationSeq,
    pendingKeys: plan.pendingKeys, suppressionKeys: plan.suppressionKeys, erasedRanges: plan.erasedRanges,
    attemptKeys: plan.attemptKeys, lastAttemptAt: plan.lastAttemptAt, lastAttemptKeys: plan.lastAttemptKeys,
    dayTotals: plan.dayTotals, unsettledSteps: plan.unsettledSteps, recordCounts: plan.recordCounts,
    rejectedItems: plan.rejectedItems,
    activeWriter: { writerId: plan.writerId, generation: plan.cutoverGeneration ?? plan.baseGeneration },
    cutoverRevision: plan.cutoverRevision, cutoverGeneration: plan.cutoverGeneration,
    recoveryLogPosition: plan.recoveryLogPosition, restoreCheckpoint: plan.restoreCheckpoint, importedAt,
  };
}

function readStoredReport(plan: MigrationPlan): MigrationReport | undefined {
  if (!existsSync(plan.targetFile)) return undefined;
  const manifest = readManifest(plan.targetFile, plan);
  if (!manifest?.report_json) return undefined;
  try {
    return JSON.parse(String(manifest.report_json)) as MigrationReport;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- copy ----

function sameDayTotals(actual: Readonly<Record<string, number>>, expected: Readonly<Record<string, number>>): boolean {
  const left = Object.keys(actual).sort();
  const right = Object.keys(expected).sort();
  return left.length === right.length && left.every((day, index) => day === right[index]
    && Number(actual[day]) === Number(expected[day]));
}

function verifyPreviewCopied(plan: MigrationPlan): string[] {
  const issues: string[] = [];
  const db = new DatabaseSync(plan.targetFile, { readOnly: true, timeout: 100 });
  try {
    const names = tableNames(db);
    const count = (table: string) => names.has(table)
      ? Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as Row).n) : 0;
    const state = db.prepare("SELECT input_seq, revocation_seq FROM scope_state WHERE id = 1").get() as Row | undefined;
    if (!state || Number(state.input_seq) !== plan.inputHighWater) issues.push("input_high_water");
    const expected = plan.recordCounts.w01 ?? {};
    if (count("inbound_event") !== expected.turns) issues.push("turns");
    const pending = Number((db.prepare("SELECT count(*) AS n FROM inbound_event WHERE status = 'unverified'").get() as Row).n);
    if (pending !== expected.pendingTurns) issues.push("pending_turns");
    if (count("legacy_preview_classified") !== expected.classified) issues.push("classified");
    if (count("legacy_preview_interest") !== expected.interests) issues.push("interests");
    if (count("legacy_preview_mark") !== expected.marks) issues.push("marks");
    if (count("legacy_preview_attempt") !== expected.attempts) issues.push("attempts");
    if (count("legacy_preview_last_opening") !== expected.lastOpening) issues.push("last_opening");
    const pendingTags = new Set((db.prepare("SELECT source_message_id FROM inbound_event").all() as Row[])
      .map((row) => String(row.source_message_id)));
    for (const key of plan.pendingKeys) if (!pendingTags.has(key)) issues.push("pending_key:" + key);
    const marks = new Set((db.prepare("SELECT key FROM legacy_preview_mark").all() as Row[]).map((row) => String(row.key)));
    for (const key of plan.suppressionKeys) if (!marks.has(key)) issues.push("suppression_key:" + key);
    const attempts = new Set((db.prepare("SELECT id FROM legacy_preview_attempt").all() as Row[]).map((row) => String(row.id)));
    for (const key of plan.attemptKeys) if (!attempts.has(key)) issues.push("attempt_key:" + key);
    const days: Record<string, number> = {};
    for (const row of db.prepare("SELECT localDay, count(*) AS n FROM legacy_preview_attempt GROUP BY localDay").all() as Row[]) {
      days[String(row.localDay)] = Number(row.n);
    }
    if (!sameDayTotals(days, plan.dayTotals)) issues.push("day_totals");
  } finally {
    db.close();
  }
  return issues;
}

function verifyLayerCopied(plan: MigrationPlan, quarantined: readonly QuarantinedItem[]): string[] {
  const issues: string[] = [];
  const db = new DatabaseSync(plan.targetFile, { readOnly: true, timeout: 100 });
  try {
    const names = tableNames(db);
    const counts: RecordCounts = {};
    const owners = [...OWNER_ORDER, ...Object.keys(plan.recordCounts).filter((owner) => !OWNER_ORDER.includes(owner))];
    for (const owner of owners) {
      const tables: Record<string, number> = {};
      const ownedTables = OWNER_TABLES[owner] ?? (owner === "other" ? Object.keys(plan.recordCounts.other ?? {}) : []);
      for (const table of ownedTables) {
        if (!names.has(table)) continue;
        tables[table] = Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as Row).n);
      }
      if (Object.keys(tables).length > 0) counts[owner] = tables;
    }
    try {
      verifyTargetCounts(plan, counts, quarantined);
    } catch {
      issues.push("record_counts");
    }
    if (quarantined.length === 0) {
      const state = db.prepare("SELECT input_seq, revocation_seq FROM scope_state WHERE id = 1").get() as Row | undefined;
      if (!state || Number(state.input_seq) !== plan.inputHighWater) issues.push("input_high_water");
      if (!state || Number(state.revocation_seq) !== plan.lastRevocationSeq) issues.push("revocation_high_water");
      if (names.has("inbound_event")) {
        const inbound = new Map((db.prepare("SELECT id, status FROM inbound_event").all() as Row[])
          .map((row) => [String(row.id), String(row.status)]));
        for (const key of plan.pendingKeys) {
          const status = inbound.get(key);
          if (status === undefined || !["registered", "ready", "reviewed", "unverified"].includes(status)) {
            issues.push("pending_key:" + key);
          }
        }
      }
      if (names.has("replay_mark")) {
        const replay = new Set((db.prepare("SELECT key FROM replay_mark").all() as Row[]).map((row) => String(row.key)));
        for (const key of plan.suppressionKeys) if (!replay.has(key)) issues.push("suppression_key:" + key);
      }
      if (names.has("opening_attempt")) {
        const attempts = new Set((db.prepare("SELECT attempt_id FROM opening_attempt").all() as Row[])
          .map((row) => String(row.attempt_id)));
        if (attempts.size !== plan.attemptKeys.length) issues.push("attempt_keys");
        for (const key of plan.attemptKeys) if (!attempts.has(key)) issues.push("attempt_key:" + key);
        const days: Record<string, number> = {};
        for (const row of db.prepare("SELECT day_id, count(*) AS n FROM opening_attempt GROUP BY day_id").all() as Row[]) {
          days[String(row.day_id)] = Number(row.n);
        }
        if (!sameDayTotals(days, plan.dayTotals)) issues.push("day_totals");
      }
      if (names.has("job")) {
        const jobs = new Set((db.prepare("SELECT job_id, step_id, meter FROM job").all() as Row[])
          .map((row) => `${String(row.job_id)}/${String(row.step_id)}/${String(row.meter)}`));
        for (const step of plan.unsettledSteps) {
          if (step.startsWith("attempt:")) {
            const attempt = db.prepare("SELECT state FROM opening_attempt WHERE attempt_id = ?").get(step.slice(8)) as Row | undefined;
            if (!attempt || !["claimed", "handed_off", "unknown"].includes(String(attempt.state))) {
              issues.push("unsettled:" + step);
            }
          } else if (!jobs.has(step)) issues.push("unsettled:" + step);
        }
      }
    }
  } finally {
    db.close();
  }
  return [...new Set(issues)];
}

function copyPreview(options: MigrationRunOptions, plan: MigrationPlan, now: () => number): MigrationPlan {
  const report = convertPreview({
    sourceFile: plan.sourceFile, targetFile: plan.targetFile, migrationId: plan.migrationId,
    scopeRef: plan.scopeRef, bindingEpoch: plan.bindingEpoch, sessionEpoch: plan.sessionEpoch, timeZone: plan.timeZone,
    expectedPreviewScope: options.expectedPreviewScope, now,
  });
  void report;
  const copiedPlan: MigrationPlan = { ...plan, phase: "copying", updatedAt: now() };
  saveManifest(copiedPlan, "copying", now());
  let verifiedPlan = copiedPlan;
  if (options.haltAt === "copy") {
    writePlan(planFileOf(options), copiedPlan);
    return copiedPlan;
  }
  const issues = verifyPreviewCopied(copiedPlan);
  verifiedPlan = {
    ...copiedPlan, phase: "copied", updatedAt: now(),
    reasons: issues.map((issue) => "verify:" + issue),
  };
  saveManifest(verifiedPlan, "copied", now(), buildReport({ ...verifiedPlan, phase: "copied" }, now()));
  writePlan(planFileOf(options), verifiedPlan);
  return verifiedPlan;
}

function copyLayer(options: MigrationRunOptions, plan: MigrationPlan, now: () => number): MigrationPlan {
  const existed = existsSync(plan.targetFile);
  if (!existed) {
    const store = LayerStore.open({
      file: plan.targetFile, scopeRef: plan.scopeRef, bindingEpoch: plan.bindingEpoch,
      sessionEpoch: plan.sessionEpoch, timeZone: plan.timeZone, create: true, now,
    });
    store.close();
  } else if (!targetIsOurs(plan)) {
    throw new StorageError("conflict", "A migration target must be fresh; an existing store is never adopted");
  }
  const copyingPlan: MigrationPlan = { ...plan, phase: "copying", updatedAt: now() };
  saveManifest(copyingPlan, "copying", now());
  writePlan(planFileOf(options), copyingPlan);
  if (sha256File(plan.sourceFile) !== plan.source.fingerprint) {
    throw new StorageError("conflict", "Migration source changed after the plan was prepared");
  }
  const source = new DatabaseSync(plan.sourceFile, { readOnly: true, timeout: 100 });
  const target = new DatabaseSync(plan.targetFile, { timeout: 500 });
  const quarantined: QuarantinedItem[] = [];
  try {
    target.exec("PRAGMA foreign_keys=OFF; PRAGMA secure_delete=ON;");
    const sourceNames = tableNames(source);
    target.exec("BEGIN IMMEDIATE");
    try {
      for (const owner of OWNER_ORDER) {
        if (!groupExists(owner, sourceNames)) continue;
        ensureGroupSchema(owner, target);
        const targetNames = tableNames(target);
        for (const table of OWNER_TABLES[owner] ?? []) {
          if (!sourceNames.has(table)) continue;
          if (!targetNames.has(table)) {
            throw new StorageError("invalid", `Target schema is missing ${table}`);
          }
          const sourceColumns = tableColumns(source, table);
          const targetColumns = new Set(tableColumns(target, table));
          for (const column of sourceColumns) {
            if (!targetColumns.has(column)) {
              throw new StorageError("invalid", `Source schema has an unknown column in ${table}`);
            }
          }
          if (table !== "scope_state") target.exec(`DELETE FROM ${table}`);
          if (table === "scope_state") continue;
          const rows = source.prepare(`SELECT * FROM ${table}`).all() as Row[];
          for (const row of rows) {
            try {
              insertRow(target, table, sourceColumns, row);
            } catch (error) {
              const reason = (error as { errcode?: unknown; message?: unknown })?.errcode !== undefined
                ? `sqlite_${String((error as { errcode?: unknown }).errcode)}` : "insert_rejected";
              quarantined.push({ table, key: rowKey(source, table, row), reason });
            }
          }
        }
        if (owner === "w01") {
          const state = source.prepare("SELECT * FROM scope_state WHERE id = 1").get() as Row | undefined;
          if (!state) throw new StorageError("invalid", "Layer source scope state is missing");
          target.prepare(`UPDATE scope_state SET session_epoch = ?, time_zone = ?, input_seq = ?, processed_seq = ?,
            ledger_revision = ?, control_revision = ?, policy_revision = ?, revocation_seq = ?, mode = ?,
            migration_version = ? WHERE id = 1`).run(
            String(state.session_epoch), String(state.time_zone), Number(state.input_seq), Number(state.processed_seq),
            Number(state.ledger_revision), Number(state.control_revision), Number(state.policy_revision),
            Number(state.revocation_seq), String(state.mode),
            state.migration_version === null || state.migration_version === undefined ? null : String(state.migration_version),
          );
        }
        if (options.haltAt === "copy" && owner === "w01") {
          target.exec("COMMIT");
          return { ...copyingPlan };
        }
      }
      // Generic coverage for 2.1 tables owned by packages whose schema helper
      // is not present in this build (registration, clarification, send
      // linkage, ...). The source table DDL/rows are copied intact; W12 never
      // invents semantics for them.
      const owned = new Set(OWNER_ORDER.flatMap((owner) => OWNER_TABLES[owner] ?? []));
      for (const table of sourceNames) {
        if (table.startsWith("sqlite_") || table.startsWith("w12_") || table === "store_meta" || owned.has(table)) continue;
        if (!tableNames(target).has(table)) {
          const ddl = source.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) as { sql?: string } | undefined;
          if (!ddl?.sql) throw new StorageError("invalid", `Target schema cannot represent source table ${table}`);
          target.exec(ddl.sql);
          for (const index of source.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(table) as { sql: string }[]) {
            target.exec(index.sql);
          }
        }
        const sourceColumns = tableColumns(source, table);
        const targetColumns = new Set(tableColumns(target, table));
        for (const column of sourceColumns) {
          if (!targetColumns.has(column)) {
            throw new StorageError("invalid", `Source schema has an unknown column in ${table}`);
          }
        }
        target.exec(`DELETE FROM "${table.replaceAll('"', '""')}"`);
        const rows = source.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`).all() as Row[];
        for (const row of rows) {
          try {
            insertRow(target, table, sourceColumns, row);
          } catch (error) {
            const reason = (error as { errcode?: unknown })?.errcode !== undefined
              ? `sqlite_${String((error as { errcode?: unknown }).errcode)}` : "insert_rejected";
            quarantined.push({ table, key: rowKey(source, table, row), reason });
          }
        }
      }
      target.exec("COMMIT");
    } catch (error) {
      try { if (target.isTransaction) target.exec("ROLLBACK"); } catch { /* keep original error */ }
      throw error;
    }
  } finally {
    try { target.close(); } catch { /* closed above */ }
    source.close();
  }
  if (sha256File(plan.sourceFile) !== plan.source.fingerprint) {
    throw new StorageError("conflict", "Migration source changed during the copy");
  }
  const issues = verifyLayerCopied(copyingPlan, quarantined);
  const reasons = [
    ...(quarantined.length > 0 ? ["quarantined_records"] : []),
    ...issues.map((issue) => "verify:" + issue),
  ];
  const copiedPlan: MigrationPlan = {
    ...copyingPlan, phase: "copied", rejectedItems: quarantined, reasons, updatedAt: now(),
    targetFingerprint: sha256File(plan.targetFile),
  };
  saveManifest(copiedPlan, "copied", now(), buildReport(copiedPlan, now()));
  writePlan(planFileOf(options), copiedPlan);
  return copiedPlan;
}

function copyPhase(options: MigrationRunOptions, plan: MigrationPlan, now: () => number): MigrationPlan {
  if (existsSync(plan.targetFile) && !targetIsOurs(plan)) {
    throw new StorageError("conflict", "A migration target must be fresh; an existing store is never adopted");
  }
  return plan.source.kind === "preview" ? copyPreview(options, plan, now) : copyLayer(options, plan, now);
}

// -------------------------------------------------------- freeze/cutover ----

function freezePhase(options: MigrationOptions, plan: MigrationPlan, now: () => number): MigrationPlan {
  if (options.oldWriterStopped !== true) {
    throw new StorageError("conflict", "old_writer_not_stopped");
  }
  const pointer = readPointer(pointerFileOf(options));
  if ((pointer?.generation ?? 0) !== plan.baseGeneration) {
    throw new StorageError("conflict", "active_writer_changed");
  }
  verifySourceUnchanged(options, plan);
  if (plan.rejectedItems.length > 0 || plan.reasons.length > 0) {
    throw new StorageError("conflict", "Migration plan is incomplete; cutover refused");
  }
  if (!existsSync(plan.targetFile)) throw new StorageError("conflict", "Migration target is missing");
  const manifest = readManifest(plan.targetFile, plan);
  if (!manifest || String(manifest.phase) !== "copied") {
    throw new StorageError("conflict", "Migration target is not copied");
  }
  const frozen: MigrationPlan = { ...plan, phase: "frozen", updatedAt: now() };
  saveManifest(frozen, "frozen", now());
  writePlan(planFileOf(options), frozen);
  return frozen;
}

function targetScope(targetFile: string): {
  ledgerRevision: number; inputSeq: number; revocationSeq: number; budgetRevision: number;
} {
  const db = new DatabaseSync(targetFile, { readOnly: true, timeout: 100 });
  try {
    const row = db.prepare("SELECT ledger_revision, input_seq, revocation_seq FROM scope_state WHERE id = 1").get() as Row | undefined;
    if (!row) throw new StorageError("invalid", "Target scope state is missing");
    const names = tableNames(db);
    const budget = names.has("budget_meta")
      ? db.prepare("SELECT revision FROM budget_meta WHERE id = 1").get() as Row | undefined
      : undefined;
    return {
      ledgerRevision: Number(row.ledger_revision), inputSeq: Number(row.input_seq), revocationSeq: Number(row.revocation_seq),
      budgetRevision: Number(budget?.revision ?? 0),
    };
  } finally {
    db.close();
  }
}

function cutoverPhase(options: MigrationRunOptions, plan: MigrationPlan, now: () => number): MigrationRunResult {
  if (plan.phase === "cutover") {
    // A crash between the pointer write and the verified marker: only our
    // exact generation and migration id may continue.
    const pointer = readPointer(pointerFileOf(options));
    if (!pointer || pointer.generation !== plan.cutoverGeneration || pointer.migrationId !== plan.migrationId
      || pointer.profile !== "target" || pointer.file !== plan.targetFile) {
      throw new StorageError("conflict", "Cutover state is unclear; keep optional capabilities closed");
    }
    return markVerified(options, plan, now);
  }
  if (plan.phase === "frozen") {
    if (options.oldWriterStopped !== true) {
      throw new StorageError("conflict", "old_writer_not_stopped");
    }
    const pointer = readPointer(pointerFileOf(options));
    if ((pointer?.generation ?? 0) !== plan.baseGeneration) {
      throw new StorageError("conflict", "active_writer_changed");
    }
  }
  verifySourceUnchanged(options, plan);
  const scope = targetScope(plan.targetFile);
  if (scope.inputSeq !== plan.inputHighWater || scope.revocationSeq !== plan.lastRevocationSeq
    || (plan.source.kind === "layer" && scope.ledgerRevision !== plan.restoreCheckpoint.ledgerRevision)) {
    throw new StorageError("conflict", "target_changed_before_cutover");
  }
  if (plan.rejectedItems.length > 0 || plan.reasons.length > 0) {
    throw new StorageError("conflict", "Migration plan is incomplete; cutover refused");
  }
  const generation = plan.baseGeneration + 1;
  const pointer: ActiveWriterPointer = {
    format: "lulu.w12.writer.v1", generation, writerId: plan.writerId, profile: "target", file: plan.targetFile,
    migrationId: plan.migrationId, scopeRef: plan.scopeRef, bindingEpoch: plan.bindingEpoch,
    cutoverRevision: scope.ledgerRevision, recoveryLogPosition: scope.inputSeq, legacyOptionalClosed: false,
    updatedAt: now(),
  };
  writePointer(pointerFileOf(options), pointer);
  const at = now();
  const cutover: MigrationPlan = {
    ...plan, phase: "cutover", cutoverGeneration: generation, cutoverRevision: scope.ledgerRevision,
    cutoverBudgetRevision: scope.budgetRevision,
    recoveryLogPosition: scope.inputSeq, updatedAt: at,
  };
  writePlan(planFileOf(options), cutover);
  saveManifest(cutover, "cutover", at);
  if (options.haltAt === "cutover") {
    return { outcome: "halted", reason: "cutover_written", plan: cutover };
  }
  return markVerified(options, cutover, now);
}

function markVerified(options: MigrationRunOptions, plan: MigrationPlan, now: () => number): MigrationRunResult {
  const at = now();
  const verified: MigrationPlan = { ...plan, phase: "verified", updatedAt: at };
  const report = buildReport(verified, at);
  saveManifest(verified, "verified", at, report);
  writePlan(planFileOf(options), verified);
  const duplicate = readStoredReport(verified) !== undefined && plan.phase === "verified";
  return { outcome: duplicate ? "duplicate" : "applied", reason: null, plan: verified, report };
}

// ------------------------------------------------------------- inspect -----

export interface CutoverInspection {
  readonly pointer: ActiveWriterPointer | undefined;
  readonly plan: MigrationPlan | undefined;
  readonly targetReachable: boolean;
}

export function inspectMigration(pointerFile: string, planFile?: string): CutoverInspection {
  const pointer = readPointer(pointerFile);
  const plan = planFile ? readPlan(planFile) : undefined;
  return { pointer, plan, targetReachable: !!pointer && existsSync(pointer.file) };
}

/**
 * Full migration entry. Copies all W01–W11 records (preview v1/v2 through
 * W01's base converter, layer sources through validated row copy), verifies
 * counts/keys, freezes the old writer, switches the single active-writer
 * pointer and records a report. Hazards stop with StorageError; the source is
 * never modified and a fresh target is never adopted.
 */
export function migrate(options: MigrationRunOptions): MigrationRunResult {
  const now = nowOf(options);
  const existing = readPlan(planFileOf(options));
  if (existing && (existing.migrationId !== options.migrationId || existing.writerId !== options.writerId
    || existing.sourceFile !== options.sourceFile || existing.targetFile !== options.targetFile
    || existing.scopeRef !== options.scopeRef || existing.bindingEpoch !== options.bindingEpoch)) {
    throw new StorageError("conflict", "An existing migration plan names a different source, target, binding or migration id");
  }
  const plan0 = existing ?? planMigration(options);
  if (plan0.phase === "verified" || plan0.phase === "forward_fix" || plan0.phase === "rolled_back") {
    const report = readStoredReport(plan0) ?? buildReport(plan0, now());
    return { outcome: "duplicate", reason: null, plan: plan0, report };
  }
  if (plan0.phase === "failed") throw new StorageError("conflict", "Migration plan failed; prepare a new plan");
  const release = acquireWriterLock(lockFileOf(options), options.writerId);
  try {
    let plan = plan0;
    if (plan.phase === "prepared" || plan.phase === "copying") {
      plan = copyPhase(options, plan, now);
      if (options.haltAt === "copy") {
        return { outcome: "halted", reason: "copy_interrupted", plan };
      }
      if (plan.phase !== "copied") return { outcome: "halted", reason: "copy_interrupted", plan };
    }
    if (plan.phase === "copied") {
      plan = freezePhase(options, plan, now);
      if (options.haltAt === "frozen") return { outcome: "halted", reason: "old_writer_frozen", plan };
    }
    if (plan.phase === "frozen" || plan.phase === "cutover") {
      return cutoverPhase(options, plan, now);
    }
    throw new StorageError("conflict", "Migration plan is not resumable in this phase");
  } finally {
    release();
  }
}
