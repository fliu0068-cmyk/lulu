import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { LayerStore, StorageError, convertPreview } from "../index.ts";
import { bindingEpoch, newStore, privateDir, scopeRef, startAt } from "./store-support.ts";

type Store = ReturnType<typeof newStore>["store"];

function contribution(store: Store, rootId: string, factId: string, extra: Record<string, unknown> = {}) {
  const result = store.recordContribution({
    rootType: "inbound", rootId, rootVersion: "1", purpose: "opening", subjectId: "subject-a",
    factId, signal: "explicit", quoteSpan: `${factId}:0-3`, excerpt: `excerpt-${factId}`,
    occurredAt: startAt, ...extra,
  });
  assert.equal(result.outcome, "applied");
  return result.evidence!;
}

function evidenceMember(id: string, revision = 1) {
  return { kind: "evidence" as const, id, revision };
}

function derivedMember(id: string, revision = 1) {
  return { kind: "derived" as const, id, revision };
}

test("PR161 review 1: individually revoked evidence cannot be replayed by a later contribution", (t) => {
  const { store } = newStore(t);
  const first = contribution(store, "root-1", "fact-1");
  assert.equal(store.revoke({ targetType: "evidence", targetId: first.id, reason: "owner_withdrew" }).outcome, "applied");
  assert.equal(store.currentEvidenceByKey("inbound", "root-1", "opening", "subject-a", "fact-1"), undefined);
  const replay = store.recordContribution({
    rootType: "inbound", rootId: "root-1", rootVersion: "1", purpose: "opening", subjectId: "subject-a",
    factId: "fact-1", signal: "explicit", quoteSpan: "fact-1:0-3", excerpt: "excerpt-fact-1", occurredAt: startAt,
  });
  assert.equal(replay.outcome, "invalid");
  assert.equal(replay.reason, "evidence_revoked");
  assert.equal(store.currentEvidenceByKey("inbound", "root-1", "opening", "subject-a", "fact-1"), undefined);
  const different = contribution(store, "root-1", "fact-2");
  assert.equal(store.currentEvidenceByKey("inbound", "root-1", "opening", "subject-a", "fact-2")?.id, different.id);
});

test("PR161 review 2: superseding evidence invalidates its dependents and keeps independent support recomputable", (t) => {
  const { store } = newStore(t);
  const e1 = contribution(store, "root-e1", "f1");
  const e2 = contribution(store, "root-e2", "f2");
  const direct = store.addDerived({ type: "claim", id: "direct", groups: [[evidenceMember(e1.id)]] });
  assert.equal(direct.outcome, "applied");
  const indirect = store.addDerived({ type: "claim", id: "indirect", groups: [[derivedMember("direct")]] });
  assert.equal(indirect.outcome, "applied");
  const independent = store.addDerived({ type: "claim", id: "independent", groups: [[evidenceMember(e2.id)]] });
  assert.equal(independent.outcome, "applied");
  const alternative = store.addDerived({
    type: "claim", id: "alternative", groups: [[evidenceMember(e1.id)], [evidenceMember(e2.id)]],
  });
  assert.equal(alternative.outcome, "applied");
  const replaced = store.recordContribution({
    rootType: "inbound", rootId: "root-e1", rootVersion: "1", purpose: "opening", subjectId: "subject-a",
    factId: "f1", signal: "explicit", quoteSpan: "f1:0-3", excerpt: "corrected-excerpt", occurredAt: startAt,
    expectedRevision: 1,
  });
  assert.equal(replaced.outcome, "applied");
  assert.equal(replaced.evidence!.revision, 2);
  assert.equal(store.currentDerived("direct"), undefined);
  assert.equal(store.currentDerived("indirect"), undefined);
  assert.equal(store.derivedRevision("direct", 1)!.state, "invalid");
  assert.equal(store.derivedRevision("indirect", 1)!.state, "invalid");
  assert.equal(store.currentDerived("independent")?.revision, 1);
  assert.equal(store.currentDerived("alternative"), undefined);
  assert.ok(store.tasks().some((task) => task.kind === "recompute" && task.targetId === "alternative"),
    "an independently complete alternative group remains recompute work");
  const replay = store.addDerived({ type: "claim", id: "from-invalid", groups: [[derivedMember("direct")]] });
  assert.equal(replay.outcome, "held");
});

test("PR161 review 3: expired evidence cannot support a new derived object or trigger recomputation", (t) => {
  const { store, clock } = newStore(t);
  const e1 = contribution(store, "root-expiring", "f1", { expiresAt: startAt + 100 });
  const e2 = contribution(store, "root-stays", "f2");
  const alternative = store.addDerived({
    type: "claim", id: "alternative", groups: [[evidenceMember(e2.id)], [evidenceMember(e1.id)]],
  });
  assert.equal(alternative.outcome, "applied");
  clock.at += 101;
  assert.equal(store.addDerived({
    type: "claim", id: "too-late", groups: [[evidenceMember(e1.id)]],
  }).outcome, "held");
  assert.equal(store.revoke({ targetType: "evidence", targetId: e2.id, reason: "withdraw-independent" }).outcome, "applied");
  assert.equal(store.currentDerived("alternative"), undefined);
  assert.equal(store.tasks().some((task) => task.kind === "recompute" && task.targetId === "alternative"), false);
});

test("PR161 review 4: a handed-off attempt cannot regress to claimed or be cancelled", (t) => {
  const { store } = newStore(t);
  const claimed = store.claimAttempt({
    attemptId: "attempt-r4", contentEventId: "content-r4", effectiveVersion: "v1", substanceKey: "substance-r4",
    dayId: "2027-01-04", deliveryRequested: true,
  });
  assert.equal(claimed.outcome, "applied");
  const handed = store.recordAttemptReceipt({
    attemptId: "attempt-r4", hostCall: "posted", transcript: "written", channel: "accepted",
  });
  assert.equal(handed.outcome, "applied");
  assert.equal(handed.attempt!.state, "handed_off");
  const stale = store.recordAttemptReceipt({
    attemptId: "attempt-r4", state: "claimed", hostCall: "pending", transcript: "pending",
  });
  assert.equal(stale.outcome, "invalid");
  assert.equal(stale.reason, "state_regression");
  assert.equal(store.attempts()[0]!.state, "handed_off");
  assert.equal(store.attempts()[0]!.hostCall, "posted");
  assert.equal(store.cancelAttemptBeforeCall("attempt-r4", "late-cancel").outcome, "denied");
});

test("PR161 review 5: an interrupted conversion leaves no usable target and a retry can succeed", (t) => {
  const dir = privateDir(t, "lulu-pr3-convert-");
  const source = join(dir, "bad-preview.sqlite");
  const target = join(dir, "target.sqlite");
  const keep = join(dir, "keep.txt");
  writeFileSync(keep, "unrelated");
  const db = new DatabaseSync(source);
  try {
    db.exec(`
      CREATE TABLE profile (id INTEGER PRIMARY KEY, scope TEXT, persona TEXT, revision INTEGER, socialDue INTEGER);
      CREATE TABLE turns (seq INTEGER, tag TEXT, fingerprint TEXT, at INTEGER, pending INTEGER);
      CREATE TABLE interests (key TEXT, kind TEXT, state TEXT, dueAt INTEGER, until INTEGER, body TEXT);
      CREATE TABLE marks (key TEXT, at INTEGER, seq INTEGER, erased INTEGER);
      CREATE TABLE attempts (id TEXT, kind TEXT, at INTEGER, localDay TEXT, receipt TEXT);
      CREATE TABLE last_opening (id INTEGER, topic TEXT, body TEXT);
      CREATE TABLE classified (seq INTEGER, body TEXT);
      PRAGMA user_version = 2;
    `);
    db.prepare("INSERT INTO profile(id, scope, persona, revision, socialDue) VALUES (1, ?, ?, 0, 0)")
      .run("preview-scope", JSON.stringify({ mood: "curious", interests: [], reflection: "" }));
    db.prepare("INSERT INTO interests(key, kind, state, dueAt, until, body) VALUES (?, ?, ?, ?, ?, ?)")
      .run("dup-interest", "topic", "active", startAt, startAt + 1000, "first");
    db.prepare("INSERT INTO interests(key, kind, state, dueAt, until, body) VALUES (?, ?, ?, ?, ?, ?)")
      .run("dup-interest", "topic", "active", startAt, startAt + 1000, "duplicate");
  } finally {
    db.close();
  }
  chmodSync(source, 0o600);
  const sourceHash = createHash("sha256").update(readFileSync(source)).digest("hex");
  const options = {
    sourceFile: source, targetFile: target, migrationId: "mig-r5", scopeRef, bindingEpoch,
    sessionEpoch: "s1", now: () => startAt,
  };
  assert.throws(() => convertPreview(options), (error: unknown) => error instanceof StorageError);
  assert.equal(existsSync(target), false, "a failed conversion must not leave a target that opens as a valid store");
  assert.equal(createHash("sha256").update(readFileSync(source)).digest("hex"), sourceHash, "source stays read-only");
  assert.equal(readFileSync(keep, "utf8"), "unrelated");
  assert.equal(existsSync(join(dir, "target.sqlite.incomplete")), false);
  assert.throws(() => LayerStore.open({
    file: target, scopeRef, bindingEpoch, create: false, now: () => startAt,
  }), (error: unknown) => error instanceof StorageError);
  const repaired = new DatabaseSync(source);
  try { repaired.prepare("DELETE FROM interests WHERE key = ? AND body = 'first'").run("dup-interest"); } finally { repaired.close(); }
  const retried = convertPreview(options);
  assert.equal(retried.outcome, "applied");
  assert.equal(existsSync(target), true);
  assert.equal(readFileSync(keep, "utf8"), "unrelated");
});

test("PR161 review 6: a real hold change advances the ledger revision; an identical replay does not", (t) => {
  const { store } = newStore(t);
  const first = store.putHold({
    incidentId: "inc-6", targetId: "watch-6", purpose: "opening", reason: "direction_unclear", questionVersion: 1,
  });
  assert.equal(first.outcome, "applied");
  const revision = first.currentRevision;
  const same = store.putHold({
    incidentId: "inc-6", targetId: "watch-6", purpose: "opening", reason: "direction_unclear", questionVersion: 1,
  });
  assert.equal(same.outcome, "duplicate");
  assert.equal(same.currentRevision, revision);
  const changed = store.putHold({
    incidentId: "inc-6", targetId: "watch-6", purpose: "opening", reason: "direction_unclear", questionVersion: 2,
  });
  assert.equal(changed.outcome, "applied");
  assert.equal(changed.hold!.questionVersion, 2);
  assert.equal(changed.currentRevision, revision + 1);
  const reason = store.putHold({
    incidentId: "inc-6", targetId: "watch-6", purpose: "opening", reason: "scope_unclear", questionVersion: 2,
  });
  assert.equal(reason.outcome, "applied");
  assert.equal(reason.currentRevision, revision + 2);
});

test("PR161 review 7: obsolete dependency revisions do not form a cycle; a current cycle is still rejected", (t) => {
  const { store } = newStore(t);
  const e1 = contribution(store, "root-cycle-old", "f1");
  const e2 = contribution(store, "root-cycle-new", "f2");
  assert.equal(store.addDerived({ type: "thing", id: "a", groups: [[evidenceMember(e1.id)]] }).outcome, "applied");
  assert.equal(store.addDerived({ type: "thing", id: "b", groups: [[derivedMember("a")]] }).outcome, "applied");
  assert.equal(store.addDerived({
    type: "thing", id: "b", expectedRevision: 1, groups: [[evidenceMember(e2.id)]],
  }).outcome, "applied");
  const next = store.addDerived({
    type: "thing", id: "a", expectedRevision: 1, groups: [[derivedMember("b", 2)]],
  });
  assert.equal(next.outcome, "applied");
  assert.equal(next.object!.revision, 2);
  const x = store.addDerived({ type: "thing", id: "x", groups: [[evidenceMember(e2.id)]] });
  assert.equal(x.outcome, "applied");
  const y = store.addDerived({ type: "thing", id: "y", groups: [[derivedMember("x", 1)]] });
  assert.equal(y.outcome, "applied");
  const real = store.addDerived({ type: "thing", id: "x", expectedRevision: 1, groups: [[derivedMember("y", 1)]] });
  assert.equal(real.outcome, "invalid");
  assert.equal(real.reason, "dependency_cycle");
});

test("PR161 review 8: shared derived members in alternative support groups do not duplicate dependency edges", (t) => {
  const { store } = newStore(t);
  const ea = contribution(store, "root-dedup-a", "fa");
  const eb = contribution(store, "root-dedup-b", "fb");
  const ec = contribution(store, "root-dedup-c", "fc");
  const member = store.addDerived({ type: "claim", id: "shared-member", groups: [[evidenceMember(ea.id)]] });
  assert.equal(member.outcome, "applied");
  const joined = store.addDerived({
    type: "claim", id: "joined",
    groups: [
      [derivedMember("shared-member", 1), evidenceMember(eb.id)],
      [derivedMember("shared-member", 1), evidenceMember(ec.id)],
    ],
  });
  assert.equal(joined.outcome, "applied");
  assert.equal(joined.object!.revision, 1);
  const dependencies = store.db.prepare(
    "SELECT count(*) AS n FROM derived_dependency WHERE owner_id = 'joined' AND member_id = 'shared-member'",
  ).get() as { n: number };
  assert.equal(Number(dependencies.n), 1);
  const memberships = store.db.prepare(
    "SELECT count(*) AS n FROM support_member m JOIN support_group g ON g.id = m.group_id WHERE g.owner_id = 'joined'",
  ).get() as { n: number };
  assert.equal(Number(memberships.n), 4);
});
