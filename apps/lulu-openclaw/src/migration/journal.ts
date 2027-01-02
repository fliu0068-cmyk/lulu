import { existsSync, closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { StorageError } from "../../core/store/errors.ts";

/** Safety increments live in their own private SQLite file, separate from
 * ordinary backups. A backup restored without these increments must not be
 * opened for optional work. */
export interface Increment {
  readonly seq: number;
  readonly at: number;
  readonly kind: string;
  readonly payload: unknown;
}

const JOURNAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS w12_increment (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL
);
`;

function openJournal(file: string): DatabaseSync {
  if (!file || file.startsWith("file:")) throw new StorageError("invalid", "Expected a local increment journal file");
  if (file !== ":memory:" && !existsSync(file)) {
    const fd = openSync(file, "a+", 0o600);
    closeSync(fd);
  }
  const db = new DatabaseSync(file, { timeout: 500 });
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON;");
  db.exec(JOURNAL_SCHEMA);
  return db;
}

export function appendIncrement(file: string, kind: string, payload: unknown, at: number): number {
  if (!kind?.trim()) throw new StorageError("invalid", "An increment kind is required");
  const db = openJournal(file);
  try {
    db.exec("BEGIN IMMEDIATE");
    const result = db.prepare("INSERT INTO w12_increment(at, kind, payload) VALUES (?, ?, ?)")
      .run(at, kind, JSON.stringify(payload ?? null));
    db.exec("COMMIT");
    return Number(result.lastInsertRowid);
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}

export function readIncrements(file: string, afterSeq = 0): Increment[] {
  if (!existsSync(file)) throw new StorageError("missing", "Increment journal is missing");
  const db = openJournal(file);
  try {
    return (db.prepare("SELECT seq, at, kind, payload FROM w12_increment WHERE seq > ? ORDER BY seq").all(afterSeq) as Record<string, unknown>[])
      .map((row) => ({
        seq: Number(row.seq), at: Number(row.at), kind: String(row.kind),
        payload: JSON.parse(String(row.payload)) as unknown,
      }));
  } finally {
    db.close();
  }
}

export function latestIncrementSeq(file: string): number {
  if (!existsSync(file)) return 0;
  const db = openJournal(file);
  try {
    const row = db.prepare("SELECT max(seq) AS seq FROM w12_increment").get() as { seq?: number | null } | undefined;
    return Number(row?.seq ?? 0);
  } finally {
    db.close();
  }
}
