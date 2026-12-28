import { bounded } from "./bounded.ts";
import {
  type Change,
  type Classifier,
  type Evidence,
  familyOf,
  type JobFilters,
  normalize,
  ownerSpan,
  type PublicQuestion,
  semanticJobFamily,
  semanticQuestion,
  validEvidence,
  validLabel,
} from "./interest-evidence.ts";
import { ownerSource } from "./owner-source.ts";
import { calendar, day } from "./presence.ts";
import { digest, type PersonalStore } from "./store.ts";
import type { Timeline } from "./timeline.ts";
import type { Message } from "./types.ts";

export type { Change, Classifier, Evidence, JobFilters } from "./interest-evidence.ts";
export interface Topic {
  owner: string;
  topic: string;
  family: string;
  zone: string;
  kind: "watch" | "candidate" | "practice" | "unfinished";
  state: "active" | "paused" | "stopped" | "expired";
  mandateSeq: number;
  resumeSeq?: number | null;
  hardUntil?: number;
  seq: number;
  version: number;
  until: number;
  pauseUntil?: number;
  quietDay?: string;
  due?: number;
  filters?: JobFilters;
  question?: PublicQuestion;
  exclusions?: readonly string[];
  control?: {
    source: string;
    version: number;
    span: readonly [number, number];
    at: number;
    appliedAt: number;
  };
}
interface EvidenceRow {
  source: string;
  matter: string;
  version: number;
  start: number;
  end: number;
  localDay: string;
  kind: string;
  at: number;
  reviewed: number;
  tense: string;
}

const schema = `
CREATE TABLE IF NOT EXISTS personal_interests (
  owner TEXT NOT NULL, topic TEXT NOT NULL, family TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY(owner,topic), UNIQUE(owner,family));
CREATE TABLE IF NOT EXISTS personal_interest_evidence (
  owner TEXT NOT NULL, topic TEXT NOT NULL, source TEXT NOT NULL, version INTEGER NOT NULL,
  matter TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, at INTEGER NOT NULL,
  localDay TEXT NOT NULL, kind TEXT NOT NULL, reviewed INTEGER NOT NULL, tense TEXT NOT NULL,
  PRIMARY KEY(owner,topic,source), UNIQUE(owner,topic,matter),
  FOREIGN KEY(owner,topic) REFERENCES personal_interests(owner,topic) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS personal_interest_aliases (
  owner TEXT NOT NULL, alias TEXT NOT NULL, topic TEXT NOT NULL, PRIMARY KEY(owner,alias),
  FOREIGN KEY(owner,topic) REFERENCES personal_interests(owner,topic) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS personal_interest_resolved (
  owner TEXT NOT NULL,topic TEXT NOT NULL,item TEXT NOT NULL,PRIMARY KEY(owner,topic,item),
  FOREIGN KEY(owner,topic) REFERENCES personal_interests(owner,topic) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS personal_interest_forgotten (
  owner TEXT NOT NULL,marker TEXT NOT NULL,through INTEGER NOT NULL,PRIMARY KEY(owner,marker));`;

// Recovery can run while the optional scheduler is detached. Avoid initializing its
// schema on first use, but keep unresolved input in front of any persisted topics.
export function hasStoredInterests(store: PersonalStore, owner: string) {
  const { db } = store;
  return !!(
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='personal_interests'")
      .get() && db.prepare("SELECT 1 FROM personal_interests WHERE owner=? LIMIT 1").get(owner)
  );
}

export class Interests {
  readonly store: PersonalStore;
  readonly timeline: Timeline;
  readonly zone: string;
  readonly date: (at: number) => string;
  constructor(store: PersonalStore, timeline: Timeline, zone: string) {
    if (timeline.store !== store) throw Error("timeline mismatch");
    this.store = store;
    this.timeline = timeline;
    this.zone = zone;
    this.date = calendar(zone);
    store.db.exec(schema);
  }

  private source(owner: string, id: string, restriction = false): Message | undefined {
    return ownerSource(this.timeline, owner, id, restriction ? "restriction" : "resolved");
  }

  /** Keep unrelated spans of the same message usable after a scoped forget. */
  private blockedSpan(m: Message, [start, end]: readonly [number, number]) {
    const prefix = `${digest(JSON.stringify(["span", m.id, m.version]))}:`;
    const rows = this.store.db
      .prepare(`SELECT marker FROM personal_interest_forgotten
      WHERE owner=? AND marker GLOB ? AND through>=?`)
      .all(m.owner, `${prefix}*`, m.seq);
    if (
      rows.some(({ marker }) => {
        const [from, to] = String(marker).slice(prefix.length).split(":").map(Number);
        return from < end && start < to;
      })
    )
      return true;
    // An old source cannot reopen stopped work by changing every proposed label.
    return this.store.db
      .prepare(`SELECT topic FROM personal_interest_evidence
      WHERE owner=? AND source=? AND version=? AND start<? AND end>?`)
      .all(m.owner, m.id, m.version, end, start)
      .some((row) =>
        ["stopped", "paused"].includes(this.get(m.owner, String(row.topic))?.state ?? ""),
      );
  }
  get(owner: string, topic: string): Topic | undefined {
    const row = this.store.db
      .prepare("SELECT body FROM personal_interests WHERE owner=? AND topic=?")
      .get(owner, topic);
    if (!row) return;
    const t = JSON.parse(String(row.body)) as Topic;
    if (t.state === "paused" && t.pauseUntil !== undefined && this.store.now() >= t.pauseUntil)
      t.state = "active";
    if (t.mandateSeq <= this.store.head(owner).stopped) t.state = "stopped";
    if (t.resumeSeq === undefined) {
      // In earlier records only a resume could set the mandate to a non-evidence source.
      const mandate = this.timeline.at(owner, t.mandateSeq);
      const evidence =
        mandate &&
        this.store.db
          .prepare(
            "SELECT 1 FROM personal_interest_evidence WHERE owner=? AND topic=? AND source=?",
          )
          .get(owner, topic, mandate.id);
      t.resumeSeq = evidence ? null : t.mandateSeq;
    }
    if (t.resumeSeq !== null) {
      const resume = this.timeline.at(owner, t.resumeSeq);
      if (!resume || !this.source(owner, resume.id)) t.state = "stopped";
    }
    if (t.state === "active" && this.store.now() >= t.until) t.state = "expired";
    return t;
  }
  list(owner: string): Topic[] {
    return this.store.db
      .prepare("SELECT topic FROM personal_interests WHERE owner=? ORDER BY topic")
      .all(owner)
      .flatMap((row) => this.get(owner, String(row.topic)) ?? []);
  }
  why(owner: string, topic: string) {
    return this.store.db
      .prepare(`SELECT source,version,matter,start,end,at,localDay,kind,reviewed,tense
      FROM personal_interest_evidence WHERE owner=? AND topic=? ORDER BY at,source`)
      .all(owner, topic) as unknown as EvidenceRow[];
  }
  support(owner: string, topic: string) {
    return this.why(owner, topic).flatMap((e) => {
      const m = this.source(owner, e.source);
      if (!m || m.version !== e.version || !ownerSpan(m.text, [e.start, e.end])) return [];
      return [{ ...e, owner, seq: m.seq, channel: m.source, role: m.role }];
    });
  }
  valid(t: Topic | undefined) {
    if (!t) return false;
    const current = this.get(t.owner, t.topic);
    const now = this.store.now();
    if (
      !current ||
      current.version !== t.version ||
      current.zone !== this.zone ||
      current.state !== "active" ||
      current.kind === "candidate" ||
      now >= current.until ||
      current.mandateSeq <= this.store.head(t.owner).stopped
    )
      return false;
    // A gap in approved sources can affect an inference, never an explicit watch.
    if (
      current.kind !== "watch" &&
      this.store.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE name='personal_memory_jobs' AND type='table'")
        .get() &&
      this.store.db
        .prepare(
          "SELECT 1 FROM personal_memory_jobs WHERE owner=? AND state NOT IN ('done','discarded') LIMIT 1",
        )
        .get(t.owner)
    )
      return false;
    // A retracted change (especially a resume) is no longer an owner mandate.
    for (const seq of new Set([current.seq, current.version, current.mandateSeq])) {
      const control = this.timeline.at(t.owner, seq);
      if (
        !control ||
        !ownerSource(
          this.timeline,
          t.owner,
          control.id,
          seq !== current.mandateSeq ? "control" : "resolved",
        )
      )
        return false;
    }
    const last = this.store.db
      .prepare(`SELECT source,version,kind,at,localDay FROM personal_interest_evidence
      WHERE owner=? AND topic=? ORDER BY rowid DESC LIMIT 1`)
      .get(t.owner, t.topic);
    if (!last || this.source(t.owner, String(last.source))?.version !== last.version) return false;
    if (current.kind === "practice" && last.kind === "candidate")
      return this.hasIndependentSupport(t.owner, t.topic, String(last.localDay), Number(last.at));
    return true;
  }
  private hasIndependentSupport(owner: string, topic: string, localDay: string, at: number) {
    return this.why(owner, topic).some(
      (p) =>
        p.localDay !== localDay &&
        p.at <= at &&
        p.at + 7 * day > at &&
        this.source(owner, p.source)?.version === p.version,
    );
  }
  hasMatter(owner: string, topic: string, matter: string) {
    if (!validLabel(matter)) return false;
    const row = this.store.db
      .prepare(
        "SELECT source,version FROM personal_interest_evidence WHERE owner=? AND topic=? AND matter=?",
      )
      .get(owner, topic, digest(normalize(matter)));
    return !!row && this.source(owner, String(row.source))?.version === row.version;
  }
  resolved(owner: string, topic: string, item: string) {
    return !!this.store.db
      .prepare("SELECT 1 FROM personal_interest_resolved WHERE owner=? AND topic=? AND item=?")
      .get(owner, topic, digest(item));
  }
  private save(t: Topic) {
    this.store.db
      .prepare(`INSERT INTO personal_interests(owner,topic,family,body) VALUES(?,?,?,?)
      ON CONFLICT(owner,topic) DO UPDATE SET body=excluded.body`)
      .run(t.owner, t.topic, t.family, JSON.stringify(t));
    this.store.changedFor(t.owner);
    return t;
  }

  /** Run only on the original, resolved event. A failed extraction cannot change the conversation. */
  async extract(owner: string, id: string, classify: Classifier, signal?: AbortSignal) {
    const m = this.source(owner, id);
    if (!m) return [];
    const limit = AbortSignal.timeout(10_000);
    try {
      const decisions = await bounded(
        (s) => classify(Object.freeze(m), s),
        signal ? AbortSignal.any([limit, signal]) : limit,
      );
      if (
        signal?.aborted ||
        !Array.isArray(decisions) ||
        decisions.length > 12 ||
        this.source(owner, id)?.version !== m.version
      )
        return [];
      return this.store.write(() => decisions.flatMap((e) => this.record(owner, id, e) ?? []));
    } catch {
      return [];
    }
  }

  record(owner: string, id: string, e: Evidence): Topic | undefined {
    return this.store.write(() => {
      const m = this.source(owner, id);
      if (
        !m ||
        !validEvidence(m, e) ||
        m.seq <= this.store.head(owner).stopped ||
        this.blockedSpan(m, e.span)
      )
        return;
      const { db } = this.store;
      const exact = familyOf(e);
      const semantic = semanticJobFamily(e) ?? semanticQuestion(e) ?? exact;
      if (
        db
          .prepare(
            `SELECT 1 FROM personal_interest_forgotten WHERE owner=? AND marker IN (?,?,?) AND (through>=? OR ?=1)`,
          )
          .get(
            owner,
            exact,
            semantic,
            digest(normalize(e.topic)),
            m.seq,
            Number(e.kind !== "watch"),
          )
      )
        return;
      const matches = db
        .prepare(`SELECT topic FROM personal_interests WHERE owner=? AND family=?
        UNION SELECT topic FROM personal_interest_aliases WHERE owner=? AND alias IN (?,?)`)
        .all(owner, exact, owner, exact, semantic);
      if (matches.length > 1) return;
      const topic = matches.length ? String(matches[0].topic) : e.topic;
      const prior = this.get(owner, topic);
      if (
        prior &&
        (!matches.length ||
          prior.zone !== this.zone ||
          (prior.state !== "active" && prior.state !== "expired") ||
          prior.seq >= m.seq)
      )
        return;
      if (
        db
          .prepare(
            "SELECT 1 FROM personal_interest_evidence WHERE owner=? AND topic=? AND (source=? OR matter=?)",
          )
          .get(owner, topic, m.id, digest(normalize(e.matter)))
      )
        return;
      const localDay = this.date(m.at);
      const fresh = prior && prior.until > m.at;
      if (prior?.kind === "watch" && e.kind !== "watch") return;
      if (fresh && e.kind === "candidate" && prior.kind !== "candidate") return;
      const upgrade =
        fresh &&
        e.kind === "candidate" &&
        e.reviewed === true &&
        this.hasIndependentSupport(owner, topic, localDay, m.at);
      const kind = upgrade ? "practice" : (e.kind as Topic["kind"]);
      const proposed =
        e.kind === "watch"
          ? Number(e.until)
          : e.kind === "unfinished"
            ? (e.until ?? Number(e.due) + day)
            : kind === "candidate" && fresh
              ? prior.until
              : m.at + (kind === "candidate" ? 7 : 14) * day;
      // Only a new explicit watch can move the owner's hard deadline later.
      const hardUntil =
        e.kind === "watch"
          ? e.until
          : prior?.hardUntil === undefined
            ? e.until
            : Math.min(prior.hardUntil, e.until ?? prior.hardUntil);
      const until = Math.min(proposed, hardUntil ?? proposed, e.suggestedUntil ?? proposed);
      if (until <= this.store.now()) return;
      const original = prior?.filters;
      if (original && e.filters && original.direct && !e.filters.direct) return;
      const t: Topic = {
        owner,
        topic,
        family: prior?.family ?? exact,
        zone: this.zone,
        seq: m.seq,
        mandateSeq: m.seq,
        resumeSeq: prior?.resumeSeq ?? null,
        hardUntil,
        version: m.seq,
        kind,
        state: "active",
        until,
        quietDay: prior?.quietDay,
        due: e.due,
        question: e.question && {
          subject: e.question.subject,
          fields: [...e.question.fields],
          ...(e.question.publication ? { publication: true } : {}),
        },
        exclusions:
          e.exclusions || prior?.exclusions
            ? [...new Set([...(prior?.exclusions ?? []), ...(e.exclusions ?? [])])]
            : undefined,
        filters: e.filters
          ? {
              city: e.filters.city,
              role: e.filters.role,
              position: e.filters.position,
              direct: e.filters.direct,
              exclude: [...new Set([...(original?.exclude ?? []), ...(e.filters.exclude ?? [])])],
            }
          : original,
      };
      this.save(t);
      for (const alias of new Set([exact, semantic]))
        db.prepare(
          "INSERT OR IGNORE INTO personal_interest_aliases(owner,alias,topic) VALUES(?,?,?)",
        ).run(owner, alias, topic);
      db.prepare(`INSERT INTO personal_interest_evidence(owner,topic,source,version,matter,start,end,at,localDay,kind,reviewed,tense)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        owner,
        topic,
        m.id,
        m.version,
        digest(normalize(e.matter)),
        e.span[0],
        e.span[1],
        m.at,
        localDay,
        e.kind,
        e.reviewed === true ? 1 : 0,
        e.tense ?? "current",
      );
      return t;
    });
  }

  /** Match existing aliases before removing the evidence used to identify them. */
  private forget(input: Message, target: Topic) {
    const { owner, seq } = input;
    const { db } = this.store;
    const matches = db
      .prepare(`SELECT DISTINCT a.topic,a.source FROM personal_interest_evidence f
      JOIN personal_interest_evidence a ON a.owner=f.owner AND a.source=f.source
        AND a.version=f.version AND a.matter=f.matter AND a.start<f.end AND a.end>f.start
      WHERE f.owner=? AND f.topic=?`)
      .all(owner, target.topic);
    const affected = new Map<string, Set<string>>([[target.topic, new Set()]]);
    for (const row of matches) {
      const topic = String(row.topic);
      const sources = affected.get(topic) ?? new Set<string>();
      sources.add(String(row.source));
      affected.set(topic, sources);
    }
    const mark =
      db.prepare(`INSERT INTO personal_interest_forgotten VALUES(?,?,?) ON CONFLICT(owner,marker)
      DO UPDATE SET through=MAX(through,excluded.through)`);
    for (const [topic, sources] of affected) {
      const current = this.get(owner, topic);
      if (!current) continue;
      const evidence = this.why(owner, topic);
      const removed = evidence.filter((p) => sources.has(p.source));
      for (const p of removed) {
        const key = digest(JSON.stringify(["span", p.source, p.version]));
        mark.run(owner, `${key}:${p.start}:${p.end}`, seq);
      }
      if (topic !== target.topic && removed.length < evidence.length) {
        // A resume changes the control sequence, but keeps the same supporting evidence.
        const latest = db
          .prepare(`SELECT source FROM personal_interest_evidence
          WHERE owner=? AND topic=? ORDER BY rowid DESC LIMIT 1`)
          .get(owner, topic);
        for (const p of removed)
          db.prepare(
            "DELETE FROM personal_interest_evidence WHERE owner=? AND topic=? AND source=?",
          ).run(owner, topic, p.source);
        if (latest && sources.has(String(latest.source))) {
          current.state = "stopped";
          current.seq = current.version = seq;
          this.save(current);
        }
        continue;
      }
      const aliases = db
        .prepare("SELECT alias FROM personal_interest_aliases WHERE owner=? AND topic=?")
        .all(owner, topic);
      for (const marker of [
        current.family,
        digest(normalize(topic)),
        ...aliases.map((a) => String(a.alias)),
      ])
        mark.run(owner, marker, seq);
      db.prepare("DELETE FROM personal_interests WHERE owner=? AND topic=?").run(owner, topic);
    }
    this.store.changedFor(owner);
  }

  change(
    owner: string,
    id: string,
    topic: string,
    change: Change | readonly Change[],
    span?: readonly [number, number],
  ): Topic | undefined {
    const changes: readonly Change[] = Array.isArray(change) ? change : [change];
    if (changes.length < 1 || changes.length > 12) return;
    return this.store.write(() => {
      const full = this.source(owner, id);
      const m = full ?? this.source(owner, id, true);
      const t = this.get(owner, topic);
      if (!t || !m || t.zone !== this.zone || t.seq >= m.seq) return;
      if (!ownerSpan(m.text, span === undefined ? [0, m.text.length] : span)) return;
      if (!full && changes.some((c) => c.kind === "resume" || c.kind === "forget")) return;
      const { db } = this.store;
      if (changes.some((c) => c.kind === "forget")) {
        if (changes.length !== 1) return;
        this.forget(m, t);
        return;
      }
      if (changes.filter((c) => ["stop", "resume", "pause", "clarify"].includes(c.kind)).length > 1)
        return;
      const resolved = new Set<string>();
      for (const c of changes) {
        switch (c.kind) {
          case "quiet":
            if (full || !t.quietDay || t.quietDay < this.date(m.at)) t.quietDay = this.date(m.at);
            continue;
          case "resolve":
            if (typeof c.item !== "string" || !c.item || c.item.length > 512) return;
            resolved.add(digest(c.item));
            continue;
          case "clarify":
            if (t.state !== "stopped") t.state = "paused";
            delete t.pauseUntil;
            break;
          case "stop":
            t.state = "stopped";
            delete t.pauseUntil;
            break;
          case "pause":
            if (
              t.state === "stopped" ||
              (!full &&
                t.state === "paused" &&
                c.until !== undefined &&
                (t.pauseUntil === undefined || c.until < t.pauseUntil)) ||
              (c.until !== undefined && (!Number.isSafeInteger(c.until) || c.until <= m.at))
            )
              return;
            t.state = "paused";
            t.pauseUntil = c.until;
            break;
          case "resume":
            if (t.until <= this.store.now() || m.seq <= this.store.head(owner).stopped) return;
            t.state = "active";
            t.resumeSeq = m.seq;
            t.mandateSeq = m.seq;
            delete t.pauseUntil;
            break;
          case "exclude":
            if ("employer" in c) {
              if (!t.filters || !validLabel(c.employer)) return;
              t.filters.exclude = [...new Set([...(t.filters.exclude ?? []), c.employer])];
            } else {
              if (
                !t.question ||
                !validLabel(c.item) ||
                !normalize(span ? m.text.slice(...span) : m.text).includes(normalize(c.item))
              )
                return;
              t.exclusions = [...new Set([...(t.exclusions ?? []), c.item])];
            }
            break;
          default:
            return;
        }
        t.version = m.seq;
      }
      for (const item of resolved)
        db.prepare("INSERT OR IGNORE INTO personal_interest_resolved VALUES(?,?,?)").run(
          owner,
          topic,
          item,
        );
      t.seq = m.seq;
      t.control = {
        source: m.id,
        version: m.version,
        span: span ? [span[0], span[1]] : [0, m.text.length],
        at: m.at,
        appliedAt: this.store.now(),
      };
      return this.save(t);
    });
  }
}
