import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ControlBook, LayerStore } from "../core/index.ts";
import { configureBudget, ensureBudget, reserve } from "../core/budget/index.ts";
import { controlsSchema } from "../core/controls/schema.ts";
import {
  appendIncrement, journalAttempt, journalBudgetUsage, journalRestriction, markBackupCheckpoint, requestForget, restoreBackup,
} from "../src/migration/index.ts";
import { privateDir, startAt } from "../core/test/store-support.ts";

const scopeRef = "scope-restore";
const bindingEpoch = "binding-restore";

function has(db: DatabaseSync, table: string): boolean {
  return !!db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type='table' AND name=?").get(table);
}

function count(db: DatabaseSync, table: string, where = "1 = 1", params: (string | number)[] = []): number {
  if (!has(db, table)) return 0;
  return Number((db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get(...params) as { n: number }).n);
}

test("P10.c an old snapshot restored with complete increments applies newer deletion, stop, unknown attempt and cross-day usage before it can be enabled", (t) => {
  const dir = privateDir(t, "lulu-w12-restore-");
  const file = join(dir, "live.sqlite");
  const journal = join(dir, "safety-journal.sqlite");
  const backup = join(dir, "backup.sqlite");
  const clock = { at: startAt };
  const store = LayerStore.open({
    file, scopeRef, bindingEpoch, sessionEpoch: "s1", timeZone: "Asia/Shanghai", create: true, now: () => clock.at,
  });
  t.after(() => { try { store.close(); } catch { /* closed */ } });
  store.transaction((tx) => {
    const e1 = tx.recordContribution({
      rootType: "inbound", rootId: "root-e1", rootVersion: "1", purpose: "learning", subjectId: "topic-A",
      factId: "fact:1", signal: "explicit", excerpt: "synthetic-owner-excerpt", occurredAt: startAt, expiresAt: startAt + 7 * 86_400_000,
    });
    const z = tx.recordContribution({
      rootType: "inbound", rootId: "root-z", rootVersion: "1", purpose: "learning", subjectId: "topic-z",
      factId: "fact:z", signal: "explicit", excerpt: "unrelated", occurredAt: startAt, expiresAt: startAt + 7 * 86_400_000,
    });
    if (!e1.evidence || !z.evidence) throw Error("fixture evidence missing");
    tx.addDerived({ type: "summary.v1", id: "h", payload: { marker: "forgotten-h" }, groups: [[{ kind: "evidence", id: e1.evidence.id, revision: e1.evidence.revision }]] });
    tx.addDerived({ type: "summary.v1", id: "z", payload: { marker: "unrelated-z" }, groups: [[{ kind: "evidence", id: z.evidence.id, revision: z.evidence.revision }]] });
  });
  const controls = new ControlBook(store, { now: () => clock.at });
  const grant = controls.grant({
    target: "topic-A", purpose: "opening", evidence: { eventId: "root-e1", quote: "关注" }, ownerText: "关注",
    expiresAt: startAt + 14 * 86_400_000,
  });
  assert.equal(grant.result, "applied");
  store.transaction((tx) => {
    ensureBudget(tx, { timeZone: "Asia/Shanghai" });
    configureBudget(tx, { limits: { researchModel: 60, openingModel: 40, plannedModel: 100 } });
  });
  // Snapshot: the backup contains the evidence, grant, h and no newer facts.
  assert.equal(markBackupCheckpoint(store, journal, startAt), 0);
  copyFileSync(file, backup);
  chmodSync(backup, 0o600);

  // 1. Whole forget of the item after the snapshot.
  const forget = requestForget({
    store, now: startAt + 1_000, targetId: "topic-A", evidenceRoots: ["root-e1"], journalFile: journal,
  });
  assert.equal(forget.state, "clearing");
  // The deletion increment contains the new fact; the live store is already denied.
  assert.equal(store.currentDerived("h"), undefined);
  // 2. A stop/pause restriction.
  store.transaction((tx) => {
    tx.db.exec(controlsSchema);
    tx.db.prepare(`INSERT INTO control_restriction(id, incident_id, event_id, input_seq, target_id, purpose, kind, state,
      reason, version, created_at, updated_at, effective_at, expires_at) VALUES
      ('restriction:1', 'incident:1', 'event:1', 1, 'topic-A', 'opening', 'stop', 'active', 'owner_stop', 1, ?, ?, ?, ?)`)
      .run(startAt + 2_000, startAt + 2_000, startAt + 2_000, startAt + 30 * 86_400_000);
  });
  assert.notEqual(journalRestriction(store, "restriction:1", journal, startAt + 2_000), null);
  // 3. One unknown attempted send (handed off, host/channel uncertain).
  const attempt = store.claimAttempt({
    attemptId: "att:unknown", contentEventId: "c-unknown", effectiveVersion: "v1", substanceKey: "substance:unknown",
    routeRef: "route:x", dayId: "2027-01-04", idempotencyKey: "idem:unknown",
  });
  assert.equal(attempt.outcome, "applied");
  const receipt = store.recordAttemptReceipt({
    attemptId: "att:unknown", state: "handed_off", hostCall: "unknown", channel: "unknown", phone: "unknown",
  });
  assert.equal(receipt.outcome, "applied");
  assert.notEqual(journalAttempt(store, "att:unknown", journal, startAt + 3_000), null);
  // 4. Cross-day usage: reserve on the next local day.
  clock.at = startAt + 86_400_000;
  let dayId = "";
  store.transaction((tx) => {
    const reserved = reserve(tx, { jobId: "job:next-day", stepId: "plan", meter: "opening_model", count: 1, kind: "model" });
    assert.equal(reserved.outcome, "applied");
    dayId = reserved.entry?.dayId ?? "";
  });
  assert.ok(dayId && dayId !== "2027-01-04", "a new quota day was opened");
  assert.notEqual(journalBudgetUsage(store, dayId, journal, clock.at), null);

  // Complete increment set: the restore is usable only after all are applied.
  const restoredFile = join(dir, "restored-complete.sqlite");
  const complete = restoreBackup({
    backupFile: backup, targetFile: restoredFile, scopeRef, bindingEpoch, journalFile: journal,
    requiredSeq: 4, now: () => clock.at,
  });
  assert.equal(complete.state, "complete");
  assert.equal(complete.usable, true);
  assert.equal(complete.isolated, true);
  assert.equal(complete.increments, 4);
  assert.equal(complete.appliedSeq, 4);
  assert.equal(complete.conversation, "available");
  assert.equal(complete.reminders, "available");
  assert.deepEqual(complete.isolatedCapabilities, []);
  const restored = LayerStore.open({ file: restoredFile, scopeRef, bindingEpoch, readOnly: true });
  try {
    assert.equal(restored.currentDerived("h"), undefined, "the forgotten derived object is not revived");
    assert.equal(restored.currentDerived("z")?.id, "z", "unrelated z is restored");
    assert.equal(restored.evidence().some((row) => row.rootId === "root-e1" && row.state === "current"), false);
    assert.equal(count(restored.db, "control_grant", "target_id = ?", ["topic-A"]), 0, "the grant is not revived");
    assert.equal(count(restored.db, "control_restriction", "id = ? AND state = 'active'", ["restriction:1"]), 1, "the newer stop is applied");
    const attemptRow = restored.db.prepare("SELECT state, host_call, channel, phone FROM opening_attempt WHERE attempt_id = ?")
      .get("att:unknown") as { state: string; host_call: string; channel: string; phone: string } | undefined;
    assert.ok(attemptRow, "the unknown attempt is restored, never dropped");
    assert.equal(attemptRow.state, "handed_off");
    assert.equal(attemptRow.host_call, "unknown");
    assert.equal(attemptRow.channel, "unknown");
    assert.equal(attemptRow.phone, "unknown");
    assert.equal(count(restored.db, "budget_entry", "job_id = ?", ["job:next-day"]), 1, "cross-day usage is not reversed");
    assert.equal(count(restored.db, "budget_day", "day_id = ?", [dayId]), 1);
  } finally {
    restored.close();
  }

  // Missing increments: available increments are still applied so the
  // deletion is not revived, but the restored file stays quarantined and
  // chat/reminders remain independent while content capabilities are isolated.
  const partialFile = join(dir, "restored-partial.sqlite");
  const partial = restoreBackup({
    backupFile: backup, targetFile: partialFile, scopeRef, bindingEpoch, journalFile: journal,
    requiredSeq: 5, now: () => clock.at,
  });
  assert.equal(partial.state, "partial");
  assert.equal(partial.reason, "increments_missing");
  assert.equal(partial.usable, false);
  assert.equal(partial.isolated, true);
  assert.equal(partial.conversation, "available");
  assert.equal(partial.reminders, "available");
  assert.equal(partial.isolatedCapabilities.includes("opening"), true);
  assert.equal(partial.isolatedCapabilities.includes("research"), true);
  assert.equal(partial.isolatedCapabilities.includes("observation"), true);
  const partialStore = LayerStore.open({ file: partialFile, scopeRef, bindingEpoch, readOnly: true });
  try {
    assert.equal(partialStore.currentDerived("h"), undefined, "available deletion increment is applied before enabling");
    assert.equal(count(partialStore.db, "control_restriction", "id = ?", ["restriction:1"]), 1);
    assert.equal(count(partialStore.db, "opening_attempt", "attempt_id = ?", ["att:unknown"]), 1);
  } finally {
    partialStore.close();
  }

  // Missing journal: quarantine with no content capability usable.
  const quarantinedFile = join(dir, "restored-quarantined.sqlite");
  const quarantined = restoreBackup({
    backupFile: backup, targetFile: quarantinedFile, scopeRef, bindingEpoch,
    journalFile: join(dir, "absent-journal.sqlite"), now: () => clock.at,
  });
  assert.equal(quarantined.state, "quarantined");
  assert.equal(quarantined.reason, "increments_unavailable");
  assert.equal(quarantined.usable, false);
  assert.equal(quarantined.conversation, "available");
  assert.equal(quarantined.reminders, "available");
  assert.equal(quarantined.isolatedCapabilities.includes("opening"), true);
  assert.equal(existsSync(quarantinedFile), true);
  // The live store was never replaced by any restore.
  assert.equal(store.currentDerived("h"), undefined);
  assert.equal(store.currentDerived("z")?.id, "z");
});

test("W12 review: restoring an input increment advances the sequence, invalidates restored drafts and admits the next input", (t) => {
  const dir = privateDir(t, "lulu-w12-restore-input-");
  const file = join(dir, "live.sqlite");
  const journal = join(dir, "safety-journal.sqlite");
  const backup = join(dir, "backup.sqlite");
  const store = LayerStore.open({
    file, scopeRef, bindingEpoch, sessionEpoch: "s1", timeZone: "Asia/Shanghai", create: true, now: () => startAt,
  });
  t.after(() => { try { store.close(); } catch { /* closed */ } });
  const draft = store.createDraft({ id: "draft-open", contentEventId: "content-open", effectiveVersion: "v1" });
  assert.equal(draft.outcome, "applied");
  assert.equal(store.state().inputSeq, 0);
  assert.equal(markBackupCheckpoint(store, journal, startAt), 0);
  copyFileSync(file, backup);
  chmodSync(backup, 0o600);
  const input = store.registerInbound({
    sourceNamespace: "wechat", sourceMessageId: "late-input-1", contentFingerprint: "fp-late-input-1", receivedAt: startAt + 1_000,
  });
  assert.equal(input.outcome, "applied");
  const row = store.db.prepare("SELECT * FROM inbound_event WHERE id = ?").get(input.event!.id) as Record<string, unknown>;
  const seq = appendIncrement(journal, "input", { row }, startAt + 1_000);
  assert.equal(seq, 1);
  const restoredFile = join(dir, "restored-input.sqlite");
  const restoredResult = restoreBackup({
    backupFile: backup, targetFile: restoredFile, scopeRef, bindingEpoch, journalFile: journal,
    requiredSeq: seq, now: () => startAt + 2_000,
  });
  assert.equal(restoredResult.state, "complete");
  assert.equal(restoredResult.usable, true);
  const restored = LayerStore.open({ file: restoredFile, scopeRef, bindingEpoch, now: () => startAt + 2_000 });
  try {
    assert.equal(restored.state().inputSeq, Number(row.input_seq), "restored high-water includes the post-backup input");
    assert.equal(restored.state().processedSeq <= restored.state().inputSeq, true);
    const restoredDraft = restored.drafts().find((item) => item.id === "draft-open");
    assert.equal(restoredDraft?.state, "invalidated", "restored open draft is blocked by the new input");
    assert.equal(restoredDraft?.reason, "new_input");
    assert.ok(restored.inboundEvents().some((event) => event.id === input.event!.id));
    const next = restored.registerInbound({
      sourceNamespace: "wechat", sourceMessageId: "next-input", contentFingerprint: "fp-next-input", receivedAt: startAt + 3_000,
    });
    assert.equal(next.outcome, "applied", "the next admission does not collide with the restored sequence");
    assert.equal(next.event!.inputSeq, Number(row.input_seq) + 1);
  } finally {
    restored.close();
  }
});
