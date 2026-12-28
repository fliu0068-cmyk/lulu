import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { discoveryAssertions, installDiscoveryAssertions } from "./discovery-assertions.ts";
import {
  type DiscoveryPolicy,
  groundedText,
  type OpeningView,
  type OpportunityView,
  validDecision,
  validOpportunity,
} from "./discovery-policy.ts";
import { normalize, validLabel } from "./interest-evidence.ts";
import type { Interests, Topic } from "./interests.ts";
import { day, freshness, minute } from "./presence.ts";
import {
  type InspectedSource,
  inspectSource,
  publicGoal,
  publicLink,
  type SourceEvidence,
} from "./public-evidence.ts";
import {
  Halt,
  investigate,
  type PublicResearchProvider,
  publicRequest,
  type ResearchReport,
  type ResearchSession,
  researchBudget,
  type ScheduledResearch,
} from "./public-research.ts";
import type { Research, ResearchOptions } from "./research.ts";
import { digest } from "./store.ts";
import type { Message } from "./types.ts";

export function installDiscovery(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS personal_discovery_rounds (
    owner TEXT NOT NULL, topic TEXT NOT NULL, version INTEGER NOT NULL, id TEXT PRIMARY KEY,
    started INTEGER NOT NULL, nextAt INTEGER NOT NULL, basis TEXT NOT NULL, result TEXT NOT NULL,
    gaps TEXT NOT NULL, edition TEXT, policy TEXT NOT NULL, provider TEXT NOT NULL, trace TEXT NOT NULL,
    FOREIGN KEY(owner,topic) REFERENCES personal_interests(owner,topic) ON DELETE CASCADE);
  CREATE INDEX IF NOT EXISTS discovery_due ON personal_discovery_rounds(owner,topic,version,started);
  CREATE TABLE IF NOT EXISTS personal_discovery_candidates (
    owner TEXT NOT NULL, topic TEXT NOT NULL, version INTEGER NOT NULL, id TEXT NOT NULL,
    source TEXT NOT NULL, item TEXT NOT NULL, proof TEXT NOT NULL, original TEXT,
    found INTEGER NOT NULL, nextAt INTEGER NOT NULL, expires INTEGER NOT NULL,
    state TEXT NOT NULL, policy TEXT NOT NULL, condition TEXT, value REAL, timing REAL,
    reviews INTEGER NOT NULL DEFAULT 0, checked INTEGER, message TEXT, trace TEXT,
    PRIMARY KEY(owner,id), UNIQUE(owner,message),
    FOREIGN KEY(owner,topic) REFERENCES personal_interests(owner,topic) ON DELETE CASCADE);
  CREATE UNIQUE INDEX IF NOT EXISTS discovery_once ON personal_discovery_candidates(owner,proof)
    WHERE message IS NOT NULL;`);
}

interface Candidate {
  owner: string;
  topic: string;
  version: number;
  id: string;
  source: string;
  item: string;
  proof: string;
  original: string | null;
  found: number;
  nextAt: number;
  expires: number;
  state: string;
  checked: number | null;
  message: string | null;
}
interface Scheduled {
  id: string;
  started: number;
  attempts: ResearchReport["attempts"];
}

function copy(source: SourceEvidence) {
  const { subject, publisher, version, supersedes, unknown, facts } = source;
  return {
    subject,
    publisher,
    version,
    supersedes,
    fetchedAt: source.fetchedAt,
    unknown: [...unknown],
    facts: facts.map(({ field, value }) => ({ field, value })),
  };
}

function fingerprint(source: SourceEvidence) {
  return digest(
    JSON.stringify([
      normalize(source.publisher),
      normalize(source.subject),
      source.facts.map((f) => JSON.stringify([normalize(f.field), f.value])).sort(),
    ]),
  );
}

function excluded(t: Topic, source: SourceEvidence) {
  if (!("exclusions" in t) || t.exclusions === undefined) return false;
  const values = [source.publisher, source.subject, ...source.facts.map((f) => f.value)].map(
    normalize,
  );
  return (
    !Array.isArray(t.exclusions) ||
    t.exclusions.some(
      (term) => !validLabel(term) || values.some((value) => value.includes(normalize(term))),
    )
  );
}

export class Discovery {
  private readonly research: Research;
  private readonly interests: Interests;
  private readonly policy: DiscoveryPolicy;
  private readonly provider?: PublicResearchProvider;

  constructor(research: Research, policy: DiscoveryPolicy, provider?: PublicResearchProvider) {
    if (!validLabel(policy.version) || (provider && !validLabel(provider.version)))
      throw Error("Invalid discovery provider");
    this.research = research;
    this.interests = research.interests;
    this.policy = policy;
    this.provider = provider;
    installDiscovery(this.interests.store.db);
    this.interests.store.write(() => installDiscoveryAssertions(this.interests.store.db));
  }

  private busy(owner: string) {
    try {
      return !!this.policy.busy && this.policy.busy(owner) !== false;
    } catch {
      return true;
    }
  }

  private latest(t: Topic) {
    return this.interests.store.db
      .prepare(`SELECT rowid AS turn, started, nextAt, result, gaps, edition
      FROM personal_discovery_rounds WHERE owner=? AND topic=? AND version=? ORDER BY rowid DESC LIMIT 1`)
      .get(t.owner, t.topic, t.version);
  }

  /** The opening queue and the daily slot have no say in the research order. */
  private due(owner: string, topics: Topic[]) {
    const { store } = this.interests;
    return topics
      .filter(
        (t) => t.owner === owner && (t.kind === "watch" || t.kind === "practice") && publicGoal(t),
      )
      .map((t) => ({ t, last: this.latest(t) }))
      .filter(({ last }) => !last || Number(last.nextAt) <= store.now())
      .sort(
        (a, b) =>
          Number(a.last?.turn ?? 0) - Number(b.last?.turn ?? 0) ||
          a.t.until - b.t.until ||
          a.t.seq - b.t.seq,
      )[0];
  }

  private async scan(t: Topic, last: ReturnType<Discovery["latest"]>, options: ResearchOptions) {
    const provider = this.provider;
    const goal = publicGoal(t);
    if (!goal || !provider) return;
    const { store } = this.interests;
    const { db } = store;
    const { owner, topic, version } = t;
    const started = store.now();
    return this.research.session(t, "scan", options, async (run) => {
      const budget = researchBudget(run, provider.units);
      budget.check();
      const round = randomUUID();
      const previous: OpportunityView["previous"] = last
        ? {
            at: Number(last.started),
            result: String(last.result),
            gaps: JSON.parse(String(last.gaps)),
            version: last.edition === null ? undefined : String(last.edition),
          }
        : undefined;
      // A crash between reservation and result cannot cause an immediate replay.
      db.prepare(`INSERT INTO personal_discovery_rounds
        (owner,topic,version,id,started,nextAt,basis,result,gaps,policy,provider,trace)
        VALUES(?,?,?,?,?,?,'backoff','interrupted','[]',?,?,'[]')`).run(
        owner,
        topic,
        version,
        round,
        started,
        Math.min(t.until, started + day / 4),
        this.policy.version,
        provider.version,
      );
      let result = "deferred";
      let gaps: string[] = [...goal.fields];
      let edition: string | undefined;
      try {
        const { value: choice } = await budget.attempt(
          "opportunity",
          this.policy.version,
          (signal) =>
            this.policy.opportunity(
              { now: started, until: t.until, goal: structuredClone(goal), previous },
              signal,
            ),
        );
        if (!validOpportunity(choice, started)) return;
        const nextAt = Math.min(t.until, Math.max(store.now() + 15 * minute, choice.nextAt));
        db.prepare("UPDATE personal_discovery_rounds SET nextAt=?,basis=? WHERE id=?").run(
          nextAt,
          choice.reason,
          round,
        );
        if (choice.action !== "research") return;
        const schedule: ScheduledResearch = { budget, originals: [] };
        const resolved = (url: string) => this.interests.resolved(owner, topic, url);
        const report = await investigate(t, provider, run, resolved, schedule);
        result = report.reason;
        const latest = report.evidence ?? report.sources.at(-1);
        if (latest) {
          gaps = latest.unknown;
          edition = latest.version;
        }
        const stopped = run.stopped();
        if (stopped && (stopped !== "deadline" || !run.canRetain())) return;
        if (result === "cancelled" || result === "offline") return;
        const source = !stopped && result === "selected" ? report.evidence : undefined;
        const incomplete = !stopped && result === "unverified" ? schedule.incomplete : undefined;
        const reviewed = source ?? incomplete;
        if (reviewed && (resolved(reviewed.url) || excluded(t, reviewed))) {
          this.reconcile(t, schedule.originals);
          result = "excluded";
          return;
        }
        const issue = this.reconcile(t, schedule.originals, source, incomplete);
        if (issue) {
          result = issue;
          return;
        }
        if (!source) return;
        const id = this.stage(t, source);
        if (id) return { id, started, attempts: budget.attempts };
      } catch (error) {
        result = error instanceof Halt ? error.reason : "invalid";
      } finally {
        if (db.isOpen)
          db.prepare(`UPDATE personal_discovery_rounds
          SET result=?,gaps=?,edition=?,trace=? WHERE id=?`).run(
            result,
            JSON.stringify(gaps),
            edition ?? null,
            JSON.stringify(budget.attempts),
            round,
          );
      }
    });
  }

  /** Keep even a first-round dispute with no candidate. A veto applies only to matching fields. */
  private reconcile(
    t: Topic,
    originals: InspectedSource[],
    incoming?: SourceEvidence,
    incomplete?: SourceEvidence,
  ) {
    if (!originals.length) return;
    const { store } = this.interests;
    const { db } = store;
    return store.write(() => {
      const assertions = discoveryAssertions(db, t);
      for (const { evidence, assertions: passage } of originals) {
        // Only the selected original can correct an edition. Other checked passages
        // may identify an exact historical proof without gaining replacement rights.
        const recover = (incoming && !evidence.issue) || evidence === incomplete;
        const mode = evidence === incoming ? "checked" : recover ? "recover" : "veto";
        assertions.record(evidence, passage, mode);
      }
      const rows = db
        .prepare(`SELECT id,original FROM personal_discovery_candidates
        WHERE owner=? AND topic=? AND version=? AND original IS NOT NULL
          AND state IN ('waiting','published','conflict')`)
        .all(t.owner, t.topic, t.version);
      const update = db.prepare(
        "UPDATE personal_discovery_candidates SET state=? WHERE owner=? AND id=?",
      );
      let conflict = false;
      for (const row of rows) {
        const old: SourceEvidence = JSON.parse(String(row.original));
        const issue = assertions.issue(old);
        if (issue === "conflict") {
          update.run("conflict", t.owner, row.id);
          conflict = true;
        } else if (
          issue === "superseded" ||
          (incoming && incoming.url === old.url && incoming.proof !== old.proof)
        ) {
          update.run("changed", t.owner, row.id);
        }
      }
      if (incoming) return assertions.issue(incoming);
      if (incomplete && conflict) return "conflict";
    });
  }

  private evidence(t: Topic) {
    const row = this.interests.store.db
      .prepare(`SELECT source,version,start,end,kind,reviewed
      FROM personal_interest_evidence WHERE owner=? AND topic=? ORDER BY rowid DESC LIMIT 1`)
      .get(t.owner, t.topic);
    if (
      !row ||
      (t.kind === "unfinished" && row.kind !== "unfinished") ||
      (t.kind === "practice" && row.reviewed !== 1)
    )
      return;
    const msg = this.interests.timeline.get(t.owner, String(row.source));
    if (
      msg?.role !== "owner" ||
      msg.kind === "deleted" ||
      msg.version !== row.version ||
      !["desktop", "weixin"].includes(msg.source)
    )
      return;
    return { id: msg.id, at: msg.at, excerpt: msg.text.slice(Number(row.start), Number(row.end)) };
  }

  private stage(t: Topic, original?: SourceEvidence) {
    const { store } = this.interests;
    const { owner, topic, version } = t;
    const evidence = this.evidence(t);
    const now = store.now();
    if (
      !evidence ||
      evidence.excerpt.length > 500 ||
      !this.interests.valid(t) ||
      (!original && (t.kind !== "unfinished" || t.due === undefined || now < t.due))
    )
      return;
    const item = original?.url ?? evidence.id;
    if (this.interests.resolved(owner, topic, item)) return;
    const proof = original ? fingerprint(original) : digest(evidence.id);
    const id = digest(JSON.stringify([owner, topic, version, proof]));
    const db = store.db;
    if (
      db
        .prepare(
          "SELECT 1 FROM personal_discovery_candidates WHERE owner=? AND proof=? AND message IS NOT NULL",
        )
        .get(owner, proof)
    )
      return;
    if (original)
      db.prepare(`UPDATE personal_discovery_candidates SET state='changed'
      WHERE owner=? AND topic=? AND item=? AND proof!=? AND state='waiting'`).run(
        owner,
        topic,
        item,
        proof,
      );
    db.prepare(`INSERT INTO personal_discovery_candidates
      (owner,topic,version,id,source,item,proof,original,found,nextAt,expires,state,policy)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,'waiting',?)
      ON CONFLICT(owner,id) DO UPDATE SET
        original=excluded.original,item=excluded.item,found=excluded.found,nextAt=excluded.nextAt,
        state='waiting',expires=excluded.expires,policy=excluded.policy,reviews=0,condition=NULL
      WHERE message IS NULL AND original IS NOT NULL AND (state IN ('changed','conflict') OR
        (state IN ('waiting','budget') AND condition IS NULL AND expires<=excluded.found))`).run(
      owner,
      topic,
      version,
      id,
      evidence.id,
      item,
      proof,
      original ? JSON.stringify(original) : null,
      now,
      now,
      original ? Math.min(t.until, now + freshness) : t.until,
      this.policy.version,
    );
    return id;
  }

  private current(c: Candidate, published = false) {
    const { store } = this.interests;
    const now = store.now();
    const t = this.interests.get(c.owner, c.topic);
    if (
      !t ||
      t.version !== c.version ||
      !this.interests.valid(t) ||
      this.interests.resolved(t.owner, t.topic, c.item) ||
      this.evidence(t)?.id !== c.source ||
      now < c.found ||
      now >= c.expires ||
      t.quietDay === this.interests.date(now) ||
      (c.original &&
        (this.interests.date(c.found) !== this.interests.date(now) ||
          excluded(t, JSON.parse(c.original)))) ||
      (published &&
        (c.checked === null ||
          now < c.checked ||
          now - c.checked >= freshness ||
          this.interests.date(c.checked) !== this.interests.date(now)))
    )
      return;
    return t;
  }

  private ready(c: Candidate) {
    const { store } = this.interests;
    const t = this.current(c);
    if (!t || this.busy(c.owner) || !this.research.presence.available(c.owner, t.family)) return;
    if (
      store.db
        .prepare(`SELECT 1 FROM personal_discovery_candidates
      WHERE owner=? AND id=? AND state='waiting' AND nextAt<=? AND message IS NULL
       AND NOT EXISTS(SELECT 1 FROM personal_discovery_candidates WHERE owner=? AND proof=? AND message IS NOT NULL)`)
        .get(c.owner, c.id, store.now(), c.owner, c.proof)
    )
      return t;
  }

  private waiting(owner: string) {
    const { store } = this.interests;
    const rows = store.db
      .prepare(`SELECT * FROM personal_discovery_candidates
      WHERE owner=? AND state='waiting' AND message IS NULL AND nextAt<=? AND expires>? AND reviews<4
      ORDER BY reviews,nextAt,rowid`)
      .all(owner, store.now(), store.now()) as unknown as Candidate[];
    return rows.find((c) => this.ready(c));
  }

  async cycle(owner: string, options: ResearchOptions) {
    const { store } = this.interests;
    const topics = this.interests.list(owner).filter((t) => this.interests.valid(t));
    const due = this.provider && this.due(owner, topics);
    const scanned = due && (await this.scan(due.t, due.last, options));
    if (
      !store.db.isOpen ||
      options.signal?.aborted ||
      options.available?.() !== true ||
      this.research.presence.pending(owner)
    )
      return;
    for (const t of topics) if (t.kind === "unfinished") this.stage(t);
    const c = this.waiting(owner);
    if (!c) return;
    return this.publish(c, options, scanned?.id === c.id ? scanned : undefined);
  }

  private async checkOriginal(
    t: Topic,
    c: Candidate,
    run: ResearchSession,
    budget: ReturnType<typeof researchBudget>,
  ) {
    if (!c.original) return t.kind === "unfinished";
    const provider = this.provider;
    if (!provider) return false;
    const saved: SourceEvidence = JSON.parse(c.original);
    if (!publicLink(saved.url) || saved.url !== c.item) return false;
    const { value, item } = await budget.fetch(
      "recheck",
      saved.url,
      (signal) => provider.read({ ...publicRequest, url: saved.url }, signal, publicGoal(t)),
      () => !this.interests.resolved(c.owner, c.topic, c.item),
    );
    if (value === "temporary") throw new Halt("unavailable");
    const now = run.now();
    const inspected = inspectSource(value, saved.url, t, item.started, now, run.date(now));
    const current = inspected?.evidence;
    const matches = !!current && !current.issue && current.proof === saved.proof;
    if (!matches && inspected && !run.stopped()) this.reconcile(t, [inspected]);
    item.source = matches ? { proof: current.proof } : { issue: "changed" };
    return matches;
  }

  private async publish(c: Candidate, options: ResearchOptions, scheduled?: Scheduled) {
    const { store, timeline } = this.interests;
    const { db } = store;
    const { owner, id } = c;
    const t = this.ready(c);
    const evidence = t && this.evidence(t);
    if (!t || !evidence) return;
    const seq = store.head(owner).seq;
    const deadline = Math.min(c.expires, scheduled ? scheduled.started + minute : Infinity);
    const active = () => store.head(owner).seq === seq && !!this.ready(c);
    return this.research.session(t, "opening", { ...options, deadline }, async (run) => {
      const budget = researchBudget(run, this.provider?.units, scheduled?.attempts);
      const set = (state: string): undefined => {
        if (db.isOpen)
          db.prepare(
            "UPDATE personal_discovery_candidates SET state=? WHERE owner=? AND id=? AND message IS NULL",
          ).run(state, owner, id);
      };
      const view: OpeningView = {
        evidence: id,
        topic: c.topic,
        ownerExcerpt: evidence.excerpt,
        ownerAt: evidence.at,
        now: store.now(),
        expires: c.expires,
        original: c.original ? copy(JSON.parse(c.original)) : undefined,
      };
      try {
        budget.check();
        db.prepare(
          "UPDATE personal_discovery_candidates SET reviews=reviews+1 WHERE owner=? AND id=?",
        ).run(owner, id);
        const { value: choice } = await budget.attempt("decide", id, (signal) =>
          this.policy.decide(structuredClone(view), signal),
        );
        if (!active()) return;
        if (!validDecision(choice, view)) return set("skip");
        db.prepare(
          "UPDATE personal_discovery_candidates SET value=?,timing=?,policy=? WHERE owner=? AND id=?",
        ).run(choice.value, choice.timing, this.policy.version, owner, id);
        if (choice.action === "skip") return set("skip");
        if (choice.action === "later") {
          db.prepare(
            `UPDATE personal_discovery_candidates SET nextAt=?,expires=?,condition=? WHERE owner=? AND id=?`,
          ).run(
            Math.max(store.now() + minute, choice.after),
            choice.by,
            choice.condition,
            owner,
            id,
          );
          return;
        }
        const recent = timeline
          .context(owner, seq)
          .slice(-8)
          .filter((m) => m.replyTo === c.source && m.text.length <= 240 && m.source !== "history")
          .slice(-2)
          .map(({ role, text }) => ({ role, text }));
        const required = c.original ? ["{{topic}}", "{{original}}"] : ["{{topic}}"];
        const { value: draft } = await budget.attempt("compose", id, (signal) =>
          this.policy.compose({ ...structuredClone(view), recent, required }, signal),
        );
        if (!active()) return;
        const text = groundedText(draft, id, t, c.original ? JSON.parse(c.original) : undefined);
        if (!text) return set("skip");
        const { value: check } = await budget.attempt("verify", id, (signal) =>
          this.policy.verify({ ...structuredClone(view), text }, signal),
        );
        if (!active()) return;
        if (check?.grounded !== true || check.evidence !== id || check.text !== text)
          return set("skip");
        if (!(await this.checkOriginal(t, c, run, budget))) return set("changed");
        return store.write(() => {
          if (run.stopped() || !active()) return;
          const message = timeline.publish(owner, `discovery:${id}`, text, "opening", c.source);
          this.research.presence.claim(owner, t.family, message.id, message.seq);
          db.prepare(`UPDATE personal_discovery_candidates SET state='published',message=?,checked=?
            WHERE owner=? AND id=?`).run(message.id, store.now(), owner, id);
          return message;
        });
      } catch (error) {
        if (error instanceof Halt && error.reason === "budget") set("budget");
      } finally {
        if (db.isOpen)
          db.prepare(`UPDATE personal_discovery_candidates SET trace=?,
          nextAt=MAX(nextAt,?) WHERE owner=? AND id=?`).run(
            JSON.stringify(budget.attempts),
            store.now() + minute,
            owner,
            id,
          );
      }
    });
  }

  private published(m: Message) {
    return this.interests.store.db
      .prepare("SELECT * FROM personal_discovery_candidates WHERE owner=? AND message=?")
      .get(m.owner, m.id) as unknown as Candidate | undefined;
  }

  eligible(m: Message) {
    const c = this.published(m);
    if (!c) return;
    if (
      c.state !== "published" ||
      m.kind !== "opening" ||
      !this.current(c, true) ||
      this.interests.timeline.get(m.owner, m.id)?.kind !== "opening"
    )
      return "skip" as const;
    return this.busy(m.owner) || !this.research.presence.idle(m.owner, m.id)
      ? ("later" as const)
      : ("send" as const);
  }

  async recheck(m: Message, options: ResearchOptions) {
    const c = this.published(m);
    if (!c) return;
    const local = this.eligible(m);
    if (local !== "send" || !c.original) return local;
    const t = this.current(c, true);
    if (!t) return "skip" as const;
    const status = await this.research.session(
      t,
      `delivery-${m.id}`,
      { ...options, deadline: c.expires },
      async (run) => {
        const budget = researchBudget(run, this.provider?.units);
        if (!(await this.checkOriginal(t, c, run, budget))) {
          this.interests.store.db
            .prepare(
              "UPDATE personal_discovery_candidates SET state='changed' WHERE owner=? AND id=?",
            )
            .run(m.owner, c.id);
          return "skip" as const;
        }
        return this.eligible(m);
      },
    );
    return status ?? ("later" as const);
  }
}
