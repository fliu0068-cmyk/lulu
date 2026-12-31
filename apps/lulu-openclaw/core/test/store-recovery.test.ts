import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LayerStore, StorageError } from "../index.ts";
import { bindingEpoch, newStore, privateDir, scopeRef, startAt } from "./store-support.ts";

function failure(fn: () => unknown): StorageError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof StorageError, `expected StorageError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected a StorageError");
}

const child = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "layer-child.mjs");

test("P09.c missing store: no replacement database is created and the caller keeps the original input", (t) => {
  const dir = privateDir(t);
  const file = join(dir, "missing.sqlite");
  const error = failure(() => LayerStore.open({ file, scopeRef, bindingEpoch }));
  assert.equal(error.kind, "missing");
  assert.equal(existsSync(file), false);
});

test("P09.c read-only store: queries work, writes fail closed and an unacknowledged input can be re-admitted once", (t) => {
  const { dir, file, store, clock, open } = newStore(t);
  store.registerInbound({ sourceNamespace: "wechat", sourceMessageId: "m0", contentFingerprint: "fp0", receivedAt: clock.at });
  const readOnly = open({ readOnly: true });
  t.after(() => readOnly.close());
  assert.equal(readOnly.state().inputSeq, 1);
  const error = failure(() => readOnly.registerInbound({
    sourceNamespace: "wechat", sourceMessageId: "m1", contentFingerprint: "fp1", receivedAt: clock.at + 1,
  }));
  assert.equal(error.kind, "unavailable");
  assert.equal(error.sqliteCode, 8);
  assert.equal(store.state().inputSeq, 1);
  const blocked = readOnly.claimAttempt({
    attemptId: "a1", contentEventId: "c1", effectiveVersion: "v1", substanceKey: "s1", dayId: "2027-01-04",
  });
  assert.equal(blocked.outcome, "held");
  assert.equal(blocked.reason, "pending_input");
  assert.equal(store.attempts().length, 0);

  // The host still owns the original message. Once writable storage returns,
  // the same input is admitted exactly once and keeps its protection.
  const retried = store.registerInbound({
    sourceNamespace: "wechat", sourceMessageId: "m1", contentFingerprint: "fp1", receivedAt: clock.at + 1,
  });
  assert.equal(retried.outcome, "applied");
  assert.equal(retried.event!.inputSeq, 2);
  assert.equal(store.pendingInputCount(), 2);
  assert.equal(existsSync(join(dir, "layer.sqlite")), true);
});

test("P09.c identity mismatch and corrupt or empty files are refused instead of adopted", (t) => {
  const first = newStore(t);
  const before = first.store.state().ledgerRevision;
  first.store.close();
  const wrongScope = failure(() => LayerStore.open({ file: first.file, scopeRef: "scope-other", bindingEpoch }));
  assert.equal(wrongScope.kind, "identity");
  const wrongBinding = failure(() => LayerStore.open({ file: first.file, scopeRef, bindingEpoch: "b-other" }));
  assert.equal(wrongBinding.kind, "identity");
  const correct = LayerStore.open({ file: first.file, scopeRef, bindingEpoch });
  assert.equal(correct.state().ledgerRevision, before);
  correct.close();

  const dir = privateDir(t);
  const corrupt = join(dir, "corrupt.sqlite");
  writeFileSync(corrupt, "not a layer store", { mode: 0o600 });
  const corruptError = failure(() => LayerStore.open({ file: corrupt, scopeRef, bindingEpoch }));
  assert.ok(["corrupt", "invalid"].includes(corruptError.kind));
  assert.ok([11, 26, null].includes(corruptError.sqliteCode));

  const empty = join(dir, "empty.sqlite");
  writeFileSync(empty, "", { mode: 0o600 });
  const emptyError = failure(() => LayerStore.open({ file: empty, scopeRef, bindingEpoch }));
  assert.equal(emptyError.kind, "invalid");
  assert.equal(readFileSync(empty).length, 0);
});

test("P09.c busy and full storage: local optional writes fail closed, leave no partial row and recover after the cause clears", (t) => {
  const { store, clock, file } = newStore(t);
  const blocker = new DatabaseSync(file, { timeout: 20 });
  blocker.exec("PRAGMA busy_timeout=20; BEGIN IMMEDIATE");
  const busy = failure(() => store.registerInbound({
    sourceNamespace: "wechat", sourceMessageId: "m-busy", contentFingerprint: "fp-busy", receivedAt: clock.at,
  }));
  assert.equal(busy.kind, "unavailable");
  assert.equal(busy.sqliteCode, 5);
  blocker.exec("COMMIT");
  blocker.close();
  assert.equal(store.state().inputSeq, 0);

  const pages = Number((store.db.prepare("PRAGMA page_count").get() as Record<string, unknown>).page_count);
  store.db.exec(`PRAGMA max_page_count = ${pages}`);
  const full = failure(() => store.registerInbound({
    sourceNamespace: "wechat", sourceMessageId: "m-full", contentFingerprint: "fp-full",
    receivedAt: clock.at, hostLocator: "x".repeat(400_000),
  }));
  assert.equal(full.kind, "unavailable");
  assert.equal(full.sqliteCode, 13);
  assert.equal(store.state().inputSeq, 0);
  assert.equal(store.inboundEvents().length, 0);
  store.db.exec("PRAGMA max_page_count = 1000000");
  const recovered = store.registerInbound({
    sourceNamespace: "wechat", sourceMessageId: "m-ok", contentFingerprint: "fp-ok", receivedAt: clock.at,
  });
  assert.equal(recovered.outcome, "applied");
  assert.equal(store.state().inputSeq, 1);
});

test("P09.c exit after admission commit and before host handoff keeps pending protection across restart", (t) => {
  const { file, store, open, clock } = newStore(t);
  store.close();
  const run = spawnSync(process.execPath, [
    child, "after-commit", file, scopeRef, bindingEpoch, "wechat", "m-crash", "fp-crash",
  ], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const printed = JSON.parse(run.stdout.trim().split("\n").at(-1)!) as { id: string; inputSeq: number; status: string };
  assert.equal(printed.inputSeq, 1);
  assert.equal(printed.status, "registered");

  const reopened = open();
  t.after(() => reopened.close());
  const events = reopened.inboundEvents();
  assert.equal(events.length, 1);
  assert.equal(events[0]!.id, printed.id);
  assert.equal(events[0]!.status, "registered");
  assert.equal(reopened.pendingInputCount(), 1);
  assert.equal(reopened.recovery().pendingInputs, 1);
  assert.equal(reopened.state().processedSeq, 0);
  const opening = reopened.claimAttempt({
    attemptId: "after-crash", contentEventId: "c-crash", effectiveVersion: "v1", substanceKey: "s-crash",
    dayId: "2027-01-04",
  });
  assert.equal(opening.outcome, "held");
  assert.equal(opening.reason, "pending_input");
  assert.equal(reopened.attempts().length, 0);
  assert.ok(clock.at >= startAt);
});

test("P09.c exit inside an observation transaction rolls back to the original protection", (t) => {
  const { file, store, open } = newStore(t);
  store.close();
  const run = spawnSync(process.execPath, [
    child, "crash-in-observation", file, scopeRef, bindingEpoch, "wechat", "m-obs", "fp-obs",
  ], { encoding: "utf8" });
  assert.equal(run.status, 7, run.stderr);
  const reopened = open();
  t.after(() => reopened.close());
  const events = reopened.inboundEvents();
  assert.equal(events.length, 1);
  assert.equal(events[0]!.status, "registered");
  assert.equal(reopened.state().processedSeq, 0);
  assert.equal(reopened.holds().length, 0);
  assert.equal(reopened.evidence().length, 0);
  const committed = reopened.commitObservation({ incidentId: "after-restart", inboundIds: [events[0]!.id] });
  assert.equal(committed.outcome, "applied");
  assert.equal(reopened.inboundEvents()[0]!.status, "applied");
  assert.equal(reopened.state().processedSeq, 1);
});

test("P09.c a stale copy of an input cannot silently drop protection from a newer store", (t) => {
  const { dir, file, store, open, clock } = newStore(t);
  store.registerInbound({ sourceNamespace: "wechat", sourceMessageId: "m1", contentFingerprint: "fp1", receivedAt: clock.at });
  const snapshot = join(dir, "older-snapshot.sqlite");
  copyFileSync(file, snapshot);
  // The copy is not a live replacement: an operator must restore with the
  // newer protection record, otherwise the store refuses to run the opening.
  const old = LayerStore.open({ file: snapshot, scopeRef, bindingEpoch });
  t.after(() => old.close());
  assert.equal(old.pendingInputCount(), 1);
  assert.equal(old.claimAttempt({
    attemptId: "stale", contentEventId: "c-stale", effectiveVersion: "v1", substanceKey: "s-stale", dayId: "2027-01-04",
  }).outcome, "held");
  const live = open();
  t.after(() => live.close());
  assert.equal(live.pendingInputCount(), 1);
});
