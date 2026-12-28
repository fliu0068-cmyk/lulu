import type { DatabaseSync } from "node:sqlite";
import { normalize } from "./interest-evidence.ts";
import type { Topic } from "./interests.ts";
import type { PublicFact, SourceEvidence } from "./public-evidence.ts";
import type { ResearchReport } from "./public-research.ts";
import { digest } from "./store.ts";

// A missing edition never matches an edition digest, even when a correction names a plausible version.
const missing = (proof: string) => `missing:${proof}`;

function recordedProofs(trace: string) {
  try {
    const attempts: ResearchReport["attempts"] = JSON.parse(trace);
    return attempts.flatMap(({ source }) =>
      source?.proof && /^[a-f0-9]{64}$/u.test(source.proof) ? [source.proof] : [],
    );
  } catch {
    return [];
  }
}

export function installDiscoveryAssertions(db: DatabaseSync) {
  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='personal_discovery_assertions'",
      )
      .get()
  )
    return;
  db.exec(`CREATE TABLE personal_discovery_assertions (
    owner TEXT NOT NULL, topic TEXT NOT NULL, subject TEXT NOT NULL, field TEXT NOT NULL,
    edition TEXT NOT NULL, value TEXT NOT NULL, replaces TEXT NOT NULL,
    PRIMARY KEY(owner,topic,subject,field,edition,value,replaces),
    FOREIGN KEY(owner,topic) REFERENCES personal_interests(owner,topic) ON DELETE CASCADE
  ) WITHOUT ROWID`);
  // Older databases kept selected facts only. Import those once without guessing omitted clauses.
  const previous =
    db.prepare(`SELECT owner,topic,version,found,state,original FROM personal_discovery_candidates
    WHERE original IS NOT NULL AND state IN ('waiting','published','conflict')`);
  const disputes = db.prepare(`SELECT trace FROM personal_discovery_rounds
    WHERE owner=? AND topic=? AND version=? AND started>=? AND result='conflict'`);
  for (const row of previous.iterate()) {
    const source: SourceEvidence = JSON.parse(String(row.original));
    const scope = { owner: String(row.owner), topic: String(row.topic) };
    const assertions = discoveryAssertions(db, scope);
    assertions.record(source);
    if (row.state !== "conflict") continue;
    const pending = new Set<string>();
    for (const round of disputes.iterate(row.owner, row.topic, row.version, row.found)) {
      const proofs = recordedProofs(String(round.trace));
      if (!proofs.length) pending.add("");
      for (const proof of proofs) if (proof !== source.proof) pending.add(proof);
    }
    // With no trace, no future read can establish the identity of the lost original.
    if (!pending.size) pending.add("");
    for (const proof of pending) assertions.hold(source, proof);
  }
}

const edition = (publisher: string, version: string) =>
  digest(JSON.stringify([publisher, version]));

/** Only compare assertions. A digest cannot supply a missing fact, quote or model input. */
export function discoveryAssertions(
  db: DatabaseSync,
  { owner, topic }: Pick<Topic, "owner" | "topic">,
) {
  const insert = db.prepare(`INSERT OR IGNORE INTO personal_discovery_assertions
    (owner,topic,subject,field,edition,value,replaces) VALUES(?,?,?,?,?,?,?)`);
  const find = db.prepare(`SELECT edition,value,replaces FROM personal_discovery_assertions
    WHERE owner=? AND topic=? AND subject=? AND field=?`);

  const recover = db.prepare(`DELETE FROM personal_discovery_assertions
    WHERE owner=? AND topic=? AND subject=? AND field=? AND edition=?`);

  function hold(source: SourceEvidence, proof: string) {
    const subject = digest(normalize(source.subject));
    for (const { field } of source.facts)
      insert.run(owner, topic, subject, normalize(field), missing(proof), "", "");
  }

  function record(evidence: SourceEvidence, checkedPassage?: readonly PublicFact[]) {
    const subject = digest(normalize(evidence.subject));
    const key = edition(evidence.publisher, evidence.version);
    // Only a fresh inspection can replace a hold. The excerpt also settles which
    // requested fields it never mentioned. A later watch may ask about fewer fields.
    if (checkedPassage) {
      const fields = [...evidence.unknown, ...evidence.facts.map((fact) => fact.field)];
      for (const field of fields)
        recover.run(owner, topic, subject, normalize(field), missing(evidence.proof));
    }
    // A passage omitted by extraction can veto. It cannot remove an earlier veto.
    const replaces =
      evidence.supersedes && !evidence.issue && !evidence.unknown.length
        ? edition(evidence.publisher, evidence.supersedes)
        : "";
    for (const { field, value } of checkedPassage ?? evidence.facts)
      insert.run(owner, topic, subject, normalize(field), key, digest(value), replaces);
  }

  function issue(source: SourceEvidence) {
    const subject = digest(normalize(source.subject));
    const key = edition(source.publisher, source.version);
    for (const { field, value } of source.facts) {
      const rows = find.all(owner, topic, subject, normalize(field));
      const replaced = new Set(rows.map((row) => row.replaces));
      if (replaced.has(key)) return "superseded";
      const expected = digest(value);
      if (rows.some((row) => !replaced.has(row.edition) && row.value !== expected))
        return "conflict";
    }
  }

  return { record, hold, issue };
}
