import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { stopReminders } from "./reminders.ts";
import { clean, key, type PersonalStore } from "./store.ts";

export type PendingImpact = "unrelated" | "uncertain" | { stop: string };
export type Proposal = {
  source: string;
  step: string;
  target: string;
  object: string;
  version: number;
  mandate: string;
  revision: number;
};
export type Outcome = { state: "accepted" | "rejected" | "unknown"; receipt?: string };
export type Action = Proposal & {
  owner: string;
  id: string;
  state: "ready" | "submitting" | "cancelled" | Outcome["state"];
  stopped: boolean;
  started: number | null;
  receipt: string | null;
  seq: number;
};
type Provider = (step: Readonly<Action>, signal: AbortSignal) => Promise<Outcome>;

function rowAction(row: Record<string, unknown>) {
  return { ...row, stopped: !!row.stopped } as Action;
}

export function installMailHoldOrder(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS personal_mail_hold_order (
    owner TEXT NOT NULL,id TEXT NOT NULL,seq INTEGER NOT NULL,position INTEGER NOT NULL,
    PRIMARY KEY(owner,id,seq),UNIQUE(owner,seq,position),
    FOREIGN KEY(owner,id,seq) REFERENCES personal_action_holds(owner,id,seq) ON DELETE CASCADE)`);
}

export class Actions {
  readonly store: PersonalStore;
  private closing = false;
  private running = new Map<string, { owner: string; controller: AbortController }>();
  constructor(store: PersonalStore) {
    this.store = store;
    store.db.exec(`CREATE TABLE IF NOT EXISTS personal_action_holds (
        owner TEXT NOT NULL,id TEXT NOT NULL,seq INTEGER NOT NULL,
        PRIMARY KEY(owner,id,seq),FOREIGN KEY(owner,id) REFERENCES personal_actions(owner,id))`);
  }
  list(owner: string) {
    return this.store.db
      .prepare("SELECT * FROM personal_actions WHERE owner=? ORDER BY rowid")
      .all(owner)
      .map(rowAction);
  }
  get(owner: string, id: string) {
    const row = this.store.db
      .prepare("SELECT * FROM personal_actions WHERE owner=? AND id=?")
      .get(owner, id);
    if (!row) throw Error("unknown action");
    return rowAction(row);
  }

  /** The owner has changed the document or the mandate. A stale snapshot cannot roll it back. */
  advance(owner: string, kind: "object" | "mandate", name: string, revision: number) {
    if (!Number.isSafeInteger(revision) || revision < 1) throw Error("invalid revision");
    this.store.write(() => {
      this.store.db
        .prepare(`INSERT INTO personal_versions VALUES(?,?,?,?)
        ON CONFLICT(owner,kind,name) DO UPDATE SET revision=excluded.revision WHERE revision<excluded.revision`)
        .run(owner, kind, key(name), revision);
      const stale = kind === "object" ? "object=? AND version<?" : "mandate=? AND revision<?";
      this.store.db
        .prepare(
          `UPDATE personal_actions SET state='cancelled' WHERE owner=? AND state='ready' AND ${stale}`,
        )
        .run(owner, name, revision);
    });
  }
  private current(owner: string, p: Proposal) {
    const { db } = this.store;
    const match = db.prepare(
      "SELECT 1 FROM personal_versions WHERE owner=? AND kind=? AND name=? AND revision=?",
    );
    return !!(
      match.get(owner, "object", p.object, p.version) &&
      match.get(owner, "mandate", p.mandate, p.revision)
    );
  }
  prepare(owner: string, p: Proposal) {
    return this.store.write(() => {
      const { db } = this.store;
      for (const s of [p.source, p.step, p.target, p.object, p.mandate]) key(s);
      const existing = db
        .prepare("SELECT * FROM personal_actions WHERE owner=? AND source=? AND step=?")
        .get(owner, p.source, p.step);
      if (existing) {
        for (const k of Object.keys(p) as (keyof Proposal)[])
          if (existing[k] !== p[k]) throw Error("step conflict");
        return String(existing.id);
      }
      const src = db
        .prepare(`SELECT i.seq FROM personal_inbox i JOIN personal_messages m USING(owner,seq)
        WHERE m.owner=? AND m.id=? AND m.role='owner' AND m.kind!='deleted' AND i.actionable=1 AND i.status='resolved'`)
        .get(owner, p.source);
      if (!src || Number(src.seq) <= this.store.head(owner).stopped)
        throw Error("inactive owner request");
      for (const [kind, name, revision] of [
        ["object", p.object, p.version],
        ["mandate", p.mandate, p.revision],
      ] as const) {
        if (!Number.isSafeInteger(revision) || revision < 1) throw Error("invalid revision");
        db.prepare("INSERT OR IGNORE INTO personal_versions VALUES(?,?,?,?)").run(
          owner,
          kind,
          name,
          revision,
        );
      }
      if (!this.current(owner, p)) throw Error("stale step");
      const id = randomUUID();
      db.prepare(`INSERT INTO personal_actions(owner,id,source,step,seq,target,object,version,mandate,revision,state)
        VALUES(?,?,?,?,?,?,?,?,?,?,'ready')`).run(
        owner,
        id,
        p.source,
        p.step,
        src.seq,
        p.target,
        p.object,
        p.version,
        p.mandate,
        p.revision,
      );
      return id;
    });
  }

  /** Persist an owner restriction before a later message can supersede this turn. */
  holdMail(owner: string, seq: number) {
    const held = this.store.db
      .prepare(`INSERT OR IGNORE INTO personal_action_holds(owner,id,seq)
        SELECT owner,id,? FROM personal_actions
        WHERE owner=? AND seq<? AND step IN ('mail:body','mail:attachment','mail:weekly') AND state='ready'`)
      .run(seq, owner, seq);
    if (!held.changes) return;
    installMailHoldOrder(this.store.db);
    // Freeze each position in the intake transaction. Resuming or cancelling a
    // sibling must never turn the second request into the first one.
    this.store.db
      .prepare(`INSERT INTO personal_mail_hold_order(owner,id,seq,position)
        SELECT h.owner,h.id,h.seq,row_number() OVER (ORDER BY a.seq)
        FROM personal_action_holds h JOIN personal_actions a USING(owner,id)
        WHERE h.owner=? AND h.seq=? AND a.step IN ('mail:body','mail:attachment','mail:weekly')`)
      .run(owner, seq);
  }

  /** Decide about *existing* work separately from the operation requested this turn. */
  assess(owner: string, seq: number, impact: PendingImpact | undefined, resumeMailId?: string) {
    return this.store.write(() => {
      const { db } = this.store;
      const prior = this.list(owner).filter((a) => a.state === "ready" && a.seq < seq);
      if (typeof impact === "object" && !prior.some((a) => a.source === impact.stop))
        throw Error("No matching pending operation");
      if (resumeMailId && typeof impact === "object") throw Error("Conflicting prior instructions");
      let note = "";
      for (const action of prior) {
        if (
          action.id === resumeMailId &&
          ["mail:body", "mail:attachment", "mail:weekly"].includes(action.step)
        ) {
          // Only semantic uncertainty observed while this exact step was waiting can
          // be superseded. Other steps retain their own holds. Invalid sources stay held.
          db.prepare(`UPDATE personal_inbox SET status='resolved',actionable=0
            WHERE owner=? AND status='held' AND reason='meaning unresolved' AND seq<?
            AND seq IN (SELECT seq FROM personal_action_holds WHERE owner=? AND id=?)`).run(
            owner,
            seq,
            owner,
            action.id,
          );
          db.prepare("DELETE FROM personal_action_holds WHERE owner=? AND id=? AND seq<?").run(
            owner,
            action.id,
            seq,
          );
        } else if (typeof impact === "object" && impact.stop === action.source) {
          db.prepare(
            "UPDATE personal_actions SET stopped=1,state='cancelled' WHERE owner=? AND id=? AND state='ready'",
          ).run(owner, action.id);
          note = "已停止指定操作。";
        } else if (impact !== "unrelated") {
          db.prepare("INSERT OR IGNORE INTO personal_action_holds VALUES(?,?,?)").run(
            owner,
            action.id,
            seq,
          );
          note = "先前未提交的操作已暂停。";
        }
      }
      return note;
    });
  }

  pauseReason(owner: string, id?: string) {
    if (
      id &&
      this.store.db
        .prepare("SELECT 1 FROM personal_action_holds WHERE owner=? AND id=? LIMIT 1")
        .get(owner, id)
    )
      return "specific instruction unresolved";
    const binding = this.store.binding(owner);
    if (binding?.recovering) return "inbox gap";
    if (
      this.store.db
        .prepare(
          "SELECT 1 FROM personal_inbox WHERE owner=? AND status IN ('pending','processing','held') LIMIT 1",
        )
        .get(owner)
    )
      return "new input not yet understood";
    return undefined;
  }
  stop(owner: string, through: number) {
    return this.store.write(() => {
      const { db } = this.store;
      this.store.changedFor(owner);
      db.prepare("UPDATE personal_owners SET stopped=max(stopped,?) WHERE owner=?").run(
        through,
        owner,
      );
      db.prepare(`UPDATE personal_actions SET stopped=1,state=CASE WHEN state='ready' THEN 'cancelled' ELSE state END
        WHERE owner=? AND seq<=? AND state IN ('ready','submitting','accepted','unknown')`).run(
        owner,
        through,
      );
      // A claimed part may already be on the wire. Stop only the still-unclaimed
      // queue, including the rest of a split reply, before publishing the receipt.
      db.prepare(
        "UPDATE personal_delivery SET state='cancelled' WHERE owner=? AND seq<=? AND state='ready'",
      ).run(owner, through);
      db.prepare(
        "UPDATE personal_inbox SET status='stopped',actionable=0 WHERE owner=? AND seq<=? AND status IN ('held','pending','processing')",
      ).run(owner, through);
      return stopReminders(db, owner, through);
    });
  }
  abortStopped(owner: string) {
    for (const [id, r] of this.running)
      if (r.owner === owner && this.get(owner, id).stopped) r.controller.abort();
  }

  /** Shutdown cancels transport work. It is neither an owner stop nor a provider receipt. */
  quiesce() {
    this.closing = true;
    for (const { controller } of this.running.values()) controller.abort();
  }

  private record(owner: string, id: string, expected: "submitting" | "unknown", result: Outcome) {
    const proof =
      result && (result.state === "accepted" || result.state === "rejected")
        ? result.state
        : "unknown";
    const receipt =
      typeof result?.receipt === "string" && result.receipt.length <= 256
        ? clean(result.receipt)
        : null;
    this.store.write(() =>
      this.store.db
        .prepare("UPDATE personal_actions SET state=?,receipt=? WHERE owner=? AND id=? AND state=?")
        .run(proof, receipt, owner, id, expected),
    );
    return this.get(owner, id);
  }

  async submit(owner: string, id: string, send: Provider) {
    if (this.store.db.isTransaction) throw Error("Submission requires a durable claim");
    const step = this.store.write(() => {
      const current = this.get(owner, id);
      const source = this.store.db
        .prepare(`SELECT 1 FROM personal_inbox i JOIN personal_messages m USING(owner,seq)
        WHERE m.owner=? AND m.id=? AND i.status='resolved' AND i.actionable=1 AND m.kind!='deleted'`)
        .get(owner, current.source);
      if (
        this.closing ||
        !source ||
        current.state !== "ready" ||
        current.stopped ||
        this.pauseReason(owner, id) ||
        current.seq <= this.store.head(owner).stopped ||
        !this.current(owner, current)
      )
        return;
      const claimed = this.store.db
        .prepare(
          "UPDATE personal_actions SET state='submitting',started=? WHERE owner=? AND id=? AND state='ready'",
        )
        .run(this.store.now(), owner, id);
      if (claimed.changes) return this.get(owner, id);
    });
    if (!step) return this.get(owner, id);
    const controller = new AbortController();
    this.running.set(id, { owner, controller });
    let outcome: Outcome;
    try {
      outcome = await send(Object.freeze(step), controller.signal);
    } catch {
      outcome = { state: "unknown" };
    } finally {
      this.running.delete(id);
    }
    // If this transaction fails the durable claim still forbids a second provider call.
    return this.record(owner, id, "submitting", outcome);
  }
  async reconcile(owner: string, id: string, query: (step: Readonly<Action>) => Promise<Outcome>) {
    const step = this.get(owner, id);
    if (this.closing || step.state !== "unknown") return step;
    return this.record(owner, id, "unknown", await query(Object.freeze(step)));
  }
}
