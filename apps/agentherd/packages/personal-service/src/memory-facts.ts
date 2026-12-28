import { normalize, ownerSpan, validLabel } from "./interest-evidence.ts";
import { settleHeldFact } from "./interest-holds.ts";
import { derivedCopy, ownerSource } from "./owner-source.ts";
import { digest, key, type PersonalStore } from "./store.ts";
import type { Timeline } from "./timeline.ts";
import type { Message } from "./types.ts";

export interface MemorySlot {
  scope: string;
  key: string;
}
export interface MemoryProposal extends MemorySlot {
  matter: string;
  subject: "self" | "third-party" | "hypothetical" | "quotation";
  reported: boolean;
  span: readonly [number, number];
  until?: number;
}
export interface MemoryDirective extends MemoryProposal {
  op: "remember" | "correct" | "withdraw" | "forget" | "conflict" | "why";
}
export interface MemoryQuery {
  scope: string;
  keys?: readonly string[];
  through?: number;
  limit?: number;
}
export interface MemoryOrigin {
  owner: string;
  id: string;
  version: number;
}
export interface ImportedMemoryOrigin {
  id: string;
  version: number;
  origin: MemoryOrigin;
}
export interface MemoryCopy {
  kind: "sync" | "summary" | "import" | "index";
  id: string;
}
type State =
  | "active"
  | "superseded"
  | "withdrawn"
  | "conflict"
  | "expired"
  | "invalid"
  | "suggested";
interface Revision extends MemorySlot {
  source: string;
  version: number;
  seq: number;
  at: number;
  start: number;
  end: number;
  matter: string;
  until: number | null;
  state: State;
  endedBy: number | null;
}

const schema = `
CREATE TABLE IF NOT EXISTS personal_memory_facts (
  owner TEXT NOT NULL, scope TEXT NOT NULL, key TEXT NOT NULL, source TEXT NOT NULL,
  version INTEGER NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL,
  start INTEGER NOT NULL, end INTEGER NOT NULL, matter TEXT NOT NULL,
  until INTEGER, state TEXT NOT NULL, endedBy INTEGER,
  PRIMARY KEY(owner,scope,key,seq), FOREIGN KEY(owner,source) REFERENCES personal_messages(owner,id));
CREATE INDEX IF NOT EXISTS memory_by_source ON personal_memory_facts(owner,source);
CREATE UNIQUE INDEX IF NOT EXISTS memory_current ON personal_memory_facts(owner,scope,key) WHERE state='active';
CREATE TABLE IF NOT EXISTS personal_memory_links (
  owner TEXT NOT NULL, kind TEXT NOT NULL, copy TEXT NOT NULL, source TEXT NOT NULL, version INTEGER NOT NULL,
  PRIMARY KEY(owner,kind,copy), FOREIGN KEY(owner,source) REFERENCES personal_messages(owner,id));
CREATE TABLE IF NOT EXISTS personal_memory_markers (
  owner TEXT NOT NULL, marker TEXT NOT NULL, through INTEGER NOT NULL, PRIMARY KEY(owner,marker));`;
const marker = (slot: MemorySlot) =>
  digest(JSON.stringify(["slot", normalize(slot.scope), normalize(slot.key)]));
const sourceMarker = (id: string) => digest(JSON.stringify(["source", id]));
const contextMarker = (id: string) => digest(JSON.stringify(["context", id]));
const revisionKey = (row: Revision) => JSON.stringify([row.key, row.seq]);
const validSlot = (slot: MemorySlot) => validLabel(slot?.scope) && validLabel(slot?.key);

function supported(m: Message, p: MemoryProposal) {
  return (
    validSlot(p) &&
    validLabel(p.matter) &&
    p.subject === "self" &&
    p.reported === false &&
    ownerSpan(m.text, p.span) &&
    p.span[1] - p.span[0] <= 512 &&
    (p.until === undefined || (Number.isSafeInteger(p.until) && p.until > m.at))
  );
}

/** Keep offsets, not a second copy of the owner's words. The ledger, not an
 * embedding or summary, is authoritative for every read and index rebuild. */
export class MemoryFacts {
  readonly store: PersonalStore;
  readonly timeline: Timeline;
  constructor(store: PersonalStore, timeline: Timeline) {
    if (timeline.store !== store) throw Error("timeline mismatch");
    this.store = store;
    this.timeline = timeline;
    store.db.exec(schema);
  }

  private mark(owner: string, id: string, through: number) {
    this.store.db
      .prepare(`INSERT INTO personal_memory_markers VALUES(?,?,?)
      ON CONFLICT(owner,marker) DO UPDATE SET through=MAX(through,excluded.through)`)
      .run(owner, id, through);
  }
  private blocked(owner: string, id: string, seq: number) {
    return !!this.store.db
      .prepare("SELECT 1 FROM personal_memory_markers WHERE owner=? AND marker=? AND through>=?")
      .get(owner, id, seq);
  }

  /** A trusted adapter supplies the original identity. Equal text proves nothing. */
  link(owner: string, copy: MemoryCopy, origin: MemoryOrigin) {
    if (
      !origin ||
      origin.owner !== owner ||
      origin.id === copy?.id ||
      !["sync", "summary", "import", "index"].includes(copy?.kind)
    )
      return false;
    const m = ownerSource(this.timeline, owner, origin.id);
    if (!m || m.version !== origin.version || this.blocked(owner, sourceMarker(m.id), m.seq))
      return false;
    const { db } = this.store;
    const identity = digest(key(copy.id));
    if (this.blocked(owner, `copy:${identity}`, 0)) return false;
    db.prepare("INSERT OR IGNORE INTO personal_memory_links VALUES(?,?,?,?,?)").run(
      owner,
      copy.kind,
      identity,
      m.id,
      m.version,
    );
    return !!db
      .prepare(
        "SELECT 1 FROM personal_memory_links WHERE owner=? AND kind=? AND copy=? AND source=? AND version=?",
      )
      .get(owner, copy.kind, identity, m.id, m.version);
  }

  trace(owner: string, copy: MemoryCopy) {
    const row = this.store.db
      .prepare(
        "SELECT source,version FROM personal_memory_links WHERE owner=? AND kind=? AND copy=?",
      )
      .get(owner, copy.kind, digest(key(copy.id)));
    if (!row || this.timeline.get(owner, copy.id)?.kind === "deleted") return;
    const m = ownerSource(this.timeline, owner, String(row.source));
    if (!m || m.version !== row.version || this.blocked(owner, sourceMarker(m.id), m.seq)) return;
    return {
      owner,
      id: m.id,
      seq: m.seq,
      version: m.version,
      at: m.at,
      role: m.role,
      source: m.source,
    };
  }

  explain(owner: string, slot: MemorySlot) {
    if (!validSlot(slot)) return [];
    const rows = this.store.db
      .prepare(`SELECT scope,key,source,version,seq,at,start,end,matter,until,state,endedBy
      FROM personal_memory_facts WHERE owner=? AND scope=? AND key=? ORDER BY seq`)
      .all(owner, normalize(slot.scope), normalize(slot.key)) as unknown as Revision[];
    for (const row of rows) this.refresh(owner, row);
    return rows;
  }

  private refresh(owner: string, row: Revision) {
    if (!["active", "suggested", "conflict"].includes(row.state)) return;
    if (!this.original(owner, row)) {
      row.state = "invalid";
      const change = this.store.db
        .prepare(`SELECT seq FROM personal_messages WHERE owner=? AND replyTo=? AND seq>?
        AND kind IN ('deleted','correction') ORDER BY seq LIMIT 1`)
        .get(owner, row.source, row.seq);
      row.endedBy = change ? Number(change.seq) : null;
    } else if (row.until !== null && row.until <= this.store.now()) row.state = "expired";
  }

  private original(owner: string, row: Revision) {
    const m = ownerSource(this.timeline, owner, row.source, "fact");
    if (
      !m ||
      m.seq !== row.seq ||
      m.at !== row.at ||
      m.version !== row.version ||
      this.blocked(owner, marker(row), row.seq) ||
      !ownerSpan(m.text, [row.start, row.end])
    )
      return;
    return m;
  }

  /** Match the same original assertion, without crossing a scope or adjacent span. */
  private affected(owner: string, slot: MemorySlot) {
    const rows = this.store.db
      .prepare(`SELECT a.*, f.matter AS originalMatter FROM personal_memory_facts f
        JOIN personal_memory_facts a ON a.owner=f.owner AND a.scope=f.scope
        AND a.source=f.source AND a.version=f.version AND a.start<f.end AND a.end>f.start
        WHERE f.owner=? AND f.scope=? AND f.key=?`)
      .all(owner, normalize(slot.scope), normalize(slot.key)) as unknown as (Revision & {
      originalMatter: string;
    })[];
    const matching = rows.filter((r) => normalize(r.matter) === normalize(r.originalMatter));
    // Historical aliases still matter for erasure. A disputed sibling, however,
    // belongs to this edit only while both names point to the same frozen assertion.
    const name = normalize(slot.key);
    const now = this.store.now();
    const live = (r: Revision) => (r.until === null || r.until > now) && this.original(owner, r);
    const direct = matching.find(
      (r) => r.key === name && r.state === "conflict" && r.endedBy !== null && live(r),
    );
    return matching.filter(
      (r) =>
        r.key === name ||
        r.state !== "conflict" ||
        r.endedBy === null ||
        (direct && r.seq === direct.seq && r.endedBy === direct.endedBy && live(r)),
    );
  }

  recall(owner: string, query: MemoryQuery) {
    return this.select(owner, query);
  }

  private select(owner: string, query: MemoryQuery, omitted?: ReadonlySet<string>) {
    const { scope, keys, limit = 4, through = Number.MAX_SAFE_INTEGER } = query;
    if (
      !validLabel(scope) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 8 ||
      !Number.isSafeInteger(through) ||
      through < 1 ||
      (keys !== undefined && (!Array.isArray(keys) || keys.length > 32 || !keys.every(validLabel)))
    )
      return [];
    const selected = keys?.map(normalize);
    if (selected?.length === 0) return [];
    const rows = this.store.db
      .prepare(`SELECT * FROM personal_memory_facts
      WHERE owner=? AND scope=? AND state='active' AND seq<=? AND (until IS NULL OR until>?)
      ${selected ? `AND key IN (${selected.map(() => "?").join(",")})` : ""}
      ORDER BY seq DESC,key`)
      .iterate(owner, normalize(scope), through, this.store.now(), ...(selected ?? []));
    const matches = [];
    for (const value of rows) {
      const row = value as unknown as Revision;
      if (omitted?.has(revisionKey(row))) continue;
      const m = this.original(owner, row);
      if (!m) continue;
      matches.push({
        owner,
        scope: row.scope,
        key: row.key,
        matter: row.matter,
        source: m.id,
        channel: m.source,
        role: m.role,
        seq: m.seq,
        version: m.version,
        at: m.at,
        span: [row.start, row.end] as const,
        text: m.text.slice(row.start, row.end),
      });
      if (matches.length === limit) break;
    }
    return matches;
  }

  /** Preview only the admitted input. The reply transaction commits the edits. */
  preview(input: Message, query: MemoryQuery, changes: readonly MemoryDirective[] = []) {
    if (
      !validLabel(query?.scope) ||
      (query.limit !== undefined &&
        (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > 8)) ||
      (query.keys !== undefined &&
        (!Array.isArray(query.keys) || query.keys.length > 32 || !query.keys.every(validLabel)))
    )
      return [];
    const { owner, seq } = input;
    const m = ownerSource(this.timeline, owner, input.id, "foreground");
    if (!m || m.seq !== seq || this.store.head(owner).latest !== seq) return [];
    const edits = changes.filter(
      (d) => supported(m, d) && d.op !== "why" && normalize(d.scope) === normalize(query.scope),
    );
    const omitted = new Set(edits.flatMap((d) => this.affected(owner, d).map(revisionKey)));
    const current = this.select(owner, { ...query, through: seq }, omitted);
    return [
      ...edits.flatMap((d) => {
        if (
          (query.keys && !query.keys.map(normalize).includes(normalize(d.key))) ||
          !["remember", "correct"].includes(d.op) ||
          (d.until !== undefined && d.until <= this.store.now())
        )
          return [];
        return [
          {
            owner,
            scope: normalize(d.scope),
            key: normalize(d.key),
            matter: d.matter,
            source: m.id,
            channel: m.source,
            role: m.role,
            seq,
            version: m.version,
            at: m.at,
            span: d.span,
            text: m.text.slice(...d.span),
          },
        ];
      }),
      ...current,
    ].slice(0, query.limit ?? 4);
  }

  /** Persist only the identity of a memory-dependent turn. Keep the archive intact. */
  omitFromContext(m: Message) {
    this.mark(m.owner, contextMarker(m.id), m.seq);
  }

  /** Chat and backups retain their original text. A derived cache or a reply to a
   * retired fact cannot smuggle it back through the automatic prompt or history tool. */
  visible(rows: readonly Message[], current?: number) {
    const seen = new Map<string, boolean>();
    const eligible = (m: Message, depth = 0): boolean => {
      if (depth > 32) return false;
      if (m.seq === current) return true;
      const id = JSON.stringify([m.owner, m.id]);
      if (seen.has(id)) return seen.get(id) === true;
      seen.set(id, false);
      if (
        m.kind === "deleted" ||
        m.source === "history" ||
        this.blocked(m.owner, sourceMarker(m.id), m.seq) ||
        this.blocked(m.owner, contextMarker(m.id), m.seq) ||
        this.store.db
          .prepare(
            "SELECT 1 FROM personal_memory_facts WHERE owner=? AND source=? AND state!='suggested'",
          )
          .get(m.owner, m.id) ||
        derivedCopy(this.store, m.owner, m.id)
      )
        return false;
      if (m.replyTo) {
        const parent = this.timeline.get(m.owner, m.replyTo);
        if (!parent || parent.seq >= m.seq || !eligible(parent, depth + 1)) return false;
      }
      seen.set(id, true);
      return true;
    };
    return rows.filter((m) => eligible(m));
  }

  private insert(m: Message, p: MemoryProposal, state: State) {
    this.store.db
      .prepare(`INSERT OR IGNORE INTO personal_memory_facts
      (owner,scope,key,source,version,seq,at,start,end,matter,until,state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        m.owner,
        normalize(p.scope),
        normalize(p.key),
        m.id,
        m.version,
        m.seq,
        m.at,
        p.span[0],
        p.span[1],
        p.matter,
        p.until ?? null,
        state,
      );
  }

  /** A tool-free extractor can suggest a merge. It cannot edit an owner fact. */
  protected suggest(m: Message, p: MemoryProposal) {
    if (
      !supported(m, p) ||
      this.blocked(m.owner, sourceMarker(m.id), m.seq) ||
      this.blocked(m.owner, marker(p), m.seq) ||
      this.explain(m.owner, p).some(
        (r) => r.seq >= m.seq || r.state === "active" || r.state === "conflict",
      ) ||
      (p.until !== undefined && p.until <= this.store.now())
    )
      return;
    this.insert(m, p, "suggested");
  }

  /** An untrusted replay can suspend an existing assertion, never replace or erase it. */
  hold(input: Message, directives: readonly MemoryDirective[]) {
    if (!Array.isArray(directives) || directives.length > 12) throw Error("invalid memory changes");
    const { owner, seq } = input;
    const source = this.timeline.at(owner, seq);
    if (
      !this.store.db.isTransaction ||
      !source ||
      source.id !== input.id ||
      source.role !== "owner" ||
      source.kind === "deleted" ||
      !this.store.db
        .prepare(`SELECT 1 FROM personal_inbox WHERE owner=? AND seq=?
          AND status IN ('pending','processing') AND (actionable=1 OR reason='recovered')`)
        .get(owner, seq)
    )
      throw Error("inactive memory hold");
    const update =
      this.store.db.prepare(`UPDATE personal_memory_facts SET state='conflict',endedBy=?
      WHERE owner=? AND scope=? AND key=? AND seq=? AND state='active'`);
    let held = false;
    for (const d of directives) {
      if (!supported(source, d) || d.op === "why") continue;
      for (const row of this.affected(owner, d)) {
        if (row.seq < seq && update.run(seq, owner, row.scope, row.key, row.seq).changes)
          held = true;
      }
    }
    if (held) {
      this.omitFromContext(input);
      this.store.changedFor(owner);
    }
    return held;
  }

  /** Only the dispatcher can consume an older input while resolving its ordered batch. */
  applyEarlier(input: Message, through: number, directives: readonly MemoryDirective[]) {
    if (!Array.isArray(directives) || directives.length > 12) throw Error("invalid memory changes");
    const edits = directives.filter((d) =>
      ["correct", "withdraw", "forget", "conflict"].includes(d.op),
    );
    if (!edits.length) return "";
    const { owner, id, seq } = input;
    if (
      seq >= through ||
      !this.store.db.isTransaction ||
      this.timeline.at(owner, seq)?.id !== id ||
      !this.store.db
        .prepare(`UPDATE personal_inbox SET status='processing'
        WHERE owner=? AND seq=? AND status IN ('pending','processing') AND actionable=1 AND reason IS NULL
        AND EXISTS (SELECT 1 FROM personal_inbox WHERE owner=? AND seq=? AND status='processing')`)
        .run(owner, seq, owner, through).changes
    )
      throw Error("inactive earlier input");
    return this.applyChanges(owner, id, edits, through);
  }

  apply(owner: string, id: string, directives: readonly MemoryDirective[]) {
    return this.applyChanges(owner, id, directives);
  }

  private applyChanges(
    owner: string,
    id: string,
    directives: readonly MemoryDirective[],
    through?: number,
  ) {
    if (!Array.isArray(directives) || !directives.length || directives.length > 12)
      throw Error("invalid memory changes");
    return this.store.write(() => {
      const m = ownerSource(this.timeline, owner, id, "foreground");
      if (
        !m ||
        this.store.head(owner).latest !== (through ?? m.seq) ||
        this.blocked(owner, sourceMarker(id), m.seq)
      )
        throw Error("inactive owner input");
      const { db } = this.store;
      const receipts: string[] = [];
      const seen = new Set<string>();
      const holds = new Set<number>();
      for (const d of directives) {
        if (!supported(m, d)) continue;
        if (
          !["remember", "correct", "withdraw", "forget", "conflict", "why"].includes(d.op) ||
          seen.has(marker(d)) ||
          this.blocked(owner, marker(d), m.seq)
        )
          throw Error("unverified memory change");
        seen.add(marker(d));
        const scope = normalize(d.scope),
          name = normalize(d.key);
        this.omitFromContext(m);
        if (d.op === "why") {
          const fact = this.recall(owner, { scope, keys: [name], through: m.seq })[0];
          receipts.push(
            fact
              ? `依据是你在第 ${fact.seq} 条消息里说的「${fact.text}」。`
              : "没有仍可核对的本人原话。",
          );
          continue;
        }
        const rows = this.affected(owner, d);
        if (rows.some((r) => r.seq >= m.seq)) throw Error("stale memory change");
        // An explicit edit can still answer its slot after a rebuild or a new
        // conflict. An alias can answer only the hold that froze this revision.
        if (d.op !== "conflict") settleHeldFact(db, m, { scope, key: name });
        for (const r of rows) {
          if (r.state !== "conflict" || r.endedBy === null) continue;
          holds.add(r.endedBy);
          if (d.op !== "conflict" && r.key !== name) settleHeldFact(db, m, r, r.endedBy);
        }
        if (d.op === "forget") {
          for (const row of rows) {
            db.prepare(
              "DELETE FROM personal_memory_facts WHERE owner=? AND scope=? AND key=? AND seq=?",
            ).run(owner, row.scope, row.key, row.seq);
            this.mark(owner, marker(row), row.seq);
            this.mark(owner, sourceMarker(row.source), m.seq);
            for (const link of db
              .prepare("SELECT copy FROM personal_memory_links WHERE owner=? AND source=?")
              .all(owner, row.source))
              this.mark(owner, `copy:${link.copy}`, m.seq);
            db.prepare("DELETE FROM personal_memory_links WHERE owner=? AND source=?").run(
              owner,
              row.source,
            );
          }
          this.mark(owner, marker(d), m.seq);
          receipts.push("已忘掉这项记忆及其派生索引。原对话、已有备份和外部副本仍保留。");
          continue;
        }
        const state = d.op === "withdraw" ? "withdrawn" : "superseded";
        for (const row of rows)
          db.prepare(`UPDATE personal_memory_facts SET state=?,endedBy=?
            WHERE owner=? AND scope=? AND key=? AND seq=? AND state IN ('active','conflict','suggested')`).run(
            state,
            m.seq,
            owner,
            row.scope,
            row.key,
            row.seq,
          );
        if (d.op === "withdraw") {
          this.mark(owner, marker(d), m.seq);
          receipts.push("已撤回这项记忆。");
        } else {
          this.insert(m, d, d.op === "conflict" ? "conflict" : "active");
          receipts.push(
            d.op === "conflict"
              ? "这项条件有冲突，暂不采用。"
              : d.op === "correct"
                ? "已更正这项记忆。"
                : "已记下这项条件。",
          );
        }
      }
      // A recovered multi-slot instruction stays held until all affected slots are settled.
      for (const seq of holds)
        db.prepare(`UPDATE personal_inbox SET status='resolved', reason=CASE
          WHEN reason='memory unresolved with interest restriction' THEN 'interest restriction' ELSE reason END
          WHERE owner=? AND seq=? AND status='held'
          AND reason IN ('memory unresolved','memory unresolved with interest restriction') AND NOT EXISTS (
            SELECT 1 FROM personal_memory_facts WHERE owner=? AND state='conflict' AND endedBy=?)`).run(
          owner,
          seq,
          owner,
          seq,
        );
      this.store.changedFor(owner);
      return receipts.join("\n");
    });
  }

  /** Never choose an older revision when a newer source disappears. */
  rebuild(owner: string) {
    return this.store.write(() => {
      const { db } = this.store;
      const rows = db
        .prepare(
          `SELECT * FROM personal_memory_facts WHERE owner=? AND state IN ('active','suggested','conflict')`,
        )
        .all(owner) as unknown as Revision[];
      let retired = 0;
      for (const row of rows) {
        this.refresh(owner, row);
        if (row.state !== "invalid" && row.state !== "expired") continue;
        retired += Number(
          db
            .prepare(
              "UPDATE personal_memory_facts SET state=?,endedBy=? WHERE owner=? AND scope=? AND key=? AND seq=?",
            )
            .run(row.state, row.endedBy, owner, row.scope, row.key, row.seq).changes,
        );
      }
      return { checked: rows.length, retired };
    });
  }
}
