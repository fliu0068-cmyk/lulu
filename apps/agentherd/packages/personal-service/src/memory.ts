import { bounded } from "./bounded.ts";
import {
  type Evidence,
  type PublicQuestion,
  validEvidence,
  validLabel,
} from "./interest-evidence.ts";
import type { Interests } from "./interests.ts";
import { MemoryFacts, type MemoryProposal } from "./memory-facts.ts";
import { ownerSource } from "./owner-source.ts";
import { day, minute } from "./presence.ts";
import type { PersonalStore } from "./store.ts";
import type { Timeline } from "./timeline.ts";
import type { Message } from "./types.ts";

export interface MemoryExtraction {
  facts?: readonly MemoryProposal[];
  interests?: readonly Evidence[];
}
export type MemoryExtractor = (
  source: Readonly<Message>,
  signal: AbortSignal,
) => Promise<MemoryExtraction>;
export interface MemoryOptions {
  extract?: MemoryExtractor;
  revision?: string;
  timeoutMs?: number;
  /** Rechecked before the model and before committing its proposals. */
  available?: (owner: string) => boolean;
  /** The host may narrow extraction to approved originals. */
  permitted?: (source: Readonly<Message>) => boolean;
  /** Independent local check. Model output alone cannot disclose a private subject. */
  publicTerms?: (source: Readonly<Message>, question: Readonly<PublicQuestion>) => boolean;
}
const schema = `
CREATE TABLE IF NOT EXISTS personal_memory_jobs (
  owner TEXT NOT NULL, seq INTEGER NOT NULL, version INTEGER NOT NULL, revision TEXT NOT NULL,
  state TEXT NOT NULL, started INTEGER, ended INTEGER, reason TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(owner,seq), FOREIGN KEY(owner,seq) REFERENCES personal_messages(owner,seq));`;

export class OwnerMemory extends MemoryFacts {
  private readonly options: MemoryOptions;
  private readonly interests?: Interests;
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly active = new Map<string, AbortController>();
  private readonly requested = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setInterval>>();
  private closed = false;
  constructor(
    store: PersonalStore,
    timeline: Timeline,
    options: MemoryOptions = {},
    interests?: Interests,
  ) {
    super(store, timeline);
    if (
      (interests && interests.store !== store) ||
      (options.revision !== undefined && !validLabel(options.revision)) ||
      (options.timeoutMs !== undefined &&
        (!Number.isSafeInteger(options.timeoutMs) ||
          options.timeoutMs < 1 ||
          options.timeoutMs > 60_000))
    )
      throw Error("invalid memory configuration");
    this.options = options;
    this.interests = interests;
    store.db.exec(schema);
  }

  /** Queue only the selected, committed answer. No raw timeline scan can opt an
   * offline-only turn, historical import or missed instruction into model access. */
  enqueue(m: Message) {
    if (!this.options.extract || this.closed) return;
    const proof = ownerSource(this.timeline, m.owner, m.id);
    if (
      !proof ||
      proof.seq !== m.seq ||
      proof.version !== m.version ||
      this.store.head(m.owner).latest !== m.seq ||
      !this.store.db
        .prepare(`SELECT 1 FROM personal_messages WHERE owner=? AND role='assistant'
        AND source='service' AND kind='chat' AND replyTo=? AND seq>?`)
        .get(m.owner, m.id, m.seq)
    )
      return;
    this.store.db
      .prepare(`INSERT OR IGNORE INTO personal_memory_jobs(owner,seq,version,revision,state)
      VALUES(?,?,?,?,'pending')`)
      .run(m.owner, m.seq, m.version, this.options.revision ?? "1");
  }

  status(owner: string) {
    const { db } = this.store;
    const progress = db
      .prepare(`SELECT
      COALESCE(MAX(CASE WHEN seq<COALESCE((SELECT MIN(seq) FROM personal_memory_jobs
        WHERE owner=? AND state NOT IN ('done','discarded')),9223372036854775807) THEN seq END),0) AS through,
      COUNT(*) AS queued, COUNT(*) FILTER(WHERE state NOT IN ('done','discarded')) AS pending
      FROM personal_memory_jobs WHERE owner=?`)
      .get(owner, owner);
    const last = db
      .prepare(`SELECT seq,version,revision,state,attempts,started,ended,reason FROM personal_memory_jobs
      WHERE owner=? ORDER BY seq DESC LIMIT 1`)
      .get(owner);
    const gap = db
      .prepare(`SELECT seq,reason FROM personal_memory_jobs WHERE owner=?
      AND state NOT IN ('done','discarded') ORDER BY seq LIMIT 1`)
      .get(owner);
    return {
      through: Number(progress?.through),
      queued: Number(progress?.queued),
      pending: Number(progress?.pending),
      last,
      gap,
    };
  }

  private ready(owner: string) {
    const binding = this.store.binding(owner);
    if (
      this.closed ||
      binding?.blocked ||
      binding?.recovering ||
      this.store.db
        .prepare(`SELECT 1 FROM personal_inbox
      WHERE owner=? AND status IN ('held','pending','processing') LIMIT 1`)
        .get(owner)
    )
      return false;
    try {
      return !this.options.available || this.options.available(owner) === true;
    } catch {
      return false;
    }
  }

  private allowed(m: Message) {
    if (
      m.at + 14 * day <= this.store.now() ||
      m.seq <= this.store.head(m.owner).stopped ||
      !this.visible([m]).length
    )
      return false;
    try {
      return !this.options.permitted || this.options.permitted(Object.freeze(m)) === true;
    } catch {
      return false;
    }
  }

  private async pass(owner: string) {
    if (!this.ready(owner)) return;
    this.rebuild(owner);
    const { db, now } = this.store;
    const extract = this.options.extract;
    if (!extract) return;
    const rows = db
      .prepare(`SELECT seq,version FROM personal_memory_jobs
      WHERE owner=? AND state NOT IN ('done','discarded') ORDER BY seq LIMIT 32`)
      .all(owner);
    for (const row of rows) {
      if (!this.ready(owner)) return;
      const seq = Number(row.seq);
      const finish = (state: string, reason?: string) => {
        if (!this.closed && db.isOpen)
          db.prepare(
            "UPDATE personal_memory_jobs SET state=?,ended=?,reason=? WHERE owner=? AND seq=?",
          ).run(state, now(), reason ?? null, owner, seq);
      };
      const m = this.timeline.at(owner, seq);
      if (
        !m ||
        !ownerSource(this.timeline, owner, m.id) ||
        m.version !== row.version ||
        !this.allowed(m)
      ) {
        finish("discarded", "inactive");
        continue;
      }
      const boundary = this.store.head(owner).latest;
      const abort = new AbortController();
      this.active.set(owner, abort);
      const deadline = AbortSignal.timeout(this.options.timeoutMs ?? 10_000);
      const signal = AbortSignal.any([deadline, abort.signal]);
      const unwatch = this.store.subscribe((changed) => {
        if (
          changed === owner &&
          (!this.ready(owner) ||
            this.store.head(owner).latest !== boundary ||
            ownerSource(this.timeline, owner, m.id)?.version !== m.version)
        )
          abort.abort();
      });
      try {
        db.prepare(`UPDATE personal_memory_jobs SET state='running',revision=?,started=?,ended=NULL,
          attempts=attempts+1,reason=NULL WHERE owner=? AND seq=?`).run(
          this.options.revision ?? "1",
          now(),
          owner,
          seq,
        );
        const result = await bounded((s) => extract(Object.freeze(m), s), signal);
        if (
          !this.ready(owner) ||
          this.store.head(owner).latest !== boundary ||
          !this.allowed(m) ||
          ownerSource(this.timeline, owner, m.id)?.version !== m.version
        ) {
          finish("discarded", "superseded");
          continue;
        }
        const { facts = [], interests = [] } = result;
        if (
          !Array.isArray(facts) ||
          !Array.isArray(interests) ||
          facts.length + interests.length > 12
        )
          throw Error("invalid extraction");
        const admitted: Evidence[] = [];
        for (const item of interests) {
          if (
            item?.kind === "watch" ||
            item?.filters !== undefined ||
            !validEvidence(m, item) ||
            item.reported !== false ||
            (item.tense !== "current" && item.tense !== "future")
          )
            continue;
          const decision: Evidence = { ...item };
          if (item.kind === "practice" || item.kind === "candidate") {
            decision.suggestedUntil = item.until;
            delete decision.until;
          }
          if (item.question) {
            const question = Object.freeze({
              subject: item.question.subject,
              ...(item.question.publication ? { publication: true as const } : {}),
              fields: Object.freeze([...item.question.fields]),
            });
            if (this.options.publicTerms?.(m, question) !== true) {
              decision.kind = "candidate";
              decision.reviewed = false;
              delete decision.question;
            } else decision.question = question;
          }
          admitted.push(decision);
        }
        signal.throwIfAborted();
        this.store.write(() => {
          for (const proposal of facts) this.suggest(m, proposal);
          for (const decision of admitted) this.interests?.record(owner, m.id, decision);
          finish("done");
        });
      } catch {
        if (this.closed) return;
        if (this.store.head(owner).latest !== boundary || !ownerSource(this.timeline, owner, m.id))
          finish("discarded", "superseded");
        else
          finish(
            "failed",
            deadline.aborted ? "timeout" : abort.signal.aborted ? "interrupted" : "unavailable",
          );
        return;
      } finally {
        unwatch();
        this.active.delete(owner);
      }
    }
  }

  /** One coalesced pass. A failure waits for a later explicit wake, never a tight retry. */
  schedule(owner: string) {
    if (this.closed) return;
    this.requested.add(owner);
    if (this.jobs.has(owner)) return;
    const done = Promise.resolve()
      .then(async () => {
        while (!this.closed && this.requested.delete(owner)) await this.pass(owner);
      })
      .catch(() => {})
      .finally(() => {
        this.jobs.delete(owner);
        if (this.requested.has(owner)) this.schedule(owner);
      });
    this.jobs.set(owner, done);
  }
  async settled(owner: string) {
    while (this.jobs.has(owner)) await this.jobs.get(owner);
  }
  async maintain(owner: string) {
    this.schedule(owner);
    await this.settled(owner);
    return this.status(owner);
  }

  /** Optional periodic maintenance. Opening a database never starts a timer or a request. */
  start(owner: string) {
    if (this.closed || this.timers.has(owner)) throw Error("maintenance unavailable");
    this.store.head(owner);
    const timer = setInterval(() => this.schedule(owner), 60 * minute).unref();
    this.timers.set(owner, timer);
    return () => {
      clearInterval(timer);
      if (this.timers.get(owner) === timer) this.timers.delete(owner);
    };
  }
  close() {
    this.closed = true;
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
    for (const work of this.active.values()) work.abort();
    this.requested.clear();
  }
}
