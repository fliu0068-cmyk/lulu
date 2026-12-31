import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { StorageError, toStorageError } from "./errors.ts";
import { LAYER_FORMAT, LAYER_SCHEMA_VERSION, layerSchema } from "./schema.ts";

export interface LayerOpenOptions {
  file: string;
  scopeRef: string;
  bindingEpoch: string;
  sessionEpoch?: string;
  timeZone?: string;
  now?: () => number;
  create?: boolean;
  readOnly?: boolean;
  busyTimeoutMs?: number;
  /**
   * W12 migration-only escape hatch: open a historical v3 layer file
   * read-only so it can be copied into an independent v4 target. Never used
   * by the active/new reader path.
   */
  allowLegacyVersion?: boolean;
}

export interface OpenLayerDatabase {
  db: DatabaseSync;
  created: boolean;
  now: () => number;
}

const memory = (file: string) => file === ":memory:";

function validatePrivateFile(file: string) {
  let stat;
  try {
    stat = lstatSync(file);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
    throw new StorageError("invalid", "Use a private, unshared layer store file");
  }
  return true;
}

function checkIdentity(db: DatabaseSync, scopeRef: string, bindingEpoch: string) {
  const row = db.prepare("SELECT format, scope_ref, binding_epoch FROM store_meta WHERE id = 1").get();
  if (!row) throw new StorageError("invalid", "Layer store metadata is missing");
  if (String(row.format) !== LAYER_FORMAT) throw new StorageError("invalid", "Unknown layer store format");
  if (String(row.scope_ref) !== scopeRef || String(row.binding_epoch) !== bindingEpoch) {
    throw new StorageError("identity", "Layer store belongs to a different scope or binding");
  }
}

function configure(db: DatabaseSync, readOnly: boolean) {
  db.exec(`PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;
    PRAGMA busy_timeout=${readOnly ? 50 : 500};`);
  if (!readOnly) db.exec("PRAGMA secure_delete=ON;");
}

function verify(db: DatabaseSync, allowLegacyVersion = false) {
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  if (version !== LAYER_SCHEMA_VERSION && !(allowLegacyVersion && version === 3)) {
    throw new StorageError(
      "invalid",
      version === 1 || version === 2
        ? "Preview initiative format is read-only; convert it to a new layer target"
        : "Unknown layer store format version",
    );
  }
  const quick = db.prepare("PRAGMA quick_check").get();
  if (String(quick?.quick_check) !== "ok") throw new StorageError("corrupt", "Layer store failed its integrity check");
}

export function openLayerDatabase(options: LayerOpenOptions): OpenLayerDatabase {
  const now = options.now ?? Date.now;
  if (!options.scopeRef?.trim() || !options.bindingEpoch?.trim()) {
    throw new StorageError("invalid", "A layer store requires an opaque scope and binding epoch");
  }
  if (options.readOnly && options.create) throw new StorageError("invalid", "Cannot create a read-only layer store");
  const file = options.file;
  if (!file || file.startsWith("file:")) throw new StorageError("invalid", "Expected a local layer store file");
  if (memory(file)) {
    if (options.readOnly) throw new StorageError("invalid", "An in-memory store needs writes");
    if (!options.create) throw new StorageError("missing", "An in-memory store needs an explicit create");
    const db = new DatabaseSync(file);
    try {
      configure(db, false);
      createSchema(db, options, now());
      return { db, created: true, now };
    } catch (error) {
      db.close();
      throw toStorageError(error);
    }
  }
  const exists = validatePrivateFile(file);
  if (!exists && !options.create) {
    throw new StorageError("missing", "Layer store is missing; refuse to create an empty replacement");
  }
  if (exists) {
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(file, {
        readOnly: options.readOnly === true,
        timeout: options.busyTimeoutMs ?? 500,
      });
    } catch (error) {
      throw toStorageError(error);
    }
    try {
      configure(db, options.readOnly === true);
      const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
      if (version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
        throw new StorageError("invalid", "Empty file is not a layer store; refuse to adopt it");
      }
      verify(db, options.allowLegacyVersion === true);
      checkIdentity(db, options.scopeRef, options.bindingEpoch);
      return { db, created: false, now };
    } catch (error) {
      db.close();
      throw toStorageError(error);
    }
  }
  let fd: number | null = null;
  try {
    fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
      throw new StorageError("invalid", "Use a private, unshared layer store file");
    }
  } catch (error) {
    throw toStorageError(error);
  } finally {
    if (fd !== null) closeSync(fd);
  }
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(file, { timeout: options.busyTimeoutMs ?? 500 });
  } catch (error) {
    throw toStorageError(error);
  }
  try {
    configure(db, false);
    createSchema(db, options, now());
    return { db, created: true, now };
  } catch (error) {
    db.close();
    throw toStorageError(error);
  }
}

function createSchema(db: DatabaseSync, options: LayerOpenOptions, at: number) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(layerSchema);
    db.prepare("INSERT INTO store_meta(id,format,scope_ref,binding_epoch,created_at) VALUES(1,?,?,?,?)")
      .run(LAYER_FORMAT, options.scopeRef, options.bindingEpoch, at);
    const sessionEpoch = options.sessionEpoch?.trim() || "s1";
    const timeZone = options.timeZone?.trim() || "Asia/Shanghai";
    db.prepare(`INSERT INTO scope_state(id,session_epoch,time_zone,ledger_revision) VALUES(1,?,?,1)`)
      .run(sessionEpoch, timeZone);
    db.prepare("INSERT INTO session_generation(epoch,started_at,ledger_revision) VALUES(?,?,1)")
      .run(sessionEpoch, at);
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export interface PreviewOpen {
  db: DatabaseSync;
  version: number;
  fingerprint: string;
}

const previewTables = ["profile", "turns", "interests", "marks", "attempts", "last_opening"];

/** Open a preview v1/v2 file strictly read-only and prove it is a stable snapshot. */
export function openPreviewReadOnly(sourceFile: string): PreviewOpen {
  if (!sourceFile || sourceFile.startsWith("file:")) {
    throw new StorageError("invalid", "Expected a local preview file");
  }
  if (!validatePrivateFile(sourceFile)) throw new StorageError("missing", "Preview file is missing");
  if (existsSync(sourceFile + "-wal") || existsSync(sourceFile + "-journal")) {
    throw new StorageError("unavailable", "Preview file has a pending journal; reconcile a quiet snapshot first");
  }
  let fingerprint: string;
  try {
    fingerprint = createHash("sha256").update(readFileSync(sourceFile)).digest("hex");
  } catch (error) {
    throw toStorageError(error);
  }
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(sourceFile, { readOnly: true, timeout: 100 });
  } catch (error) {
    throw toStorageError(error);
  }
  try {
    configure(db, true);
    const quick = db.prepare("PRAGMA quick_check").get();
    if (String(quick?.quick_check) !== "ok") throw new StorageError("corrupt", "Preview file failed its integrity check");
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (version !== 1 && version !== 2) {
      throw new StorageError("invalid", version === LAYER_SCHEMA_VERSION || version === 3
        ? "This is already a layer store, not a preview source"
        : "Unknown preview format version");
    }
    const names = new Set((db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all())
      .map((row) => String(row.name)));
    if (!previewTables.every((name) => names.has(name)) || (version === 2 && !names.has("classified"))) {
      throw new StorageError("invalid", "Preview schema is incomplete");
    }
    return { db, version, fingerprint };
  } catch (error) {
    db.close();
    throw toStorageError(error);
  }
}
