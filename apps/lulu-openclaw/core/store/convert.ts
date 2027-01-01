import { randomUUID } from "node:crypto";
import { existsSync, linkSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { StorageError, toStorageError } from "./errors.ts";
import { openLayerDatabase, openPreviewReadOnly } from "./open.ts";
import { LAYER_FORMAT } from "./schema.ts";

type Row = Record<string, unknown>;

export interface ConversionOptions {
  sourceFile: string;
  targetFile: string;
  migrationId: string;
  scopeRef: string;
  bindingEpoch: string;
  sessionEpoch?: string;
  timeZone?: string;
  /** Digest("lulu-initiative-v1", owner, sessionKey) from the trusted host. */
  expectedPreviewScope?: string;
  now?: () => number;
}

export interface ConversionReport {
  outcome: "applied" | "duplicate";
  migrationId: string;
  sourceFingerprint: string;
  sourceVersion: number;
  sourceFormat: string;
  targetFormat: string;
  scopeRef: string;
  bindingEpoch: string;
  importedAt: number;
  counts: {
    turns: number;
    pendingTurns: number;
    classified: number;
    interests: number;
    marks: number;
    attempts: number;
    lastOpening: number;
  };
  pendingTurnKeys: string[];
  suppressionKeys: string[];
  attemptKeys: string[];
  dayAttempts: Record<string, number>;
}

interface PreviewSnapshot {
  profile: Row;
  turns: Row[];
  classified: Row[];
  interests: Row[];
  marks: Row[];
  attempts: Row[];
  lastOpening: Row | undefined;
}

function snapshot(db: DatabaseSync, version: number): PreviewSnapshot {
  db.exec("BEGIN");
  try {
    const profile = db.prepare("SELECT scope, persona, revision, socialDue FROM profile WHERE id = 1").get() as Row | undefined;
    if (!profile) throw new StorageError("invalid", "Preview profile row is missing");
    const all = (table: string) => db.prepare(`SELECT * FROM ${table}`).all() as Row[];
    const turns = all("turns").sort((a, b) => Number(a.seq) - Number(b.seq));
    const classified = version === 2 ? all("classified") : [];
    const interests = all("interests");
    const marks = all("marks");
    const attempts = all("attempts");
    const lastOpening = db.prepare("SELECT id, topic, body FROM last_opening").get() as Row | undefined;
    db.exec("COMMIT");
    return { profile, turns, classified, interests, marks, attempts, lastOpening };
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function buildReport(options: ConversionOptions, fingerprint: string, version: number,
  source0: PreviewSnapshot, at: number): ConversionReport {
  const dayAttempts: Record<string, number> = {};
  for (const row of source0.attempts) {
    const day = String(row.localDay);
    dayAttempts[day] = (dayAttempts[day] ?? 0) + 1;
  }
  const pending = source0.turns.filter((row) => Number(row.pending) === 1);
  return {
    outcome: "applied",
    migrationId: options.migrationId,
    sourceFingerprint: fingerprint,
    sourceVersion: version,
    sourceFormat: `lulu.initiative.preview.v${version}`,
    targetFormat: LAYER_FORMAT,
    scopeRef: options.scopeRef,
    bindingEpoch: options.bindingEpoch,
    importedAt: at,
    counts: {
      turns: source0.turns.length,
      pendingTurns: pending.length,
      classified: source0.classified.length,
      interests: source0.interests.length,
      marks: source0.marks.length,
      attempts: source0.attempts.length,
      lastOpening: source0.lastOpening ? 1 : 0,
    },
    pendingTurnKeys: pending.map((row) => String(row.tag)),
    suppressionKeys: source0.marks.map((row) => String(row.key)),
    attemptKeys: source0.attempts.map((row) => String(row.id)),
    dayAttempts,
  };
}

/**
 * Convert a preview v1/v2 file into a fresh layer-10 target without writing
 * the source. Controls, pending protection, day attempts and original keys
 * are copied verbatim into the compatibility tables; turns become blocking
 * inbound events so a release cannot silently drop a preview hold.
 */
export function convertPreview(options: ConversionOptions): ConversionReport {
  for (const [name, value] of [
    ["migrationId", options.migrationId], ["scopeRef", options.scopeRef],
    ["bindingEpoch", options.bindingEpoch], ["sourceFile", options.sourceFile],
    ["targetFile", options.targetFile],
  ] as const) {
    if (!value?.trim()) throw new StorageError("invalid", `${name} is required`);
  }
  if (options.sourceFile === options.targetFile) {
    throw new StorageError("invalid", "Conversion must write a separate target file");
  }
  const now = options.now ?? Date.now;
  const at = now();
  const source = openPreviewReadOnly(options.sourceFile);
  let snap: PreviewSnapshot;
  try {
    snap = snapshot(source.db, source.version);
  } finally {
    source.db.close();
  }
  if (options.expectedPreviewScope !== undefined && String(snap.profile.scope) !== options.expectedPreviewScope) {
    throw new StorageError("identity", "Preview file belongs to a different profile or binding");
  }
  const report = buildReport(options, source.fingerprint, source.version, snap, at);

  // Existing targets are only inspected for idempotent replay; they are never
  // modified or adopted for a fresh migration. Keeping the write target in a
  // sibling temporary file until the import commits means a crash cannot leave
  // an empty schema file that looks like a valid store or blocks retries.
  if (existsSync(options.targetFile)) {
    const existingTarget = openLayerDatabase({
      file: options.targetFile, scopeRef: options.scopeRef, bindingEpoch: options.bindingEpoch,
      sessionEpoch: options.sessionEpoch, timeZone: options.timeZone, create: false, readOnly: true, now: options.now,
    });
    try {
      const db = existingTarget.db;
      const existing = db.prepare("SELECT * FROM legacy_import WHERE migration_id = ?").get(options.migrationId) as Row | undefined;
      if (existing) {
        if (String(existing.source_fingerprint) !== source.fingerprint || Number(existing.source_version) !== source.version) {
          throw new StorageError("conflict", "Migration batch already exists with a different source");
        }
        const stored = JSON.parse(String(existing.report)) as ConversionReport;
        return { ...stored, outcome: "duplicate" };
      }
      throw new StorageError("conflict", "Conversion requires a fresh target file; an existing layer store is never adopted");
    } finally {
      existingTarget.db.close();
    }
  }

  const tempFile = join(dirname(options.targetFile),
    `.${basename(options.targetFile)}.incomplete-${process.pid}-${randomUUID()}`);
  let db: DatabaseSync | undefined;
  try {
    const target = openLayerDatabase({
      file: tempFile, scopeRef: options.scopeRef, bindingEpoch: options.bindingEpoch,
      sessionEpoch: options.sessionEpoch, timeZone: options.timeZone, create: true, now: options.now,
    });
    db = target.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("INSERT INTO legacy_preview_profile(id, scope, persona, revision, socialDue) VALUES (1, ?, ?, ?, ?)")
        .run(String(snap.profile.scope), String(snap.profile.persona), Number(snap.profile.revision), Number(snap.profile.socialDue));
      for (const row of snap.interests) {
        db.prepare("INSERT INTO legacy_preview_interest(key, kind, state, dueAt, until, body) VALUES (?, ?, ?, ?, ?, ?)")
          .run(String(row.key), String(row.kind), String(row.state), Number(row.dueAt), Number(row.until), String(row.body));
      }
      for (const row of snap.marks) {
        db.prepare("INSERT INTO legacy_preview_mark(key, at, seq, erased) VALUES (?, ?, ?, ?)")
          .run(String(row.key), Number(row.at), Number(row.seq), Number(row.erased));
      }
      for (const row of snap.attempts) {
        db.prepare("INSERT INTO legacy_preview_attempt(id, kind, at, localDay, receipt) VALUES (?, ?, ?, ?, ?)")
          .run(String(row.id), String(row.kind), Number(row.at), String(row.localDay), String(row.receipt));
      }
      if (snap.lastOpening) {
        db.prepare("INSERT INTO legacy_preview_last_opening(id, topic, body) VALUES (1, ?, ?)")
          .run(snap.lastOpening.topic === null || snap.lastOpening.topic === undefined ? null : String(snap.lastOpening.topic), String(snap.lastOpening.body));
      }
      for (const row of snap.classified) {
        db.prepare("INSERT INTO legacy_preview_classified(seq, body) VALUES (?, ?)")
          .run(Number(row.seq), String(row.body));
      }
      const session = String((db.prepare("SELECT session_epoch FROM scope_state WHERE id = 1").get() as Row).session_epoch);
      const classifiedSeqs = new Set(snap.classified.map((row) => Number(row.seq)));
      let maxSeq = 0;
      for (const row of snap.turns) {
        const seq = Number(row.seq);
        maxSeq = Math.max(maxSeq, seq);
        // A turn with a queued classification was parsed but its changes were
        // not applied yet. Keep it blocking as `reviewed`; never promote it.
        const status = Number(row.pending) === 1 ? "unverified"
          : classifiedSeqs.has(seq) ? "reviewed" : "applied";
        db.prepare(`INSERT INTO inbound_event
          (id, source_namespace, source_message_id, content_fingerprint, received_at, input_seq,
           session_epoch, status, host_locator, revision, created_at, updated_at)
          VALUES (?, 'preview.turn', ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?)`).run(
          `legacy.turn:${String(row.tag)}`, String(row.tag), String(row.fingerprint), Number(row.at), seq,
          session, status, Number(row.at), Number(row.at),
        );
      }
      let processed = 0;
      for (const row of snap.turns) {
        const seq = Number(row.seq);
        const status = Number(row.pending) === 1 ? "unverified"
          : classifiedSeqs.has(seq) ? "reviewed" : "applied";
        if (seq !== processed + 1 || status !== "applied") break;
        processed = seq;
      }
      db.prepare(`UPDATE scope_state SET input_seq = ?, processed_seq = ?, migration_version = ?,
        ledger_revision = ledger_revision + 1, mode = 'closed' WHERE id = 1`).run(maxSeq, processed, options.migrationId);
      db.prepare(`INSERT INTO legacy_import(migration_id, source_fingerprint, source_version, source_format, report, imported_at, ledger_revision)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(options.migrationId, source.fingerprint, source.version,
        report.sourceFormat, JSON.stringify(report), at,
        Number((db.prepare("SELECT ledger_revision FROM scope_state WHERE id = 1").get() as Row).ledger_revision));
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
    db.close();
    db = undefined;
    if (existsSync(options.targetFile)) {
      throw new StorageError("conflict", "Conversion target appeared during conversion; refusing to overwrite it");
    }
    try {
      linkSync(tempFile, options.targetFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new StorageError("conflict", "Conversion target appeared during conversion; refusing to overwrite it");
      }
      throw error;
    }
    try { unlinkSync(tempFile); } catch { /* target is already published */ }
    return { ...report, outcome: "applied" };
  } catch (error) {
    try { if (db) db.close(); } catch { /* already closed */ }
    try { unlinkSync(tempFile); } catch { /* absent or already published */ }
    throw error instanceof StorageError ? error : toStorageError(error);
  }
}

export interface ConversionLookup {
  migrationId: string;
  report: ConversionReport;
}

/** Read the stored report of an already applied batch without changing it. */
export function conversionReport(storeDb: DatabaseSync, migrationId: string): ConversionLookup | undefined {
  const row = storeDb.prepare("SELECT report FROM legacy_import WHERE migration_id = ?").get(migrationId) as Row | undefined;
  if (!row) return undefined;
  return { migrationId, report: JSON.parse(String(row.report)) as ConversionReport };
}
