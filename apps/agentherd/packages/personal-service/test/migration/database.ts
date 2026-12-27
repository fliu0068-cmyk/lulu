import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Each test owns this disposable fixture. No application home or profile lookup.
export function withDatabase(run: (open: (name?: string) => DatabaseSync, dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "personal-import-"));
  const opened: DatabaseSync[] = [];
  try {
    run((name = "test.db") => {
      const db = new DatabaseSync(join(dir, name));
      opened.push(db);
      return db;
    }, dir);
  } finally {
    for (const db of opened) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
