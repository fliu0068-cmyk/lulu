import type { DatabaseSync } from "node:sqlite";
import { normalize } from "./interest-evidence.ts";
import type { Topic } from "./interests.ts";
import type { PublicFact, SourceEvidence } from "./public-evidence.ts";
import type { ResearchReport } from "./public-research.ts";
import { digest } from "./store.ts";

// A missing edition never matches an edition digest, even when a correction names a plausible version.
const missing = (proof: string) => `missing:${proof}`;
function assertionSubject(source: SourceEvidence) {
  return digest(
    source.publication ? JSON.stringify(["publication", source.url]) : normalize(source.subject),
  );
}
const validProof = /^[a-f0-9]{64}$/u;
const originalValue = (value: string) => `expected:${digest(value)}`;

function recordedProofs(trace: string) {
  try {
    const attempts: ResearchReport["attempts"] = JSON.parse(trace);
    return attempts.flatMap(({ source }) =>
      source?.proof && validProof.test(source.proof) ? [source.proof] : [],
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
    db.prepare(`SELECT id,owner,topic,version,found,state,original FROM personal_discovery_candidates
    WHERE original IS NOT NULL AND state IN ('waiting','published','conflict')`);
  const disputes = db.prepare(`SELECT id,trace FROM personal_discovery_rounds
    WHERE owner=? AND topic=? AND version=? AND started>=? AND result='conflict'`);
  for (const row of previous.iterate()) {
    const source: SourceEvidence = JSON.parse(String(row.original));
    const scope = { owner: String(row.owner), topic: String(row.topic) };
    const assertions = discoveryAssertions(db, scope);
    assertions.record(source);
    if (row.state !== "conflict") continue;
    let traced = false;
    for (const round of disputes.iterate(row.owner, row.topic, row.version, row.found)) {
      traced = true;
      const proofs = new Set(recordedProofs(String(round.trace)));
      proofs.delete(source.proof);
      if (!proofs.size) proofs.add("");
      for (const proof of proofs) assertions.hold(source, proof, String(row.id), String(round.id));
    }
    // With no trace, no future read can establish the identity of the lost original.
    if (!traced) assertions.hold(source, "");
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

  // For a provisional row, replaces is a trace key, never an edition digest.
  // The initial value records the candidate's field digest at the time of the dispute.
  const pending = db.prepare(`SELECT subject,field,value,replaces AS trace
    FROM personal_discovery_assertions WHERE owner=? AND topic=? AND edition=?
    AND replaces GLOB 'trace:?*'`);
  const recover = db.prepare(`DELETE FROM personal_discovery_assertions
    WHERE owner=? AND topic=? AND subject=? AND field=? AND replaces=? AND edition=?`);
  const another = db.prepare(`SELECT 1 FROM personal_discovery_assertions
    WHERE owner=? AND topic=? AND subject=? AND field=? AND replaces=? AND edition<>? LIMIT 1`);
  const checked = db.prepare(`UPDATE personal_discovery_assertions SET value='checked'
    WHERE owner=? AND topic=? AND subject=? AND field=? AND replaces=? AND edition=?`);
  const release = db.prepare(`DELETE FROM personal_discovery_assertions
    WHERE owner=? AND topic=? AND subject=? AND replaces=? AND value='checked'`);
  const identified = db.prepare(`UPDATE personal_discovery_assertions SET value='dispute-found'
    WHERE owner=? AND topic=? AND subject=? AND replaces=?`);

  function hold(source: SourceEvidence, proof: string, candidate = source.proof, round = "") {
    const subject = assertionSubject(source);
    const trace = proof ? `trace:${digest(JSON.stringify([candidate, round, source.proof]))}` : "";
    for (const { field, value } of source.facts)
      insert.run(
        owner,
        topic,
        subject,
        normalize(field),
        missing(proof),
        originalValue(value),
        trace,
      );
  }

  function recoverPassage(
    subject: string,
    evidence: SourceEvidence,
    checkedPassage: readonly PublicFact[],
  ) {
    const proof = missing(evidence.proof);
    const matches = pending.all(owner, topic, proof);
    if (!matches.length) return;
    const fields = new Set(
      [...evidence.unknown, ...evidence.facts.map((f) => f.field)].map(normalize),
    );
    const disputed = new Set<string>();
    for (const row of matches) {
      if (!fields.has(String(row.field))) continue;
      const key = [owner, topic, row.subject, row.field, row.trace, proof];
      const same = row.subject === subject;
      if (
        same &&
        String(row.value).startsWith("expected:") &&
        checkedPassage.some(
          ({ field, value }) =>
            normalize(field) === row.field && row.value !== originalValue(value),
        )
      )
        disputed.add(String(row.trace));
      // Keep at least one hold per field until this candidate's own round
      // explains its dispute. An agreeing or unrelated passage cannot do that.
      if (row.value === "dispute-found" || (same && another.get(...key))) recover.run(...key);
      else checked.run(...key);
    }
    for (const trace of disputed) {
      release.run(owner, topic, subject, trace);
      identified.run(owner, topic, subject, trace);
    }
  }

  function record(
    evidence: SourceEvidence,
    checkedPassage?: readonly PublicFact[],
    mode: "checked" | "recover" | "veto" = "checked",
  ) {
    const subject = assertionSubject(evidence);
    const key = edition(evidence.publisher, evidence.version);
    // A failed round can add a veto, but cannot release an old hold or authorize a correction.
    if (
      (mode === "checked" || mode === "recover") &&
      checkedPassage &&
      validProof.test(evidence.proof)
    )
      recoverPassage(subject, evidence, checkedPassage);
    // A passage omitted by extraction can veto. It cannot remove an earlier veto.
    const replaces =
      mode === "checked" && evidence.supersedes && !evidence.issue && !evidence.unknown.length
        ? edition(evidence.publisher, evidence.supersedes)
        : "";
    for (const { field, value } of checkedPassage ?? evidence.facts)
      insert.run(owner, topic, subject, normalize(field), key, digest(value), replaces);
  }

  function issue(source: SourceEvidence) {
    const subject = assertionSubject(source);
    const key = edition(source.publisher, source.version);
    for (const { field, value } of source.facts) {
      const rows = find.all(owner, topic, subject, normalize(field));
      const replaced = new Set(
        rows
          .filter((row) => !String(row.edition).startsWith("missing:"))
          .map((row) => row.replaces),
      );
      if (replaced.has(key)) return "superseded";
      const expected = digest(value);
      if (rows.some((row) => !replaced.has(row.edition) && row.value !== expected))
        return "conflict";
    }
  }

  return { record, hold, issue };
}
