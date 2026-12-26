// Publish a closed, verified database with a single no-replace operation.
// A timestamp alone cannot distinguish a retry after a quick rollback.
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, unlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { LATEST_SCHEMA_VERSION } from "./store-schema.ts";

function verify(path: string, version: number) {
  const copy = new DatabaseSync(path, { readOnly: true });
  try {
    if (
      copy.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok" ||
      copy.prepare("SELECT version FROM schema_version LIMIT 1").get()?.version !== version
    )
      throw Error("Unverified database upgrade copy");
  } finally {
    copy.close();
  }
}

export function backUpBeforeUpgrade(db: DatabaseSync, path: string) {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_version' COLLATE NOCASE",
      )
      .get()
  )
    return;
  const version = db.prepare("SELECT version FROM schema_version LIMIT 1").get()?.version;
  if (version === undefined) return;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1)
    throw Error("Invalid database schema version");
  if (version >= LATEST_SCHEMA_VERSION) return;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  const target = `${path}.v${version}-${stamp}-${randomUUID()}.bak`;
  const draft = `${target}.partial`;
  // SQLite accepts an empty destination. Create it privately before any
  // plaintext is written. Fail closed on unsupported filesystems.
  const fd = openSync(draft, "wx+", 0o600);
  try {
    try {
      db.prepare("VACUUM INTO ?").run(draft);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    verify(draft, version);
    linkSync(draft, target);
  } finally {
    unlinkSync(draft);
  }
}
