import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export function digest(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function requireId(value: string): void {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    /[\r\n\0]/u.test(value) ||
    Buffer.from(value).toString() !== value
  ) {
    throw Error("Invalid identifier");
  }
}

// SAVEPOINT can also run inside the timeline's transaction. No callbacks, I/O
// or asynchronous work between writing a version and checking its readback.
export function atomic<T>(db: DatabaseSync, run: () => T): T {
  db.exec("SAVEPOINT personal_artifacts");
  try {
    const result = run();
    db.exec("RELEASE personal_artifacts");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK TO personal_artifacts; RELEASE personal_artifacts");
    throw error;
  }
}

export function initArtifacts(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pa_uploads(
      owner TEXT NOT NULL, request TEXT NOT NULL, plan TEXT NOT NULL,
      reserved TEXT NOT NULL, received INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(owner,request)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pa_parts(
      owner TEXT NOT NULL, request TEXT NOT NULL, offset INTEGER NOT NULL, bytes BLOB NOT NULL,
      PRIMARY KEY(owner,request,offset)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pa_versions(
      owner TEXT NOT NULL, artifact TEXT NOT NULL, version INTEGER NOT NULL,
      request TEXT NOT NULL, meta TEXT NOT NULL, bytes BLOB NOT NULL,
      PRIMARY KEY(owner,artifact,version), UNIQUE(owner,request)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pa_retired(
      owner TEXT NOT NULL, artifact TEXT NOT NULL, PRIMARY KEY(owner,artifact)
    ) STRICT;
  `);
}
