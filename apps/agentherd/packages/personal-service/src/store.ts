import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { redact } from "@agentherd/rules/redact";
import { ReplyWindow } from "./reply-window.ts";

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const nonce = () => randomBytes(32).toString("base64url");
export function clean(text: string) {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && /KEY|TOKEN|SECRET|PASSWORD/i.test(name)) env[name] = value;
  }
  return redact(text, env);
}
export function key(value: string) {
  if (typeof value !== "string" || !value.trim() || value.length > 256 || /[\r\n\0]/u.test(value))
    throw Error("invalid identifier");
  return value;
}
export interface StoreOptions {
  path: string;
  /** An isolated host must verify the selected profile before crash recovery writes. */
  checkProfile?: (db: DatabaseSync, existing: boolean) => void;
  now?: () => number;
  replyZone?: string;
}
export interface Binding {
  owner: string;
  sender: string;
  bot: string;
  generation: number;
  since: number;
  cursor: string;
  recovering: number;
  blocked: number;
  checked: number;
}
const schema = `
CREATE TABLE IF NOT EXISTS personal_metadata (version INTEGER PRIMARY KEY CHECK(version=1));
INSERT OR IGNORE INTO personal_metadata VALUES(1);
CREATE TABLE IF NOT EXISTS personal_owners (
 owner TEXT PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 0, latest INTEGER NOT NULL DEFAULT 0,
 stopped INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS personal_bindings (
 owner TEXT PRIMARY KEY, sender TEXT NOT NULL, bot TEXT NOT NULL UNIQUE,
 generation INTEGER NOT NULL, since INTEGER NOT NULL, cursor TEXT NOT NULL DEFAULT '',
 recovering INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0, checked INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS personal_messages (
 owner TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, source TEXT NOT NULL,
 role TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL, version INTEGER NOT NULL,
 kind TEXT NOT NULL, replyTo TEXT, eventKey TEXT NOT NULL, fingerprint TEXT NOT NULL,
 PRIMARY KEY(owner, seq), UNIQUE(owner,id), UNIQUE(owner,eventKey));
CREATE TABLE IF NOT EXISTS personal_inbox (
 owner TEXT NOT NULL, seq INTEGER NOT NULL, status TEXT NOT NULL, actionable INTEGER NOT NULL,
 reason TEXT, originalRef TEXT, generation INTEGER, PRIMARY KEY(owner,seq),
 FOREIGN KEY(owner,seq) REFERENCES personal_messages(owner,seq));
CREATE TABLE IF NOT EXISTS personal_versions (
 owner TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, revision INTEGER NOT NULL,
 PRIMARY KEY(owner,kind,name));
CREATE TABLE IF NOT EXISTS personal_actions (
 owner TEXT NOT NULL, id TEXT NOT NULL, source TEXT NOT NULL, step TEXT NOT NULL, seq INTEGER NOT NULL,
 target TEXT NOT NULL, object TEXT NOT NULL, version INTEGER NOT NULL, mandate TEXT NOT NULL,
 revision INTEGER NOT NULL, state TEXT NOT NULL, stopped INTEGER NOT NULL DEFAULT 0,
 started INTEGER, receipt TEXT, PRIMARY KEY(owner,id), UNIQUE(owner,source,step));
CREATE TABLE IF NOT EXISTS personal_delivery (
 owner TEXT NOT NULL, generation INTEGER NOT NULL, message TEXT NOT NULL,
 seq INTEGER NOT NULL, part INTEGER NOT NULL, body TEXT NOT NULL,
 state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, serverId TEXT,
 seen INTEGER NOT NULL DEFAULT 0, started INTEGER,
 PRIMARY KEY(owner,generation,message,part), UNIQUE(owner,generation,serverId));
CREATE TABLE IF NOT EXISTS personal_pairs (
 token TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS personal_devices (
 token TEXT PRIMARY KEY, device TEXT NOT NULL UNIQUE, owner TEXT NOT NULL,
 generation INTEGER NOT NULL, progress INTEGER NOT NULL DEFAULT 0, synced INTEGER);
CREATE INDEX IF NOT EXISTS personal_waiting ON personal_inbox(owner,status,seq);
CREATE INDEX IF NOT EXISTS personal_ready ON personal_delivery(owner,generation,state,seq,part);
`;

type ChangeScope = "general" | "opening";
type StoreListener = (owner: string, scope: ChangeScope) => void;

/** One local writer. No provider or model is called while write() holds a transaction. */
export class PersonalStore {
  readonly db: DatabaseSync;
  readonly now: () => number;
  readonly replyWindow: ReplyWindow;
  private closed = false;
  private writing = false;
  private listeners = new Set<StoreListener>();
  private changed = new Map<string, ChangeScope>();

  constructor(options: StoreOptions) {
    this.now = options.now ?? Date.now;
    this.replyWindow = new ReplyWindow(this, options.replyZone ?? "UTC");
    if (!options.path) throw Error("explicit personal database path required");
    if (options.path !== ":memory:") {
      const stat = lstatSync(options.path, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error("unsafe database path");
    }
    this.db = new DatabaseSync(options.path);
    try {
      this.db.exec(
        "PRAGMA foreign_keys=ON; PRAGMA locking_mode=EXCLUSIVE; PRAGMA secure_delete=ON; BEGIN EXCLUSIVE",
      );
      const used = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get();
      if (
        used &&
        (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='personal_metadata'").get() ||
          this.db.prepare("SELECT version FROM personal_metadata").get()?.version !== 1)
      ) {
        throw Error("not a compatible personal database");
      }
      options.checkProfile?.(this.db, !!used);
      if (options.path !== ":memory:") chmodSync(options.path, 0o600);
      this.db.exec(schema);
      this.db.exec(`UPDATE personal_actions SET state='unknown' WHERE state='submitting';
        UPDATE personal_delivery SET state='unknown' WHERE state='submitting';
        UPDATE personal_bindings SET recovering=1;
        UPDATE personal_inbox SET status='pending',actionable=0,reason=COALESCE(reason,'recovered')
        WHERE status IN ('pending','processing'); COMMIT`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  ensure(owner: string) {
    this.db.prepare("INSERT OR IGNORE INTO personal_owners(owner) VALUES(?)").run(key(owner));
  }
  head(owner: string) {
    const row = this.db.prepare("SELECT * FROM personal_owners WHERE owner=?").get(owner);
    if (!row) throw Error("unknown owner");
    return row as {
      owner: string;
      seq: number;
      latest: number;
      stopped: number;
      generation: number;
    };
  }
  binding(owner: string) {
    return this.db.prepare("SELECT * FROM personal_bindings WHERE owner=?").get(owner) as unknown as
      | Binding
      | undefined;
  }
  changedFor(owner: string, scope: ChangeScope = "general") {
    // A separate owner turn in the same commit still deserves its ordinary wake.
    if (this.changed.get(owner) !== "general") this.changed.set(owner, scope);
  }
  subscribe(listener: StoreListener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  write<T>(fn: () => T): T {
    if (this.writing) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.writing = true;
    let value: T;
    try {
      value = fn();
      if (value instanceof Promise) throw Error("asynchronous transaction");
      this.db.exec("COMMIT");
    } catch (error) {
      this.changed.clear();
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.writing = false;
    }
    const owners = [...this.changed];
    this.changed.clear();
    for (const [owner, scope] of owners)
      for (const listener of this.listeners) {
        try {
          listener(owner, scope);
        } catch {
          /* A disconnected subscriber cannot undo a commit. */
        }
      }
    return value;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    this.db.close();
  }
}
