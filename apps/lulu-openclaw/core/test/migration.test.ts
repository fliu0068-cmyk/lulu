import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { TestContext } from "node:test";
import { Initiative, LayerStore, StorageError, convertPreview } from "../index.ts";
import { digest } from "../policy.ts";
import { bindingEpoch, fixedClock, privateDir, scopeRef, startAt } from "./store-support.ts";

const owner = "owner-A";
const sessionKey = "agent:lulu:main";
const previewScope = digest("lulu-initiative-v1", owner, sessionKey);

function sha(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function tableRows(db: DatabaseSync, table: string): Record<string, unknown>[] {
  return (db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[])
    .map((row) => ({ ...row }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function readRows(file: string, table: string): Record<string, unknown>[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return tableRows(db, table); } finally { db.close(); }
}

function buildPreview(t: TestContext, version: 1 | 2): string {
  const dir = privateDir(t, "lulu-preview-");
  const v2 = join(dir, "preview-v2.sqlite");
  const clock = { at: startAt - 30 * 60_000 };
  const engine = new Initiative({ file: v2, owner, sessionKey, now: () => clock.at });
  try {
    const turn1 = { owner, sessionKey, source: "owner", id: "old-t1", at: clock.at, text: "请关注语言模型的可解释性。" };
    assert.equal(engine.observe(turn1, [{ action: "watch", topic: "可解释性", excerpt: "请关注语言模型的可解释性" }]), "applied");
    clock.at += 1_000;
    const turn2 = { owner, sessionKey, source: "owner", id: "old-t2", at: clock.at, text: "先记一下这件事。" };
    assert.equal(engine.observe(turn2), "pending");
    clock.at += 1_000;
    const turn3 = { owner, sessionKey, source: "owner", id: "old-t3", at: clock.at, text: "先别跟进可解释性了" };
    assert.equal(engine.observe(turn3, [{ action: "pause", topic: "可解释性", excerpt: "先别跟进可解释性" }]), "queued");
  } finally {
    engine.close();
  }
  const db = new DatabaseSync(v2);
  try {
    const mark = db.prepare("SELECT key FROM marks LIMIT 1").get() as { key: string };
    db.prepare("INSERT INTO attempts(id, kind, at, localDay, receipt) VALUES (?, ?, ?, ?, ?)")
      .run("attempt-old-1", "update", startAt, "2027-01-04", "accepted");
    db.prepare("INSERT INTO attempts(id, kind, at, localDay, receipt) VALUES (?, ?, ?, ?, ?)")
      .run("attempt-old-2", "update", startAt + 1, "2027-01-04", "unknown");
    db.prepare("INSERT INTO last_opening(id, topic, body) VALUES (1, ?, ?)").run(mark.key,
      JSON.stringify({ id: "attempt-old-1", text: "旧开场", at: startAt, kind: "update" }));
  } finally {
    db.close();
  }
  chmodSync(v2, 0o600);
  if (version === 2) return v2;
  const v1 = join(dir, "preview-v1.sqlite");
  copyFileSync(v2, v1);
  chmodSync(v1, 0o600);
  const downgrade = new DatabaseSync(v1);
  try {
    downgrade.exec("DROP TABLE classified; PRAGMA user_version = 1;");
  } finally {
    downgrade.close();
  }
  return v1;
}

function convertTo(source: string, target: string, options: Partial<Parameters<typeof convertPreview>[0]> = {}) {
  return convertPreview({
    sourceFile: source, targetFile: target, migrationId: "mig-1", scopeRef, bindingEpoch,
    sessionEpoch: "s1", expectedPreviewScope: previewScope, ...options,
  });
}

test("P10.a preview v2 converts read-only, preserves controls, protection, day attempts and original keys, and blocks openings", (t) => {
  const v2 = buildPreview(t, 2);
  const dir = privateDir(t);
  const target = join(dir, "target.sqlite");
  const beforeHash = sha(v2);
  const evidenceSource = new DatabaseSync(v2, { readOnly: true });
  const beforeVersion = (evidenceSource.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  evidenceSource.close();
  const source = new DatabaseSync(v2, { readOnly: true });
  const sourceTables = {
    profile: tableRows(source, "profile").map((row) => ({
      id: row.id, scope: row.scope, persona: row.persona, revision: row.revision, socialDue: row.socialDue,
    })),
    turns: tableRows(source, "turns"),
    classified: tableRows(source, "classified"), interests: tableRows(source, "interests"),
    marks: tableRows(source, "marks"), attempts: tableRows(source, "attempts"),
    lastOpening: tableRows(source, "last_opening"),
  };
  source.close();
  assert.equal(beforeVersion, 2);

  const report = convertTo(v2, target);
  assert.equal(report.outcome, "applied");
  assert.equal(report.sourceVersion, 2);
  assert.equal(report.sourceFingerprint, beforeHash);
  assert.deepEqual(report.counts, {
    turns: 3, pendingTurns: 1, classified: 1, interests: 1, marks: 1, attempts: 2, lastOpening: 1,
  });
  assert.deepEqual(report.dayAttempts, { "2027-01-04": 2 });
  assert.equal(report.pendingTurnKeys.length, 1);
  assert.deepEqual(report.attemptKeys.sort(), ["attempt-old-1", "attempt-old-2"]);
  assert.equal(report.attemptKeys.length, 2);

  // The source is untouched: same bytes, same format version, no migration.
  assert.equal(sha(v2), beforeHash);
  const sourceAfter = new DatabaseSync(v2, { readOnly: true });
  assert.equal((sourceAfter.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 2);
  assert.deepEqual(tableRows(sourceAfter, "classified"), sourceTables.classified);
  sourceAfter.close();

  const store = LayerStore.open({ file: target, scopeRef, bindingEpoch });
  t.after(() => store.close());
  assert.equal(store.created, false);
  assert.equal(store.state().inputSeq, 3);
  assert.equal(store.state().processedSeq, 1);
  assert.equal(store.state().migrationVersion, "mig-1");
  assert.equal(store.state().mode, "closed");
  const events = store.inboundEvents();
  assert.deepEqual(events.map((event) => event.inputSeq), [1, 2, 3]);
  assert.deepEqual(events.map((event) => event.status), ["applied", "unverified", "reviewed"]);
  assert.deepEqual(events.map((event) => event.sourceNamespace), ["preview.turn", "preview.turn", "preview.turn"]);
  assert.deepEqual(events.map((event) => event.sourceMessageId), sourceTables.turns.map((row) => String(row.tag)));
  assert.deepEqual(events.map((event) => event.contentFingerprint), sourceTables.turns.map((row) => String(row.fingerprint)));
  assert.equal(store.pendingInputCount(), 2);
  const held = store.claimAttempt({
    attemptId: "after-migration", contentEventId: "c-mig", effectiveVersion: "v1", substanceKey: "s-mig", dayId: "2027-01-04",
  });
  assert.equal(held.outcome, "held");
  assert.equal(held.reason, "pending_input");

  const resulting = new DatabaseSync(target, { readOnly: true });
  try {
    assert.deepEqual(tableRows(resulting, "legacy_preview_profile"), sourceTables.profile);
    assert.deepEqual(tableRows(resulting, "legacy_preview_interest"), sourceTables.interests);
    assert.deepEqual(tableRows(resulting, "legacy_preview_mark"), sourceTables.marks.map((row) => ({
      key: row.key, at: row.at, seq: row.seq, erased: row.erased,
    })));
    assert.deepEqual(tableRows(resulting, "legacy_preview_attempt"), sourceTables.attempts);
    assert.deepEqual(tableRows(resulting, "legacy_preview_last_opening"), sourceTables.lastOpening);
    assert.deepEqual(tableRows(resulting, "legacy_preview_classified"), sourceTables.classified);
    assert.equal(Number((resulting.prepare("SELECT count(*) AS n FROM legacy_import").get() as { n: number }).n), 1);
  } finally {
    resulting.close();
  }
});

test("P10.a the same batch is idempotent and an existing target is never adopted by another migration", (t) => {
  const v2 = buildPreview(t, 2);
  const v1 = buildPreview(t, 1);
  const dir = privateDir(t);
  const target = join(dir, "target.sqlite");
  const first = convertTo(v2, target);
  const stateBefore = readRows(target, "legacy_import");
  const beforeBytes = sha(target);
  const second = convertTo(v2, target);
  assert.equal(second.outcome, "duplicate");
  assert.deepEqual({ ...second, outcome: "applied" }, first);
  assert.equal(sha(target), beforeBytes);
  assert.deepEqual(readRows(target, "legacy_import"), stateBefore);
  assert.equal(readRows(target, "inbound_event").length, 3);

  const otherBatch = () => convertTo(v2, target, { migrationId: "mig-2" });
  assert.throws(otherBatch, (error: unknown) => error instanceof StorageError && error.kind === "conflict");
  const changedSource = () => convertTo(v1, target, { migrationId: "mig-1" });
  assert.throws(changedSource, (error: unknown) => error instanceof StorageError);
  const sameFile = () => convertTo(v2, v2);
  assert.throws(sameFile, (error: unknown) => error instanceof StorageError && error.kind === "invalid");
  assert.equal(sha(v2), first.sourceFingerprint);
});

test("P10.a preview v1 is not upgraded in place; unknown versions and wrong bindings stop before creating a target", (t) => {
  const v2 = buildPreview(t, 2);
  const v1 = buildPreview(t, 1);
  const dir = privateDir(t);
  const beforeHash = sha(v1);
  const db = new DatabaseSync(v1, { readOnly: true });
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='classified'").get()?.n, 0);
  db.close();

  const target = join(dir, "from-v1.sqlite");
  const report = convertTo(v1, target, { migrationId: "mig-v1" });
  assert.equal(report.outcome, "applied");
  assert.equal(report.sourceVersion, 1);
  assert.deepEqual(report.counts, {
    turns: 3, pendingTurns: 1, classified: 0, interests: 1, marks: 1, attempts: 2, lastOpening: 1,
  });
  assert.equal(sha(v1), beforeHash);
  const v1After = new DatabaseSync(v1, { readOnly: true });
  assert.equal((v1After.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
  assert.equal(v1After.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='classified'").get()?.n, 0);
  v1After.close();
  const converted = new DatabaseSync(target, { readOnly: true });
  assert.equal(converted.prepare("SELECT count(*) AS n FROM legacy_preview_classified").get()?.n, 0);
  converted.close();
  const store = LayerStore.open({ file: target, scopeRef, bindingEpoch });
  t.after(() => store.close());
  assert.deepEqual(store.inboundEvents().map((event) => event.status), ["applied", "unverified", "applied"]);
  assert.equal(store.state().processedSeq, 1);

  const unknown = join(dir, "unknown-v99.sqlite");
  copyFileSync(v2, unknown);
  chmodSync(unknown, 0o600);
  const raw = new DatabaseSync(unknown);
  raw.exec("PRAGMA user_version = 99;");
  raw.close();
  const unknownTarget = join(dir, "unknown-target.sqlite");
  const unknownError = (() => {
    try { convertTo(unknown, unknownTarget); return null; } catch (error) { return error; }
  })();
  assert.ok(unknownError instanceof StorageError);
  assert.equal(unknownError.kind, "invalid");
  assert.equal(existsSync(unknownTarget), false);

  const wrongTarget = join(dir, "wrong-binding.sqlite");
  const wrongError = (() => {
    try { convertTo(v2, wrongTarget, { expectedPreviewScope: digest("lulu-initiative-v1", "someone-else", sessionKey) }); return null; } catch (error) { return error; }
  })();
  assert.ok(wrongError instanceof StorageError);
  assert.equal(wrongError.kind, "identity");
  assert.equal(existsSync(wrongTarget), false);

  const confirmed = join(dir, "confirmed-new.sqlite");
  const created = LayerStore.open({ file: confirmed, scopeRef, bindingEpoch, create: true, now: fixedClock().now });
  created.close();
  const readOnly = LayerStore.open({ file: confirmed, scopeRef, bindingEpoch, readOnly: true });
  t.after(() => readOnly.close());
  assert.equal(readOnly.state().inputSeq, 0);
  const notPreview = (() => {
    try { convertTo(confirmed, join(dir, "confirmed-target.sqlite")); return null; } catch (error) { return error; }
  })();
  assert.ok(notPreview instanceof StorageError);
  assert.equal(notPreview.kind, "invalid");
  assert.ok(statSync(confirmed).size > 0);
  rmSync(join(dir, "never-created.sqlite"), { force: true });
});
