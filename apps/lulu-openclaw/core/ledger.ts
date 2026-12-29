import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  admissible, calendar, checkedPersona, day, digest, labelKey, time, validChanges,
} from "./policy.ts";
import type {
  Attempt, Change, InitiativeOptions, Interest, Kind, LastOpening, Opening, Persona, Policy,
  Receipt, Turn, TurnResult,
} from "./types.ts";

const schema = `
CREATE TABLE profile (
  id INTEGER PRIMARY KEY CHECK(id = 1), scope TEXT NOT NULL, persona TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0, socialDue INTEGER NOT NULL DEFAULT 0,
  lease TEXT, leaseUntil INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE turns (
  seq INTEGER PRIMARY KEY, tag TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
  at INTEGER NOT NULL, pending INTEGER NOT NULL
);
CREATE INDEX pending_input ON turns(pending);
CREATE INDEX latest_input ON turns(at);
CREATE TABLE interests (
  key TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL,
  dueAt INTEGER NOT NULL, until INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE INDEX next_topic ON interests(state, dueAt);
CREATE TABLE marks (
  key TEXT PRIMARY KEY, at INTEGER NOT NULL, seq INTEGER NOT NULL, erased INTEGER NOT NULL
);
CREATE TABLE attempts (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, at INTEGER NOT NULL,
  localDay TEXT NOT NULL, receipt TEXT NOT NULL
);
CREATE INDEX daily_openings ON attempts(localDay);
CREATE INDEX recent_openings ON attempts(at);
CREATE TABLE last_opening (
  id INTEGER PRIMARY KEY CHECK(id = 1), topic TEXT, body TEXT NOT NULL
);
CREATE TABLE classified (seq INTEGER PRIMARY KEY REFERENCES turns(seq), body TEXT NOT NULL);
PRAGMA user_version = 2;`;

// Retain only an opaque target for controls. A delayed classification
// never needs the original command text or an account identifier.
interface BoundChange {
  action: Change["action"];
  key: string;
  previous: string;
  grant?: Pick<Change, "topic" | "excerpt" | "dueAt" | "until">;
}

function bind({ action, topic, previous, excerpt, dueAt, until }: Change): BoundChange {
  const key = labelKey(topic);
  const item: BoundChange = { action, key, previous: previous === undefined ? key : labelKey(previous) };
  if (action === "watch" || action === "followup" || action === "correct") {
    item.grant = { topic, excerpt };
    if (dueAt !== undefined) item.grant.dueAt = dueAt;
    if (until !== undefined) item.grant.until = until;
  }
  return item;
}

export interface Work {
  kind: Kind;
  key: string | null;
  interest: Interest | undefined;
  token: string;
  revision: number;
  date: string;
}

function database(file: string) {
  if (file !== ":memory:") {
    if (!file || file.startsWith("file:")) throw Error("Expected a local initiative file");
    const fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_CREAT, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
        throw Error("Use a private, unshared initiative file");
      }
    } finally { closeSync(fd); }
  }
  return new DatabaseSync(file, { timeout: 500, enableDoubleQuotedStringLiterals: false });
}

function readInterest(row?: Record<string, unknown>): Interest | undefined {
  if (!row) return;
  const stored = JSON.parse(String(row.body)) as Interest;
  return { ...stored, dueAt: Number(row.dueAt), state: row.state as Interest["state"] };
}

export class Ledger {
  readonly db: DatabaseSync;
  readonly owner: string;
  readonly sessionKey: string;
  readonly scope: string;
  readonly policy: Readonly<Policy>;
  readonly calendar: ReturnType<typeof calendar>;
  private readonly clock: () => number;

  constructor(options: InitiativeOptions, policy: Readonly<Policy>) {
    this.policy = policy;
    this.calendar = calendar(policy);
    this.clock = options.now ?? Date.now;
    if (!options.owner?.trim() || !options.sessionKey?.trim()) throw Error("Missing initiative scope");
    this.owner = options.owner;
    this.sessionKey = options.sessionKey;
    this.scope = digest("lulu-initiative-v1", this.owner, this.sessionKey);
    const db = database(options.file);
    this.db = db;
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON;");
      this.write(() => {
        const version = db.prepare("PRAGMA user_version").get()?.user_version;
        if (version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
          db.exec(schema);
          const initial: Persona = { mood: "curious", interests: [], reflection: "" };
          db.prepare("INSERT INTO profile(id,scope,persona) VALUES(1,?,?)")
            .run(this.scope, JSON.stringify(initial));
        } else if ((version !== 1 && version !== 2) ||
            db.prepare("SELECT scope FROM profile WHERE id=1").get()?.scope !== this.scope) {
          throw Error("Wrong initiative profile or schema");
        } else if (version === 1) {
          db.exec(`CREATE TABLE classified (seq INTEGER PRIMARY KEY REFERENCES turns(seq), body TEXT NOT NULL);
            PRAGMA user_version = 2;`);
        }
      });
    } catch (error) {
      db.close();
      throw error;
    }
  }

  now() {
    const now = this.clock();
    if (!time(now)) throw Error("Invalid initiative time");
    return now;
  }

  write<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private invalidate() {
    this.db.exec("UPDATE profile SET revision=revision+1, lease=NULL, leaseUntil=0");
  }

  pending() {
    return Number(this.db.prepare("SELECT count(*) AS n FROM turns WHERE pending=1").get()?.n);
  }

  persona(): Persona {
    return JSON.parse(String(this.db.prepare("SELECT persona FROM profile").get()?.persona)) as Persona;
  }

  setPersona(patch: Partial<Persona>) {
    return this.write(() => {
      const next = checkedPersona({ ...this.persona(), ...patch });
      this.db.prepare("UPDATE profile SET persona=?").run(JSON.stringify(next));
      this.invalidate();
      return next;
    });
  }

  list(): Interest[] {
    const now = this.now();
    // Do not reintroduce a withdrawn label into a later classification
    // prompt while an older, still-unclassified turn blocks the queue.
    return this.db.prepare(`SELECT body,dueAt,state FROM interests WHERE key NOT IN (
        SELECT json_extract(value,'$.key') FROM classified,json_each(classified.body)
        WHERE json_extract(value,'$.action')='forget'
      ) ORDER BY dueAt,key`).all().map((row) => {
      const item = readInterest(row)!;
      if (item.until <= now && (item.state === "active" || item.state === "paused")) item.state = "expired";
      return item;
    });
  }

  private get(key: string) {
    return readInterest(this.db.prepare("SELECT body,dueAt,state FROM interests WHERE key=?").get(key));
  }

  private put(key: string, item: Interest) {
    this.db.prepare(`INSERT OR REPLACE INTO interests(key,kind,state,dueAt,until,body)
      VALUES(?,?,?,?,?,?)`).run(key, item.kind, item.state, item.dueAt, item.until, JSON.stringify(item));
  }

  // Admission and classification are separate transactions. Every unresolved
  // turn owns its own barrier. An unrelated successful answer releases none.
  observe(turn: Turn, changes: readonly Change[] | undefined, admit: boolean): TurnResult {
    if (!admissible(turn, this.owner, this.sessionKey, this.now())) return "ignored";
    const tag = digest(this.scope, turn.id);
    const fingerprint = digest(this.scope, turn.text);
    const result = this.write(() => {
      const seen = this.db.prepare("SELECT fingerprint,pending,at FROM turns WHERE tag=?").get(tag);
      if (seen) {
        if (seen.fingerprint !== fingerprint) return "invalid";
        // A transport replay can have a new local observation time. It
        // cannot release the pending original or refresh an expired watch.
        if (seen.pending !== 1 || (admit && turn.at !== seen.at)) return "duplicate";
        return turn.at === seen.at ? "pending" : "invalid";
      }
      if (!admit) return "ignored";
      this.db.prepare("INSERT INTO turns(tag,fingerprint,at,pending) VALUES(?,?,?,1)")
        .run(tag, fingerprint, turn.at);
      this.invalidate();
      return "pending";
    });
    if (result !== "pending" || changes === undefined) return result;
    if (!validChanges(turn, changes)) return "invalid";
    return this.write(() => {
      const row = this.db.prepare("SELECT seq FROM turns WHERE tag=? AND pending=1").get(tag);
      if (!row) return "duplicate";
      const seq = Number(row.seq);
      const bound = changes.map(bind);
      if (bound.length) {
        this.db.prepare("INSERT INTO classified(seq,body) VALUES(?,?)").run(seq, JSON.stringify(bound));
        for (const item of bound) {
          if (["correct", "forget", "pause", "stop"].includes(item.action)) {
            this.db.prepare("DELETE FROM last_opening WHERE topic=?").run(item.previous);
          }
        }
      }
      this.db.prepare("UPDATE turns SET pending=0 WHERE tag=?").run(tag);
      this.invalidate();
      return this.drain(seq, bound);
    });
  }

  // A faster later classification must not overtake an earlier stop or
  // rename. The queue and the interest mutation commit together, so a
  // restart cannot lose a classified control or release the wrong barrier.
  private drain(seq: number, current: BoundChange[]): TurnResult {
    const ready = this.db.prepare(`SELECT t.seq,t.at,t.tag,c.body FROM classified AS c
      JOIN turns AS t ON t.seq=c.seq
      WHERE c.seq < COALESCE((SELECT min(seq) FROM turns WHERE pending=1),9223372036854775807)
      ORDER BY c.seq`).all();
    let result: TurnResult = current.length ? "queued" : "applied";
    const targets = new Set(current.map((c) => c.key));
    for (const row of ready) {
      const index = Number(row.seq);
      if (index === seq) result = "applied";
      for (const item of JSON.parse(String(row.body)) as BoundChange[]) {
        const applied = this.change(Number(row.at), String(row.tag), index, item);
        if (!applied && index === seq) result = "stale";
        if (applied && index > seq && (targets.has(item.key) || targets.has(item.previous))) {
          result = "stale";
        }
      }
      this.db.prepare("DELETE FROM classified WHERE seq=?").run(index);
    }
    return result;
  }

  private change(at: number, source: string, seq: number, change: BoundChange): boolean {
    const { key, previous } = change;
    const restrictive = ["pause", "stop", "forget"].includes(change.action);
    for (const target of new Set([previous, key])) {
      const mark = this.db.prepare("SELECT at,seq,erased FROM marks WHERE key=?").get(target);
      if (!mark) continue;
      const previousBarrier = !restrictive && mark.erased === 1 && change.action !== "resume";
      if (Number(mark.at) > at ||
          (mark.at === at && (Number(mark.seq) >= seq || previousBarrier))) return false;
    }
    const old = this.get(previous);
    const action = change.action;
    if (action === "correct" && (!old || old.state !== "active" || (key !== previous && this.get(key)))) {
      return false;
    }
    if (["watch", "followup"].includes(action) && old &&
        (old.state === "paused" || old.state === "stopped")) return false;

    const mark = (target: string, erased: boolean) => {
      this.db.prepare("INSERT OR REPLACE INTO marks(key,at,seq,erased) VALUES(?,?,?,?)")
        .run(target, at, seq, Number(erased));
      this.db.prepare("DELETE FROM last_opening WHERE topic=?").run(target);
    };
    if (action === "forget" || key !== previous) {
      this.db.prepare("DELETE FROM interests WHERE key=?").run(previous);
      mark(previous, true);
      if (action === "forget") return true;
    }
    if (change.grant) {
      const grant = change.grant;
      const kind = action === "correct" ? old!.kind : action === "watch" ? "update" : "followup";
      const until = grant.until ?? at + (kind === "followup" ? 3 : 14) * day;
      this.put(key, {
        kind, topic: grant.topic, state: "active", at, revision: seq,
        source, excerpt: grant.excerpt, dueAt: grant.dueAt ?? at, until,
      });
    } else if (old) {
      if (action === "resume" && (old.until <= at || !["paused", "stopped"].includes(old.state))) {
        return false;
      }
      const state = action === "resume" ? "active" :
        action === "stop" || old.state === "stopped" ? "stopped" : "paused";
      this.put(key, { ...old, state, revision: seq });
    } else if (action === "resume") return false;
    mark(key, action === "stop" || action === "pause");
    return true;
  }

  private available(now: number) {
    const rule = this.policy;
    const { quiet, date } = this.calendar(now);
    if (quiet || !rule.dailyLimit || this.pending()) return false;
    const at = this.db.prepare("SELECT max(at) AS last FROM turns").get()?.last;
    if (at == null || now < Number(at) + rule.idleMs) return false;
    if (this.db.prepare("SELECT 1 FROM attempts WHERE at>? LIMIT 1").get(now - rule.cooldownMs)) return false;
    return Number(this.db.prepare("SELECT count(*) AS n FROM attempts WHERE localDay=?").get(date)?.n)
      < rule.dailyLimit;
  }

  reserve(): Work | "idle" | "deferred" {
    return this.write(() => {
      const now = this.now();
      const p = this.policy;
      const profile = this.db.prepare("SELECT revision,socialDue,leaseUntil FROM profile").get()!;
      if (Number(profile.leaseUntil) > now || !this.available(now)) return "deferred";
      const row = this.db.prepare(`SELECT key,body,dueAt,state FROM interests WHERE state='active'
        AND until>? AND dueAt<=? AND ((kind='update' AND ?=1) OR (kind='followup' AND ?=1))
        ORDER BY dueAt,key LIMIT 1`).get(now, now, Number(p.updates), Number(p.followups));
      const interest = readInterest(row);
      const key = row ? String(row.key) : null;
      const kind = interest?.kind ?? "social";
      const { date } = this.calendar(now);
      if (!interest && (!p.social || Number(profile.socialDue) > now ||
          this.db.prepare("SELECT 1 FROM attempts WHERE kind='social' AND (at>? OR localDay=?) LIMIT 1")
            .get(now - p.socialCooldownMs, date))) return "idle";
      const token = randomUUID();
      this.db.prepare("UPDATE profile SET lease=?, leaseUntil=?").run(token, now + p.timeoutMs);
      return { kind, key, interest, token, revision: Number(profile.revision), date };
    });
  }

  current(work: Work) {
    const now = this.now();
    return !!this.db.prepare(`SELECT 1 FROM profile WHERE lease=? AND revision=? AND leaseUntil>?`)
      .get(work.token, work.revision, now) && (!work.interest || now < work.interest.until) &&
      work.date === this.calendar(now).date && this.available(now);
  }

  release(work: Work) {
    this.db.prepare("UPDATE profile SET lease=NULL,leaseUntil=0 WHERE lease=?").run(work.token);
  }

  schedule(work: Work, dueAt: number, resolve = false) {
    return this.write(() => {
      if (!this.current(work)) return false;
      if (work.key === null) {
        this.db.prepare("UPDATE profile SET socialDue=?").run(dueAt);
      } else {
        this.db.prepare("UPDATE interests SET dueAt=?,state=? WHERE key=?")
          .run(dueAt, resolve ? "resolved" : "active", work.key);
      }
      return true;
    });
  }

  seen(id: string) {
    return !!this.db.prepare("SELECT 1 FROM attempts WHERE id=?").get(id);
  }

  // Claim before any external call. A crash in that call leaves a durable
  // unknown receipt. Neither a retry nor an edited draft can claim this id.
  claim(work: Work, opening: Opening) {
    return this.write(() => {
      if (!this.current(work) || this.seen(opening.id)) return false;
      this.db.prepare(`INSERT INTO attempts(id,kind,at,localDay,receipt) VALUES(?,?,?,?,'unknown')`)
        .run(opening.id, opening.kind, this.now(), work.date);
      if (work.kind === "followup") {
        this.db.prepare("UPDATE interests SET state='resolved' WHERE key=?").run(work.key);
      }
      return true;
    });
  }

  record(work: Work, opening: Opening, receipt: Receipt) {
    this.write(() => {
      this.db.prepare("UPDATE attempts SET receipt=? WHERE id=?").run(receipt, opening.id);
      if (receipt !== "accepted" ||
          !this.db.prepare("SELECT 1 FROM profile WHERE lease=? AND revision=?").get(work.token, work.revision)) return;
      const { id, text, kind } = opening;
      const last: LastOpening = { id, text, kind, at: this.now() };
      this.db.prepare("INSERT OR REPLACE INTO last_opening(id,topic,body) VALUES(1,?,?)")
        .run(work.key, JSON.stringify(last));
    });
  }

  lastOpening(): LastOpening | undefined {
    const row = this.db.prepare("SELECT body FROM last_opening").get();
    return row ? JSON.parse(String(row.body)) as LastOpening : undefined;
  }

  receipts(): Attempt[] {
    return this.db.prepare("SELECT id,at,kind,receipt FROM attempts ORDER BY rowid DESC LIMIT 64")
      .all().map((row) => ({ id: String(row.id), at: Number(row.at),
        kind: row.kind as Kind, receipt: row.receipt as Receipt }));
  }
}
