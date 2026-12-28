import type { DatabaseSync } from "node:sqlite";
import {
  type Change,
  familyOf,
  normalize,
  ownerSpan,
  semanticQuestion,
  validEvidence,
  validLabel,
} from "./interest-evidence.ts";
import { ownerSource } from "./owner-source.ts";
import type { InterestDirective } from "./proactive.ts";
import { digest } from "./store.ts";
import type { Timeline } from "./timeline.ts";
import type { Message } from "./types.ts";

/** Install lazily so pre-existing memory archives still have a complete schema. */
export function installInterestHolds(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS personal_memory_interest_holds (
    owner TEXT NOT NULL,seq INTEGER NOT NULL,part INTEGER NOT NULL,version INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('fact','interest')),
    start INTEGER,end INTEGER,control TEXT,matter TEXT,settledBy INTEGER,
    PRIMARY KEY(owner,seq,part), FOREIGN KEY(owner,seq) REFERENCES personal_inbox(owner,seq),
    FOREIGN KEY(owner,settledBy) REFERENCES personal_inbox(owner,seq),
    CHECK(settledBy IS NULL OR settledBy>seq))`);
}

function installed(db: DatabaseSync) {
  return db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='personal_memory_interest_holds'",
    )
    .get();
}

function changeKey(c: Change) {
  switch (c?.kind) {
    case "resume":
    case "stop":
    case "forget":
    case "quiet":
      return [c.kind];
    case "pause":
      if (c.until === undefined || Number.isSafeInteger(c.until)) return [c.kind, c.until];
      return;
    case "exclude":
      if ("employer" in c)
        return validLabel(c.employer) ? [c.kind, "employer", c.employer] : undefined;
      if (validLabel(c.item)) return [c.kind, "item", c.item];
      return;
    case "resolve":
      if (typeof c.item === "string" && c.item && c.item.length <= 512) return [c.kind, c.item];
  }
}

type Proof = { control: string; matter: string | null; span: readonly [number, number] };

/** A missing target or an ambiguous change must remain a separate, unmatchable hold. */
function proofs(input: Message, d?: InterestDirective, target?: string): (Proof | undefined)[] {
  if (d?.op === "watch" && d.evidence?.kind === "watch" && validEvidence(input, d.evidence)) {
    const e = d.evidence;
    return [
      {
        control: digest(
          JSON.stringify([
            "watch",
            e.topic,
            familyOf(e),
            semanticQuestion(e),
            e.until,
            e.filters?.direct,
            e.filters?.exclude,
            e.exclusions,
          ]),
        ),
        matter: digest(normalize(e.matter)),
        span: e.span,
      },
    ];
  }
  if (
    d?.op !== "change" ||
    !target ||
    !validLabel(d.topic) ||
    !ownerSpan(input.text, d.span) ||
    (d.matter !== undefined && !validLabel(d.matter)) ||
    !Array.isArray(d.changes) ||
    !d.changes.length ||
    d.changes.length > 12
  )
    return [undefined];
  return d.changes.map((c: Change) => {
    const change = changeKey(c);
    if (!change) return undefined;
    return {
      control: digest(JSON.stringify(["change", d.topic, target, ...change])),
      matter: d.matter === undefined ? null : digest(normalize(d.matter)),
      span: d.span,
    };
  });
}

/** Pin the same topic across state changes. Forgetting and creating the same
 * name again must not let a new interest stand in for the old one. */
export function heldInterestTarget(db: DatabaseSync, owner: string, topic: string) {
  if (!validLabel(topic) || !installed(db)) return;
  const evidence = db
    .prepare(`SELECT e.source,e.version FROM personal_interest_evidence e
    JOIN personal_messages m ON m.owner=e.owner AND m.id=e.source AND m.version=e.version
    WHERE e.owner=? AND e.topic=? AND m.kind!='deleted' ORDER BY m.seq LIMIT 1`)
    .get(owner, topic);
  return evidence ? digest(JSON.stringify([evidence.source, evidence.version])) : undefined;
}

// Older ordinary holds were recorded only on frozen revisions. Recover the
// still-identifiable slots before maintenance can invalidate their source.
export function restoreFactHolds(timeline: Timeline) {
  const { db } = timeline.store;
  const rows = db
    .prepare(`SELECT i.owner,i.seq FROM personal_inbox i
    WHERE i.status='held' AND i.reason IN ('memory unresolved','memory unresolved with interest restriction')
    AND EXISTS (SELECT 1 FROM personal_memory_facts f WHERE f.owner=i.owner
      AND f.endedBy=i.seq AND f.state IN ('conflict','expired'))`)
    .all();
  for (const row of rows) {
    if (
      installed(db) &&
      db
        .prepare("SELECT 1 FROM personal_memory_interest_holds WHERE owner=? AND seq=?")
        .get(row.owner, row.seq)
    )
      continue;
    const input = timeline.at(String(row.owner), Number(row.seq));
    if (input?.role === "owner" && input.kind !== "deleted") recordMemoryHolds(db, input, []);
  }
}

export function recordMemoryHolds(
  db: DatabaseSync,
  input: Message,
  rejected: readonly (InterestDirective | undefined)[],
) {
  installInterestHolds(db);
  const insert = db.prepare(`INSERT INTO personal_memory_interest_holds
    (owner,seq,part,version,kind,start,end,control,matter) VALUES(?,?,?,?,?,?,?,?,?)`);
  const { owner, seq, version } = input;
  let part = 0;
  // Keep a separate slot identity even if a rebuild retires its previous value
  // or the owner says it is still uncertain. Only an actual edit can settle it.
  for (const { scope, key } of db
    .prepare(`SELECT DISTINCT scope,key FROM personal_memory_facts
    WHERE owner=? AND state IN ('conflict','expired') AND endedBy=?`)
    .all(owner, seq))
    insert.run(
      owner,
      seq,
      ++part,
      version,
      "fact",
      null,
      null,
      digest(JSON.stringify([scope, key])),
      null,
    );
  for (const d of rejected) {
    const target = d?.op === "change" ? heldInterestTarget(db, owner, d.topic) : undefined;
    for (const p of proofs(input, d, target))
      insert.run(
        owner,
        seq,
        ++part,
        version,
        "interest",
        p?.span[0] ?? null,
        p?.span[1] ?? null,
        p?.control ?? null,
        p?.matter ?? null,
      );
  }
}

function finish(db: DatabaseSync, owner: string, seq: number) {
  db.prepare(`UPDATE personal_inbox SET status='resolved',actionable=0,reason=CASE reason
      WHEN 'interest unresolved' THEN 'settled memory and interest'
      WHEN 'memory unresolved with interest restriction' THEN 'interest restriction'
      ELSE 'settled memory' END
    WHERE owner=? AND seq=? AND status='held'
    AND reason IN ('memory unresolved','memory unresolved with interest restriction','interest unresolved')
    AND NOT EXISTS (SELECT 1 FROM personal_memory_interest_holds
      WHERE owner=? AND seq=? AND settledBy IS NULL)`).run(owner, seq, owner, seq);
}

export function settleHeldFact(
  db: DatabaseSync,
  input: Message,
  slot: { scope: string; key: string },
  heldBy: number | null = null,
) {
  if (!installed(db)) return;
  const { owner, seq } = input;
  const update = db.prepare(`UPDATE personal_memory_interest_holds SET settledBy=?
    WHERE owner=? AND seq<? AND kind='fact' AND control=? AND settledBy IS NULL
      AND (? IS NULL OR seq=?)
      AND seq IN (SELECT seq FROM personal_inbox WHERE owner=? AND status='held'
        AND reason IN ('memory unresolved','memory unresolved with interest restriction','interest unresolved'))
      RETURNING seq`);
  const target = digest(JSON.stringify([slot.scope, slot.key]));
  for (const row of update.all(seq, owner, seq, target, heldBy, heldBy, owner))
    finish(db, owner, Number(row.seq));
}

/** Called after the foreground change succeeds, in the same writer transaction. */
export function settleHeldInterest(
  timeline: Timeline,
  input: Message,
  applied: InterestDirective,
  target?: string,
) {
  const { store } = timeline;
  const { db } = store;
  if (!db.isTransaction || !installed(db)) return;
  const { owner } = input;
  const fresh = ownerSource(timeline, owner, input.id);
  if (!fresh || fresh.seq !== store.head(owner).latest) return;
  const matches = db.prepare(`SELECT h.seq,h.part,h.matter FROM personal_memory_interest_holds h
    JOIN personal_inbox i USING(owner,seq) JOIN personal_messages m USING(owner,seq)
    WHERE h.owner=? AND h.seq<? AND h.kind='interest' AND h.control=? AND (h.matter IS NULL OR ? IS NULL OR h.matter=?)
      AND h.settledBy IS NULL AND i.status='held' AND i.reason='interest unresolved'
      AND m.version=h.version AND m.role='owner' AND m.kind!='deleted'
      AND (? IS NULL OR m.id=? OR EXISTS (
        SELECT 1 FROM personal_messages r WHERE r.owner=m.owner AND r.id=? AND r.replyTo=m.id
        AND r.kind='status' AND r.eventKey='assistant:memory-pause:'||m.id))
    LIMIT 2`);
  const ref = fresh.replyTo ?? null;
  for (const p of proofs(fresh, applied, target)) {
    if (!p) continue;
    const rows = matches.all(owner, fresh.seq, p.control, p.matter, p.matter, ref, ref, ref);
    if (rows.length !== 1 || (rows[0].matter !== null && p.matter === null)) continue;
    const { seq, part } = rows[0];
    db.prepare(`UPDATE personal_memory_interest_holds SET settledBy=?
      WHERE owner=? AND seq=? AND part=? AND settledBy IS NULL`).run(fresh.seq, owner, seq, part);
    finish(db, owner, Number(seq));
  }
}
