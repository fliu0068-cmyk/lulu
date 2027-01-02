import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { StorageError } from "../../core/store/errors.ts";
import { openLayerDatabase, openPreviewReadOnly } from "../../core/store/open.ts";
import { LAYER_FORMAT, LAYER_SCHEMA_VERSION } from "../../core/store/schema.ts";
import { defaultPlanFile, defaultPointerFile, readPlan, readPointer, writePlan } from "./pointer.ts";
import { allOwnedTables, OWNER_ORDER, OWNER_TABLES } from "./tables.ts";
import { inspectSemantics } from "./terms.ts";
import type { MigrationOptions, MigrationPlan, QuarantinedItem, RecordCounts } from "./types.ts";

export const W12_CONVERTER_VERSION = 1;
export const W12_MIGRATION_FORMAT = "lulu.w12.migration.v1";

type Row = Record<string, unknown>;

export function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function tableNames(db: DatabaseSync): Set<string> {
  return new Set((db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as Row[])
    .map((row) => String(row.name)));
}

export function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Row[]).map((row) => String(row.name));
}

export function primaryKeyColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Row[])
    .filter((row) => Number(row.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((row) => String(row.name));
}

export function rowKey(db: DatabaseSync, table: string, row: Row): string {
  const pk = primaryKeyColumns(db, table);
  return pk.length === 0 ? table : pk.map((column) => String(row[column])).join("|");
}

function layerPrivateCheck(file: string): void {
  let info;
  try {
    info = lstatSync(file);
  } catch {
    throw new StorageError("missing", "Migration source file is missing");
  }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0) {
    throw new StorageError("invalid", "Use a private, unshared migration source file");
  }
  if (existsSync(file + "-wal") || existsSync(file + "-journal")) {
    throw new StorageError("unavailable", "Migration source has a pending journal; reconcile a quiet snapshot first");
  }
}

export interface SourceSnapshot {
  readonly kind: "preview" | "layer";
  readonly file: string;
  readonly version: number;
  readonly format: string;
  readonly fingerprint: string;
  readonly scopeRef: string | null;
  readonly bindingEpoch: string | null;
  readonly sessionEpoch: string | null;
  readonly timeZone: string | null;
  readonly inputHighWater: number;
  readonly lastInboundSeq: number;
  readonly lastRevocationSeq: number;
  readonly pendingKeys: string[];
  readonly suppressionKeys: string[];
  readonly erasedRanges: string[];
  readonly attemptKeys: string[];
  readonly lastAttemptKeys: string[];
  readonly lastAttemptAt: number | null;
  readonly dayTotals: Record<string, number>;
  readonly unsettledSteps: string[];
  readonly recordCounts: RecordCounts;
  readonly ledgerRevision: number;
  readonly revocationSeq: number;
  readonly session: string | null;
}

function previewSnapshot(options: MigrationOptions): SourceSnapshot {
  const source = openPreviewReadOnly(options.sourceFile);
  try {
    const db = source.db;
    const profile = db.prepare("SELECT scope FROM profile WHERE id = 1").get() as Row | undefined;
    if (!profile) throw new StorageError("invalid", "Preview profile row is missing");
    if (options.expectedPreviewScope !== undefined && String(profile.scope) !== options.expectedPreviewScope) {
      throw new StorageError("identity", "Preview file belongs to a different profile or binding");
    }
    const turns = db.prepare("SELECT seq, tag, pending FROM turns ORDER BY seq").all() as Row[];
    const classified = source.version === 2 ? db.prepare("SELECT seq FROM classified").all() as Row[] : [];
    const interests = db.prepare("SELECT key FROM interests").all() as Row[];
    const marks = db.prepare("SELECT key, at, seq, erased FROM marks ORDER BY key").all() as Row[];
    const attempts = db.prepare("SELECT id, at, localDay, receipt FROM attempts ORDER BY id").all() as Row[];
    const lastOpening = db.prepare("SELECT id FROM last_opening").get() as Row | undefined;
    const pending = turns.filter((row) => Number(row.pending) === 1);
    const dayTotals: Record<string, number> = {};
    for (const row of attempts) {
      const day = String(row.localDay);
      dayTotals[day] = (dayTotals[day] ?? 0) + 1;
    }
    let lastAttemptAt: number | null = null;
    for (const row of attempts) {
      const at = Number(row.at);
      if (lastAttemptAt === null || at > lastAttemptAt) lastAttemptAt = at;
    }
    const lastAttemptKeys = lastAttemptAt === null ? [] : attempts
      .filter((row) => Number(row.at) === lastAttemptAt).map((row) => String(row.id));
    const unsettledSteps = attempts.filter((row) => /unknown|pending|unsettled|claimed/u.test(String(row.receipt)))
      .map((row) => "attempt:" + String(row.id));
    const inputHighWater = turns.reduce((max, row) => Math.max(max, Number(row.seq)), 0);
    const erasedRanges = marks.filter((row) => Number(row.erased) === 1)
      .map((row) => `${String(row.key)}@${Number(row.at)}`);
    return {
      kind: "preview", file: options.sourceFile, version: source.version,
      format: `lulu.initiative.preview.v${source.version}`, fingerprint: source.fingerprint,
      scopeRef: null, bindingEpoch: null, sessionEpoch: null, timeZone: null,
      inputHighWater, lastInboundSeq: inputHighWater, lastRevocationSeq: 0,
      pendingKeys: pending.map((row) => String(row.tag)),
      suppressionKeys: marks.map((row) => String(row.key)), erasedRanges,
      attemptKeys: attempts.map((row) => String(row.id)), lastAttemptKeys, lastAttemptAt,
      dayTotals, unsettledSteps, session: null, ledgerRevision: 0, revocationSeq: 0,
      recordCounts: {
        w01: {
          turns: turns.length, pendingTurns: pending.length, classified: classified.length,
          interests: interests.length, marks: marks.length, attempts: attempts.length, lastOpening: lastOpening ? 1 : 0,
        },
      },
    };
  } finally {
    source.db.close();
  }
}

function layerSnapshot(options: MigrationOptions): SourceSnapshot {
  layerPrivateCheck(options.sourceFile);
  const fingerprint = sha256File(options.sourceFile);
  const opened = openLayerDatabase({
    file: options.sourceFile, scopeRef: options.scopeRef, bindingEpoch: options.bindingEpoch, readOnly: true,
    allowLegacyVersion: true,
  });
  try {
    const db = opened.db;
    const sourceVersion = Number((db.prepare("PRAGMA user_version").get() as Row | undefined)?.user_version ?? LAYER_SCHEMA_VERSION);
    const meta = db.prepare("SELECT format, scope_ref, binding_epoch FROM store_meta WHERE id = 1").get() as Row | undefined;
    if (!meta || String(meta.format) !== LAYER_FORMAT) throw new StorageError("invalid", "Unknown layer source format");
    if (String(meta.scope_ref) !== options.scopeRef || String(meta.binding_epoch) !== options.bindingEpoch) {
      throw new StorageError("identity", "Layer source belongs to a different scope or binding");
    }
    const names = tableNames(db);
    const semantics = inspectSemantics(db, options.now ? options.now() : Date.now());
    if (!semantics.currentReader.allowed) {
      throw new StorageError("invalid", `Unsupported layer semantics: ${semantics.currentReader.reason ?? "unknown_semantics"}`);
    }
    const state = db.prepare("SELECT * FROM scope_state WHERE id = 1").get() as Row | undefined;
    if (!state) throw new StorageError("invalid", "Layer source scope state is missing");
    const inbound = names.has("inbound_event")
      ? db.prepare("SELECT id, status, input_seq FROM inbound_event ORDER BY input_seq").all() as Row[] : [];
    const pendingKeys = inbound.filter((row) => ["registered", "ready", "reviewed", "unverified"].includes(String(row.status)))
      .map((row) => String(row.id));
    const replay = names.has("replay_mark") ? db.prepare("SELECT key FROM replay_mark ORDER BY key").all() as Row[] : [];
    const revocation = names.has("revocation")
      ? db.prepare("SELECT seq, target_type, target_id FROM revocation ORDER BY seq").all() as Row[] : [];
    const attempts = names.has("opening_attempt")
      ? db.prepare("SELECT attempt_id, day_id, claimed_at, state, host_call FROM opening_attempt ORDER BY claimed_at, attempt_id").all() as Row[] : [];
    const dayTotals: Record<string, number> = {};
    for (const row of attempts) {
      const day = String(row.day_id);
      dayTotals[day] = (dayTotals[day] ?? 0) + 1;
    }
    let lastAttemptAt: number | null = null;
    for (const row of attempts) {
      const at = Number(row.claimed_at);
      if (lastAttemptAt === null || at > lastAttemptAt) lastAttemptAt = at;
    }
    const lastAttemptKeys = lastAttemptAt === null ? [] : attempts
      .filter((row) => Number(row.claimed_at) === lastAttemptAt).map((row) => String(row.attempt_id));
    const unsettled: string[] = [];
    if (names.has("job")) {
      for (const row of db.prepare("SELECT job_id, step_id, meter, state FROM job WHERE state IN ('reserved','started','unknown')").all() as Row[]) {
        unsettled.push(`${String(row.job_id)}/${String(row.step_id)}/${String(row.meter)}`);
      }
    }
    for (const row of attempts) {
      if (["claimed", "handed_off", "unknown"].includes(String(row.state))) unsettled.push("attempt:" + String(row.attempt_id));
    }
    const recordCounts: RecordCounts = {};
    for (const owner of OWNER_ORDER) {
      const counts: Record<string, number> = {};
      for (const table of OWNER_TABLES[owner] ?? []) {
        if (!names.has(table)) continue;
        const row = db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as Row;
        counts[table] = Number(row.n);
      }
      if (Object.keys(counts).length > 0) recordCounts[owner] = counts;
    }
    // Newer 2.1 records owned by another package (registration, clarification,
    // terms, send linkage, ...) are covered by a generic extract so a new
    // table is never silently dropped by migration. W12 metadata is excluded.
    const owned = new Set(allOwnedTables());
    const extra: Record<string, number> = {};
    for (const table of names) {
      if (table.startsWith("sqlite_") || table.startsWith("w12_") || table === "store_meta" || owned.has(table)) continue;
      extra[table] = Number((db.prepare(`SELECT count(*) AS n FROM "${table.replaceAll('"', '""')}"`).get() as Row).n);
    }
    if (Object.keys(extra).length > 0) recordCounts.other = extra;
    return {
      kind: "layer", file: options.sourceFile, version: sourceVersion, format: LAYER_FORMAT, fingerprint,
      scopeRef: String(meta.scope_ref), bindingEpoch: String(meta.binding_epoch),
      sessionEpoch: String(state.session_epoch), timeZone: String(state.time_zone),
      inputHighWater: Number(state.input_seq), lastInboundSeq: Number(state.input_seq),
      lastRevocationSeq: Number(state.revocation_seq),
      pendingKeys, suppressionKeys: replay.map((row) => String(row.key)),
      erasedRanges: revocation.map((row) => `${String(row.target_type)}:${String(row.target_id)}`),
      attemptKeys: attempts.map((row) => String(row.attempt_id)), lastAttemptKeys, lastAttemptAt,
      dayTotals, unsettledSteps: unsettled, recordCounts, session: String(state.session_epoch),
      ledgerRevision: Number(state.ledger_revision), revocationSeq: Number(state.revocation_seq),
    };
  } finally {
    opened.db.close();
  }
}

/** Read-only inspection of a preview v1/v2 or layer store. Unknown versions
 * and wrong scope/binding stop before any target is created. */
export function inspectSource(options: MigrationOptions): SourceSnapshot {
  if (!options.sourceFile || options.sourceFile.startsWith("file:")) {
    throw new StorageError("invalid", "Expected a local migration source file");
  }
  if (options.sourceFile === options.targetFile) {
    throw new StorageError("invalid", "Migration must write a separate target file");
  }
  layerPrivateCheck(options.sourceFile);
  const probe = new DatabaseSync(options.sourceFile, { readOnly: true, timeout: 100 });
  let version: number;
  try {
    version = Number((probe.prepare("PRAGMA user_version").get() as Row | undefined)?.user_version ?? 0);
  } finally {
    probe.close();
  }
  if (version === 1 || version === 2) return previewSnapshot(options);
  if (version === LAYER_SCHEMA_VERSION || version === 3) {
    if (!options.scopeRef?.trim() || !options.bindingEpoch?.trim()) {
      throw new StorageError("invalid", "A layer migration requires the expected scope and binding epoch");
    }
    return layerSnapshot(options);
  }
  throw new StorageError("invalid", "Unknown migration source format version");
}

export function planFileOf(options: MigrationOptions): string {
  return options.planFile ?? defaultPlanFile(options.targetFile);
}

export function pointerFileOf(options: MigrationOptions): string {
  return options.pointerFile ?? defaultPointerFile(options.targetFile);
}

/** Build (or reload) the migration plan. The plan is private state outside
 * both stores; a changed source or a different expected binding invalidates it
 * and the plan is never silently replaced. */
export function planMigration(options: MigrationOptions): MigrationPlan {
  if (!options.migrationId?.trim() || !/^[A-Za-z0-9._:-]{1,128}$/u.test(options.migrationId)) {
    throw new StorageError("invalid", "A valid migration id is required");
  }
  if (!options.writerId?.trim()) throw new StorageError("invalid", "A migration writer id is required");
  if (!options.targetFile?.trim()) throw new StorageError("invalid", "A migration target is required");
  const now = options.now ?? Date.now;
  const planFile = planFileOf(options);
  const snapshot = inspectSource(options);
  const existing = readPlan(planFile);
  if (existing) {
    if (existing.migrationId !== options.migrationId || existing.source.fingerprint !== snapshot.fingerprint
      || existing.sourceFile !== options.sourceFile || existing.targetFile !== options.targetFile
      || existing.scopeRef !== options.scopeRef || existing.bindingEpoch !== options.bindingEpoch) {
      throw new StorageError("conflict", "An existing migration plan names a different source, target or binding");
    }
    return existing;
  }
  const pointer = readPointer(pointerFileOf(options));
  const baseGeneration = pointer?.generation ?? 0;
  if (pointer && pointer.file !== options.sourceFile && pointer.file !== options.targetFile) {
    throw new StorageError("conflict", "Another active writer owns this profile");
  }
  if (existsSync(options.targetFile)) {
    throw new StorageError("conflict", "A migration target must be fresh; an existing store is never adopted");
  }
  const at = now();
  const plan: MigrationPlan = {
    format: W12_MIGRATION_FORMAT, migrationId: options.migrationId, writerId: options.writerId,
    converterVersion: W12_CONVERTER_VERSION, createdAt: at, updatedAt: at,
    sourceFile: options.sourceFile, targetFile: options.targetFile,
    source: {
      kind: snapshot.kind, version: snapshot.version, format: snapshot.format, fingerprint: snapshot.fingerprint,
      scopeRef: snapshot.scopeRef, bindingEpoch: snapshot.bindingEpoch,
      sessionEpoch: snapshot.sessionEpoch ?? options.sessionEpoch ?? "s1",
    },
    targetVersion: `${LAYER_FORMAT}/${LAYER_SCHEMA_VERSION}`,
    scopeRef: options.scopeRef, bindingEpoch: options.bindingEpoch,
    sessionEpoch: options.sessionEpoch ?? snapshot.sessionEpoch ?? "s1",
    timeZone: options.timeZone ?? snapshot.timeZone ?? "Asia/Shanghai",
    inputHighWater: snapshot.inputHighWater, lastInboundSeq: snapshot.lastInboundSeq,
    lastRevocationSeq: snapshot.lastRevocationSeq,
    pendingKeys: snapshot.pendingKeys, suppressionKeys: snapshot.suppressionKeys, erasedRanges: snapshot.erasedRanges,
    attemptKeys: snapshot.attemptKeys, lastAttemptKeys: snapshot.lastAttemptKeys, lastAttemptAt: snapshot.lastAttemptAt,
    dayTotals: snapshot.dayTotals, unsettledSteps: snapshot.unsettledSteps,
    recordCounts: snapshot.recordCounts, rejectedItems: [] as QuarantinedItem[],
    restoreCheckpoint: { at, ledgerRevision: snapshot.ledgerRevision, revocationSeq: snapshot.revocationSeq },
    baseGeneration, phase: "prepared", cutoverRevision: 0, cutoverBudgetRevision: 0, cutoverGeneration: null,
    recoveryLogPosition: snapshot.lastInboundSeq, reasons: [], targetFingerprint: null,
  };
  writePlan(planFile, plan);
  return plan;
}

/** Re-check that the source snapshot still matches the plan exactly. */
export function verifySourceUnchanged(options: MigrationOptions, plan: MigrationPlan): SourceSnapshot {
  const snapshot = inspectSource(options);
  if (snapshot.fingerprint !== plan.source.fingerprint) {
    throw new StorageError("conflict", "Migration source changed after the plan was prepared");
  }
  if (snapshot.inputHighWater !== plan.inputHighWater || snapshot.lastRevocationSeq !== plan.lastRevocationSeq
    || snapshot.attemptKeys.length !== plan.attemptKeys.length) {
    throw new StorageError("conflict", "Migration source high-water marks changed; prepare a new plan");
  }
  return snapshot;
}

/** Confirm target row counts equal the planned counts minus quarantined rows. */
export function verifyTargetCounts(plan: MigrationPlan, counts: RecordCounts, quarantined: readonly QuarantinedItem[]): void {
  for (const [owner, tables] of Object.entries(plan.recordCounts)) {
    for (const [table, expected] of Object.entries(tables)) {
      const copied = counts[owner]?.[table] ?? 0;
      const rejected = quarantined.filter((item) => item.table === table).length;
      if (copied + rejected !== expected) {
        throw new StorageError("conflict", `Migration record count mismatch for ${table}`);
      }
    }
  }
  for (const table of allOwnedTables()) {
    const owner = OWNER_ORDER.find((name) => (OWNER_TABLES[name] ?? []).includes(table));
    if (owner === undefined) continue;
    const expected = plan.recordCounts[owner]?.[table] ?? 0;
    const copied = counts[owner]?.[table] ?? 0;
    const rejected = quarantined.filter((item) => item.table === table).length;
    if (copied + rejected !== expected) {
      throw new StorageError("conflict", `Migration record count mismatch for ${table}`);
    }
  }
}
