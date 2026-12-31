// Persistent W11 guard state backed by the existing publication attempt
// context row. No new table and no chat copy: the stored guard record keeps
// only attempt/route/evidence metadata; `content` is deliberately blanked
// because the opening proposal/attempt tables already own the content.
import type { DatabaseSync } from "node:sqlite";
import type { AttemptStore, StoredAttempt } from "./guard.ts";

type Row = Record<string, unknown>;

function copyRecord(record: StoredAttempt): StoredAttempt {
  const clone = structuredClone(record);
  // The guard never compares text; the original proposal remains the only
  // content owner. Blanking avoids a second long-term chat copy.
  clone.attempt.content = "";
  return clone;
}

/**
 * `AttemptStore` over `publication_attempt_context.guard_record_json`.
 * Every read/write hits SQLite, so attempt identity and handed state survive
 * a process restart without an in-memory cache.
 */
export class SqliteAttemptStore implements AttemptStore {
  readonly #db: DatabaseSync;
  readonly #table: string;
  readonly #column: string;

  constructor(db: DatabaseSync, table = "publication_attempt_context", column = "guard_record_json") {
    if (!/^[a-z_][a-z0-9_]*$/u.test(table) || !/^[a-z_][a-z0-9_]*$/u.test(column)) {
      throw Error("Invalid guard store table or column");
    }
    this.#db = db;
    this.#table = table;
    this.#column = column;
  }

  get(attemptId: string): StoredAttempt | undefined {
    const row = this.#db.prepare(
      `SELECT ${this.#column} AS record FROM ${this.#table} WHERE attempt_id = ?`,
    ).get(attemptId) as Row | undefined;
    if (!row || typeof row.record !== "string" || row.record === "") return undefined;
    try {
      return structuredClone(JSON.parse(row.record) as StoredAttempt);
    } catch {
      return undefined;
    }
  }

  put(record: StoredAttempt): void {
    const stored = copyRecord(record);
    const result = this.#db.prepare(
      `UPDATE ${this.#table} SET ${this.#column} = ?, guard_state = ?, guard_handoff = ?, updated_at = ?
        WHERE attempt_id = ?`,
    ).run(
      JSON.stringify(stored), stored.state, stored.handoff,
      Number.isSafeInteger(stored.updatedAt) ? stored.updatedAt : Date.now(),
      stored.attempt.attemptId,
    );
    if (Number(result.changes) !== 1) {
      throw Error("Guard attempt context missing: " + stored.attempt.attemptId);
    }
  }

  list(): StoredAttempt[] {
    const rows = this.#db.prepare(
      `SELECT ${this.#column} AS record FROM ${this.#table}
        WHERE ${this.#column} IS NOT NULL AND ${this.#column} != '' ORDER BY created_at, attempt_id`,
    ).all() as Row[];
    const records: StoredAttempt[] = [];
    for (const row of rows) {
      if (typeof row.record !== "string") continue;
      try {
        records.push(structuredClone(JSON.parse(row.record) as StoredAttempt));
      } catch {
        // A corrupt row is not a sendable attempt; skip it rather than guess.
      }
    }
    return records;
  }

  snapshot(): string {
    return JSON.stringify(this.list());
  }

  restore(json: string): void {
    const records = JSON.parse(json) as StoredAttempt[];
    for (const record of records) this.put(record);
  }
}
