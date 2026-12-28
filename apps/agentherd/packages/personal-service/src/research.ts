import { randomUUID } from "node:crypto";
import { bounded } from "./bounded.ts";
import type { Interests, Topic } from "./interests.ts";
import { day, freshness, Presence } from "./presence.ts";
import { publicGoal } from "./public-evidence.ts";
import {
  investigate,
  type PublicResearchProvider,
  type ResearchSession,
} from "./public-research.ts";
import {
  type Continuation,
  type Original,
  opening,
  originalFields,
  publicOriginal,
  queries,
  type ResearchProvider,
  rejection,
  sameOpening,
  signature,
} from "./research-source.ts";
import { digest } from "./store.ts";
import type { Message } from "./types.ts";

export type { Continuation, Original, ResearchProvider } from "./research-source.ts";
export interface Candidate {
  id: string;
  topic: string;
  version: number;
  fact: Original;
  found: number;
}
export interface ResearchOptions {
  deadline?: number;
  signal?: AbortSignal;
  offline?: boolean;
  available?: () => boolean;
}
interface Admission {
  available: (owner: string) => boolean;
  track: (owner: string, controller: AbortController) => () => void;
}
interface Run extends ResearchSession {
  check: () => boolean;
  request: <T>(
    kind: "query" | "read" | "recheck" | "decide",
    target: string,
    fn: (signal: AbortSignal) => Promise<T>,
  ) => Promise<T>;
  result: (reason: string) => void;
}
const schema = `
CREATE TABLE IF NOT EXISTS personal_research (
  owner TEXT NOT NULL,topic TEXT NOT NULL,version INTEGER NOT NULL,id TEXT NOT NULL,
  item TEXT NOT NULL,proof TEXT NOT NULL,fact TEXT NOT NULL,found INTEGER NOT NULL,
  message TEXT,checked INTEGER,invalid INTEGER DEFAULT 0,
  PRIMARY KEY(owner,id),UNIQUE(owner,message),
  FOREIGN KEY(owner,topic) REFERENCES personal_interests(owner,topic) ON DELETE CASCADE);
CREATE UNIQUE INDEX IF NOT EXISTS research_once ON personal_research(owner,proof) WHERE message IS NOT NULL;
CREATE INDEX IF NOT EXISTS research_item ON personal_research(owner,item);
CREATE TABLE IF NOT EXISTS personal_research_attempts (
  owner TEXT NOT NULL,topic TEXT NOT NULL,version INTEGER NOT NULL,id TEXT NOT NULL,
  kind TEXT NOT NULL,target TEXT NOT NULL,started INTEGER NOT NULL,ended INTEGER,result TEXT,
  PRIMARY KEY(owner,id),
  FOREIGN KEY(owner,topic) REFERENCES personal_interests(owner,topic) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS research_attempt_window ON personal_research_attempts(owner,kind,target,started);
CREATE TABLE IF NOT EXISTS personal_research_ticks (
  owner TEXT PRIMARY KEY,last INTEGER NOT NULL);`;

export class Research {
  readonly interests: Interests;
  readonly presence: Presence;
  private provider: ResearchProvider;
  private timeout: number;
  private busy = new Set<string>();
  private readonly admission?: Admission;
  constructor(
    interests: Interests,
    provider: ResearchProvider,
    timeoutMs = 60_000,
    admission?: Admission,
  ) {
    this.admission = admission;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
      throw Error("invalid research timeout");
    this.interests = interests;
    this.provider = provider;
    this.timeout = timeoutMs;
    this.presence = new Presence(interests.store, interests.zone);
    interests.store.db.exec(schema);
  }

  attempts(owner: string, topic: string) {
    return this.interests.store.db
      .prepare(`SELECT version,kind,target,started,ended,result
      FROM personal_research_attempts WHERE owner=? AND topic=? ORDER BY rowid`)
      .all(owner, topic);
  }
  private ready(t: Topic) {
    return (
      this.interests.valid(t) &&
      !this.presence.pending(t.owner) &&
      (!this.admission || this.admission.available(t.owner))
    );
  }
  private audible(t: Topic) {
    const current = this.interests.get(t.owner, t.topic);
    return !!current && current.quietDay !== this.presence.date(this.interests.store.now());
  }
  private canDecide(owner: string, target: string) {
    const { store } = this.interests;
    return !store.db
      .prepare(`SELECT 1 FROM personal_research_attempts
      WHERE owner=? AND kind='decide' AND target=? AND started>? LIMIT 1 OFFSET 3`)
      .get(owner, target, store.now() - freshness);
  }
  /** Share the same owner, timeout and cancellation checks with the opt-in scheduler. */
  session<T>(
    t: Topic,
    task: string,
    options: ResearchOptions,
    work: (session: ResearchSession) => Promise<T>,
  ) {
    return this.withRun(t, task, options, work);
  }
  private async withRun<T>(
    t: Topic,
    task: string,
    options: ResearchOptions,
    fn: (run: Run) => Promise<T>,
  ) {
    const { owner, topic, version } = t;
    const key = JSON.stringify([owner, topic, task]);
    if (options.offline || options.signal?.aborted || this.busy.has(key) || !this.ready(t)) return;
    this.busy.add(key);
    const { store } = this.interests;
    const { db } = store;
    const until = Math.min(store.now() + this.timeout, t.until, options.deadline ?? Infinity);
    const controller = new AbortController();
    const release = this.admission?.track(owner, controller);
    let expired = false;
    const timer = setTimeout(
      () => {
        expired = true;
        controller.abort();
      },
      Math.max(1, until - store.now()),
    );
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    const unsubscribe = store.subscribe((changed) => {
      if (changed === owner && !this.interests.valid(t)) controller.abort();
    });
    const restriction: ResearchSession["stopped"] = () => {
      if (!db.isOpen || options.signal?.aborted || !this.ready(t)) return "cancelled";
      if (options.available && options.available() !== true) return "offline";
    };
    const stopped: ResearchSession["stopped"] = () => {
      if (expired || store.now() >= until) return "deadline";
      if (signal.aborted) return "cancelled";
      return restriction();
    };
    const check = () => !stopped();
    const start: ResearchSession["start"] = (kind, target) => {
      const id = randomUUID();
      // Forgetting a watch cascades its attempts, including an in-flight request.
      if (db.isOpen && (kind !== "finish" || this.interests.get(owner, topic)))
        db.prepare(`INSERT INTO personal_research_attempts(owner,topic,version,id,kind,target,started)
        VALUES(?,?,?,?,?,?,?)`).run(owner, topic, version, id, kind, target, store.now());
      return (reason) => {
        if (db.isOpen)
          db.prepare(
            "UPDATE personal_research_attempts SET result=?,ended=? WHERE owner=? AND id=?",
          ).run(reason, store.now(), owner, id);
      };
    };
    let latest: ((reason: string) => void) | undefined;
    let requests = 0;
    const result = (reason: string) => latest?.(reason);
    const request: Run["request"] = async (kind, target, call) => {
      if (!check() || requests >= 8) throw Error("inactive research");
      if (kind === "decide" && !this.canDecide(owner, target)) throw Error("decision limit");
      requests++;
      latest = start(kind, target);
      try {
        const value = await bounded(call, signal);
        if (!check()) throw Error("inactive research");
        result("read");
        return value;
      } catch (error) {
        result(check() ? "unavailable" : "cancelled");
        throw error;
      }
    };
    try {
      return await fn({
        check,
        request,
        signal,
        result,
        stopped,
        canRetain: () => !restriction(),
        start,
        now: store.now,
        date: this.presence.date,
      });
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      release?.();
      unsubscribe();
      this.busy.delete(key);
    }
  }

  /** Explicit watches only. The caller receives a report, never a staged opening. */
  async investigate(
    owner: string,
    topic: string,
    provider: PublicResearchProvider,
    options: ResearchOptions & { available: () => boolean },
  ) {
    if (!options?.available) return;
    const watch = this.interests.get(owner, topic);
    if (watch?.kind !== "watch" || !publicGoal(watch)) return;
    return this.withRun(watch, "scan", options, (run) =>
      investigate(watch, provider, run, (url) => this.interests.resolved(owner, topic, url)),
    );
  }

  /** A scheduler can call tick often. The service claims one topic per six-hour interval. */
  async tick(owner: string, options: ResearchOptions = {}) {
    const { store } = this.interests;
    if (options.offline || options.signal?.aborted || this.presence.pending(owner)) return;
    const topic = this.interests
      .list(owner)
      .filter((t) => t.filters && this.ready(t))
      .sort(
        (a, b) =>
          Number(b.kind === "watch") - Number(a.kind === "watch") ||
          a.until - b.until ||
          b.seq - a.seq,
      )[0];
    if (!topic) return;
    const claimed = store.db
      .prepare(`INSERT INTO personal_research_ticks(owner,last) VALUES(?,?)
      ON CONFLICT(owner) DO UPDATE SET last=excluded.last WHERE last<=excluded.last-?`)
      .run(owner, store.now(), day / 4);
    if (claimed.changes) return this.scan(owner, topic.topic, options);
  }

  private lastOpening(owner: string, url: string) {
    const row = this.interests.store.db
      .prepare(`SELECT r.fact,r.message FROM personal_research r
      JOIN personal_messages m ON m.owner=r.owner AND m.id=r.message
      WHERE r.owner=? AND r.item=? ORDER BY m.seq DESC LIMIT 1`)
      .get(owner, url);
    return row && { fact: JSON.parse(String(row.fact)) as Original, message: String(row.message) };
  }

  private skipped(t: Topic, fact: Original) {
    // Older databases tracked skips in the attempt log with the same invalid flag as a failed recheck.
    const rows = this.interests.store.db
      .prepare(`SELECT r.fact FROM personal_research r
      WHERE r.owner=? AND r.item=? AND r.topic=? AND r.version=? AND r.message IS NULL AND
        (r.invalid=2 OR EXISTS(SELECT 1 FROM personal_research_attempts a
          WHERE a.owner=r.owner AND a.kind='decide' AND a.target=r.id AND a.result='skip'))`)
      .all(t.owner, fact.url, t.topic, t.version);
    return rows.some((r) => sameOpening(JSON.parse(String(r.fact)) as Original, fact));
  }

  async scan(
    owner: string,
    topic: string,
    options: ResearchOptions = {},
  ): Promise<Candidate | undefined> {
    const t = this.interests.get(owner, topic);
    if (!t?.filters) return;
    const f = t.filters;
    const { store } = this.interests;
    return this.withRun(t, "scan", options, async (run) => {
      const seen = new Set<string>();
      // Reserve the third original read for the final comparison before publication.
      for (const query of queries(f)) {
        if (!run.check() || seen.size >= 2) return;
        let hits: readonly string[];
        try {
          hits = await run.request("query", query, (s) => this.provider.search(query, s));
        } catch {
          continue;
        }
        if (!Array.isArray(hits)) continue;
        for (const url of hits.slice(0, 20)) {
          if (!run.check() || seen.size >= 2) return;
          if (!publicOriginal(url) || seen.has(url) || this.interests.resolved(owner, topic, url))
            continue;
          seen.add(url);
          const started = store.now();
          let page: Original | undefined;
          try {
            page = await run.request("read", url, (s) => this.provider.read(url, s));
          } catch {
            continue;
          }
          const reason = rejection(
            page,
            url,
            f,
            started,
            store.now(),
            this.presence.date(store.now()),
          );
          if (reason || !page) {
            run.result(reason ?? "unavailable");
            continue;
          }
          if (!run.check() || !this.audible(t)) {
            run.result("quiet");
            return;
          }
          const fact = originalFields(page);
          const last = this.lastOpening(owner, url);
          if (
            this.interests.resolved(owner, topic, url) ||
            (last && sameOpening(last.fact, fact)) ||
            this.skipped(t, fact)
          )
            continue;
          // A returned edition starts a new comparison with the most recent owner-visible opening.
          const proof = last
            ? digest(JSON.stringify([last.message, signature(fact)]))
            : signature(fact);
          const id = digest(JSON.stringify([owner, topic, t.version, proof]));
          const { db } = store;
          const found = store.now();
          db.prepare(`INSERT INTO personal_research(owner,topic,version,id,item,proof,fact,found)
            VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET fact=excluded.fact,
            found=excluded.found,invalid=0 WHERE message IS NULL AND invalid!=2`).run(
            owner,
            topic,
            t.version,
            id,
            url,
            proof,
            JSON.stringify(fact),
            found,
          );
          run.result("verified");
          return { id, topic, version: t.version, fact, found };
        }
      }
    });
  }

  private finding(owner: string, id: string): Candidate | undefined {
    const row = this.interests.store.db
      .prepare(`SELECT * FROM personal_research
      WHERE owner=? AND id=? AND invalid=0 AND message IS NULL`)
      .get(owner, id);
    if (!row) return;
    return {
      id,
      topic: String(row.topic),
      version: Number(row.version),
      found: Number(row.found),
      fact: JSON.parse(String(row.fact)) as Original,
    };
  }
  private fresh(t: Topic, c: Candidate) {
    const now = this.interests.store.now();
    const last = this.lastOpening(t.owner, c.fact.url);
    return (
      this.ready(t) &&
      this.audible(t) &&
      t.version === c.version &&
      now >= c.found &&
      now - c.found < freshness &&
      this.presence.date(c.found) === this.presence.date(now) &&
      c.fact.deadline >= this.presence.date(now) &&
      !this.interests.resolved(t.owner, t.topic, c.fact.url) &&
      (!last || !sameOpening(last.fact, c.fact)) &&
      !this.skipped(t, c.fact)
    );
  }
  /** Revisit a deferred finding after editing, a restart or the selector asking for more time. */
  waiting(owner: string): Candidate | undefined {
    const now = this.interests.store.now();
    const rows = this.interests.store.db
      .prepare(`SELECT id FROM personal_research WHERE owner=? AND invalid=0 AND message IS NULL
        AND found>? AND found<=? ORDER BY found DESC,id`)
      .all(owner, now - freshness, now);
    for (const row of rows) {
      const c = this.finding(owner, String(row.id));
      const t = c && this.interests.get(owner, c.topic);
      if (t?.filters && c && this.fresh(t, c)) return c;
    }
  }
  async publish(
    owner: string,
    id: string,
    options: ResearchOptions = {},
  ): Promise<Message | undefined> {
    const c = this.finding(owner, id);
    if (!c) return;
    const t = this.interests.get(owner, c.topic);
    if (!t?.filters || !this.fresh(t, c) || !this.presence.available(owner, t.family)) return;
    const filters = t.filters;
    const { store, timeline } = this.interests;
    const { db } = store;
    return this.withRun(t, id, options, async (run) => {
      const selected = await run.request("decide", id, (s) =>
        this.provider.decide(Object.freeze({ ...c.fact }), s),
      );
      if (selected !== "say") {
        if (selected !== "later")
          db.prepare(
            "UPDATE personal_research SET invalid=2 WHERE owner=? AND id=? AND message IS NULL",
          ).run(owner, id);
        run.result(selected === "later" ? "later" : "skip");
        return;
      }
      if (
        !this.fresh(t, c) ||
        !this.presence.available(owner, t.family) ||
        !publicOriginal(c.fact.url)
      )
        return;
      const started = store.now();
      const p = await run.request("recheck", c.fact.url, (s) => this.provider.read(c.fact.url, s));
      const reason = rejection(
        p,
        c.fact.url,
        filters,
        started,
        store.now(),
        this.presence.date(store.now()),
      );
      if (reason || !p || signature(p) !== signature(c.fact)) {
        db.prepare(
          "UPDATE personal_research SET invalid=1 WHERE owner=? AND id=? AND invalid=0 AND message IS NULL",
        ).run(owner, id);
        run.result(reason ?? "changed");
        return;
      }
      return store.write(() => {
        if (
          !run.check() ||
          !this.finding(owner, id) ||
          !this.fresh(t, c) ||
          !this.presence.available(owner, t.family)
        )
          return;
        const message = timeline.publish(owner, `research:${id}`, opening(p), "opening");
        this.presence.claim(owner, t.family, message.id, message.seq);
        db.prepare("UPDATE personal_research SET checked=?,message=? WHERE owner=? AND id=?").run(
          store.now(),
          message.id,
          owner,
          id,
        );
        run.result("published");
        return message;
      });
    });
  }

  /** Rank due owner statements locally. One tick asks for at most one decision. */
  async continueNext(owner: string, options: ResearchOptions) {
    const due = this.interests
      .list(owner)
      .filter(
        (t) =>
          t.kind === "unfinished" && t.due !== undefined && t.due <= this.interests.store.now(),
      )
      .sort((a, b) => Number(a.due) - Number(b.due) || b.seq - a.seq);
    for (const t of due) {
      const attempt = this.continuation(t, options);
      if (attempt) return attempt;
    }
  }

  /** Resume an unfinished owner statement without inventing an external finding. */
  async continueTopic(owner: string, topic: string, signal?: AbortSignal) {
    const t = this.interests.get(owner, topic);
    if (t) return this.continuation(t, { signal });
  }

  private continuation(t: Topic, options: ResearchOptions) {
    const { owner, topic } = t;
    const { store, timeline } = this.interests;
    if (
      t.kind !== "unfinished" ||
      !this.ready(t) ||
      t.due === undefined ||
      store.now() < t.due ||
      !this.audible(t) ||
      !this.presence.available(owner, t.family)
    )
      return;
    const source = store.db
      .prepare(`SELECT source FROM personal_interest_evidence
      WHERE owner=? AND topic=? AND kind='unfinished' ORDER BY rowid DESC LIMIT 1`)
      .get(owner, topic)?.source;
    if (typeof source !== "string") return;
    const evidence: Continuation = { topic, source, due: t.due };
    const id = digest(JSON.stringify([topic, t.version, source]));
    const finished = () =>
      this.interests.resolved(owner, topic, source) ||
      timeline.findEvent(owner, `assistant:continue:${id}`) ||
      store.db
        .prepare(`SELECT 1 FROM personal_research_attempts
        WHERE owner=? AND kind='decide' AND target=? AND result='skip'`)
        .get(owner, id);
    if (finished() || !this.canDecide(owner, id)) return;
    return this.withRun(t, "continue", options, async (run) => {
      const decision = await run.request("decide", id, (s) =>
        this.provider.decide(Object.freeze(evidence), s),
      );
      if (decision !== "say") {
        run.result(decision === "later" ? "later" : "skip");
        return;
      }
      return store.write(() => {
        if (
          finished() ||
          !run.check() ||
          !this.audible(t) ||
          !this.presence.available(owner, t.family)
        )
          return;
        const m = timeline.publish(
          owner,
          `continue:${id}`,
          `你上次提到的「${topic}」，今天想接着聊吗？`,
          "opening",
          source,
        );
        this.presence.claim(owner, t.family, m.id, m.seq);
        store.db
          .prepare(`INSERT INTO personal_research(owner,topic,version,id,item,proof,fact,found,message,checked)
          VALUES(?,?,?,?,?,?,?,?,?,?)`)
          .run(owner, topic, t.version, id, source, id, "{}", store.now(), m.id, store.now());
        return m;
      });
    });
  }

  /** The transport performs this synchronous check while it holds the delivery claim. */
  eligible = (m: Message): "send" | "skip" | "later" => {
    const { store, timeline } = this.interests;
    const now = store.now();
    const row = store.db
      .prepare("SELECT * FROM personal_research WHERE owner=? AND message=? AND invalid=0")
      .get(m.owner, m.id);
    if (!row || m.kind !== "opening" || timeline.get(m.owner, m.id)?.kind !== "opening")
      return "skip";
    const t = this.interests.get(m.owner, String(row.topic));
    if (
      !t ||
      t.version !== row.version ||
      this.interests.resolved(m.owner, t.topic, String(row.item)) ||
      !this.interests.valid(t) ||
      !this.audible(t) ||
      now < Number(row.checked) ||
      now - Number(row.checked) >= freshness ||
      this.presence.date(Number(row.checked)) !== this.presence.date(now)
    )
      return "skip";
    if (
      t.kind !== "unfinished" &&
      (JSON.parse(String(row.fact)) as Original).deadline < this.presence.date(now)
    )
      return "skip";
    return this.presence.idle(m.owner, m.id) ? "send" : "later";
  };

  /** A deferred phone submission needs the same source edition, not just the same URL. */
  async recheck(m: Message, options: ResearchOptions) {
    const local = this.eligible(m);
    if (local !== "send") return local;
    const { store } = this.interests;
    const row = store.db
      .prepare("SELECT topic,fact FROM personal_research WHERE owner=? AND message=? AND invalid=0")
      .get(m.owner, m.id);
    if (!row) return "skip";
    const t = this.interests.get(m.owner, String(row.topic));
    if (!t) return "skip";
    if (t.kind === "unfinished") return "send";
    const filters = t.filters;
    const fact = JSON.parse(String(row.fact)) as Original;
    if (!filters || !publicOriginal(fact.url)) return "skip";
    const verdict = await this.withRun(t, `delivery-${m.id}`, options, async (run) => {
      const started = store.now();
      const current = await run.request("recheck", fact.url, (s) =>
        this.provider.read(fact.url, s),
      );
      const reason = rejection(
        current,
        fact.url,
        filters,
        started,
        store.now(),
        this.presence.date(store.now()),
      );
      if (!current || reason || signature(current) !== signature(fact)) {
        store.db
          .prepare("UPDATE personal_research SET invalid=1 WHERE owner=? AND message=?")
          .run(m.owner, m.id);
        run.result(reason ?? "changed");
        return "skip" as const;
      }
      run.result("verified");
      return this.eligible(m);
    });
    return verdict ?? "later";
  }
}
