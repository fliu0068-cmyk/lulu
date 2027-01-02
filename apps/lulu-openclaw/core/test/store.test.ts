import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { LayerStore, StorageError } from "../index.ts";
import { openLayerDatabase } from "../store/open.ts";
import { bindingEpoch, fixedClock, newStore, scopeRef, startAt } from "./store-support.ts";

function admitted(store: ReturnType<typeof newStore>["store"], namespace: string, id: string, fp = `fp-${id}`) {
  const result = store.registerInbound({ sourceNamespace: namespace, sourceMessageId: id, contentFingerprint: fp, receivedAt: startAt });
  assert.equal(result.outcome, "applied");
  return result.event!;
}

function ready(store: ReturnType<typeof newStore>["store"], id: string, revision = 1) {
  assert.equal(store.setInboundStatus(id, revision, "ready").outcome, "applied");
}

function contribution(store: ReturnType<typeof newStore>["store"], rootId: string, factId: string) {
  const result = store.recordContribution({
    rootType: "inbound", rootId, rootVersion: "1", purpose: "opening", subjectId: "subject-a",
    factId, signal: "explicit", quoteSpan: `${factId}:0-3`, excerpt: `excerpt-${factId}`,
    occurredAt: startAt,
  });
  assert.equal(result.outcome, "applied");
  return result.evidence!;
}

test("A boundary: ordered admission, duplicate protection, conflict isolation and draft invalidation", (t) => {
  const { store } = newStore(t);
  const draft = store.createDraft({ contentEventId: "content-1", effectiveVersion: "v1" });
  assert.equal(draft.outcome, "applied");
  const first = store.registerInbound({
    sourceNamespace: "wechat", sourceMessageId: "m1", contentFingerprint: "fp1", receivedAt: startAt - 500,
  });
  assert.equal(first.outcome, "applied");
  assert.equal(first.event!.inputSeq, 1);
  assert.equal(first.event!.status, "registered");
  assert.equal(store.drafts()[0]!.state, "invalidated");
  assert.equal(store.drafts()[0]!.reason, "new_input");

  assert.equal(store.setInboundStatus(first.event!.id, 1, "ready").outcome, "applied");
  const duplicate = store.registerInbound({
    sourceNamespace: "wechat", sourceMessageId: "m1", contentFingerprint: "fp1", receivedAt: startAt + 40,
  });
  assert.equal(duplicate.outcome, "duplicate");
  assert.equal(duplicate.event!.status, "ready");
  assert.equal(duplicate.event!.inputSeq, 1);
  assert.equal(store.state().inputSeq, 1);

  const conflict = store.registerInbound({
    sourceNamespace: "wechat", sourceMessageId: "m1", contentFingerprint: "fp-other", receivedAt: startAt + 50,
  });
  assert.equal(conflict.outcome, "invalid");
  assert.equal(conflict.reason, "inbound_conflict");
  assert.equal(conflict.event, null);
  assert.equal(store.inboundEvents().length, 1);
  assert.equal(store.conflicts().length, 1);
  assert.equal(store.conflicts()[0]!.conflicts, 1);
  assert.equal(store.inboundEvents()[0]!.contentFingerprint, "fp1");
});

test("B boundary: applies in input order, rolls back with its callback, holds unverified input and deduplicates incidents", (t) => {
  const { store } = newStore(t);
  const a = admitted(store, "wechat", "m1");
  const b = admitted(store, "wechat", "m2");
  const c = admitted(store, "wechat", "m3");
  ready(store, a.id);
  ready(store, b.id);
  ready(store, c.id);

  const early = store.commitObservation({ incidentId: "inc-b", inboundIds: [b.id] });
  assert.equal(early.outcome, "stale");
  assert.equal(early.reason, "earlier_unprocessed");
  assert.equal(store.inboundEvents().find((e) => e.id === b.id)!.status, "ready");

  assert.throws(() => store.commitObservation({
    incidentId: "inc-a", inboundIds: [a.id],
    apply: (tx) => {
      tx.putHold({ incidentId: "inc-a", targetId: "watch_a", purpose: "opening", reason: "direction_unclear" });
      tx.recordContribution({
        rootType: "inbound", rootId: a.id, rootVersion: "1", purpose: "opening", subjectId: "watch-a",
        factId: "stop", occurredAt: startAt,
      });
      throw new Error("injected-observation-failure");
    },
  }), /injected-observation-failure/);
  assert.equal(store.inboundEvents().find((e) => e.id === a.id)!.status, "ready");
  assert.equal(store.holds().length, 0);
  assert.equal(store.evidence().length, 0);

  const appliedA = store.commitObservation({
    incidentId: "inc-a", inboundIds: [a.id],
    apply: (tx) => {
      assert.equal(tx.putHold({ incidentId: "inc-a", targetId: "watch_a", purpose: "opening", reason: "direction_unclear" }).outcome, "applied");
      const ev = tx.recordContribution({
        rootType: "inbound", rootId: a.id, rootVersion: "1", purpose: "opening", subjectId: "watch-a",
        factId: "stop", occurredAt: startAt,
      });
      assert.equal(ev.outcome, "applied");
    },
  });
  assert.equal(appliedA.outcome, "applied");
  assert.equal(store.inboundEvents().find((e) => e.id === a.id)!.status, "applied");
  assert.equal(store.state().processedSeq, 1);
  assert.equal(store.holds().length, 1);
  assert.equal(store.evidence().length, 1);

  const replay = store.commitObservation({
    incidentId: "inc-a", inboundIds: [a.id], apply: () => { throw new Error("must-not-run"); },
  });
  assert.equal(replay.outcome, "duplicate");
  const reused = store.commitObservation({ incidentId: "inc-a", inboundIds: [b.id] });
  assert.equal(reused.outcome, "invalid");
  assert.equal(reused.reason, "incident_reused");
  assert.equal(store.evidence().length, 1);

  assert.equal(store.commitObservation({ incidentId: "inc-b", inboundIds: [b.id] }).outcome, "applied");
  assert.equal(store.state().processedSeq, 2);

  assert.equal(store.setInboundStatus(c.id, 2, "unverified", "missing_original").outcome, "applied");
  const held = store.commitObservation({ incidentId: "inc-c", inboundIds: [a.id, c.id] });
  assert.equal(held.outcome, "invalid");
  const heldAlone = store.commitObservation({ incidentId: "inc-c", inboundIds: [c.id] });
  assert.equal(heldAlone.outcome, "held");
  assert.equal(heldAlone.reason, "unverified_input");
  assert.equal(store.inboundEvents().find((e) => e.id === c.id)!.status, "unverified");

  assert.equal(store.setInboundStatus(c.id, 3, "registered").outcome, "applied");
  assert.equal(store.setInboundStatus(c.id, 4, "ready").outcome, "applied");
  assert.equal(store.commitObservation({ incidentId: "inc-c", inboundIds: [c.id] }).outcome, "applied");
  assert.equal(store.state().processedSeq, 3);
  assert.equal(store.recovery().pendingInputs, 0);
  assert.equal(store.recovery().activeHolds, 1);
});

test("holds claim one clarification per incident and session reset invalidates open drafts", (t) => {
  const { store } = newStore(t);
  const hold = store.putHold({ incidentId: "inc-1", targetId: "weekly", purpose: "opening", reason: "direction_unclear" });
  assert.equal(hold.outcome, "applied");
  assert.equal(hold.hold!.clarificationClaimed, false);
  const again = store.putHold({ incidentId: "inc-1", targetId: "weekly", purpose: "opening", reason: "direction_unclear" });
  assert.equal(again.outcome, "duplicate");
  const claimed = store.claimClarification({ incidentId: "inc-1", targetId: "weekly", purpose: "opening", questionVersion: 1 });
  assert.equal(claimed.outcome, "applied");
  assert.equal(claimed.hold!.clarificationClaimed, true);
  const second = store.claimClarification({ incidentId: "inc-1", targetId: "weekly", purpose: "opening", questionVersion: 1 });
  assert.equal(second.outcome, "denied");
  assert.equal(second.reason, "clarification_already_claimed");

  const other = store.putHold({ incidentId: "inc-2", targetId: "weekly", purpose: "opening", reason: "direction_unclear", questionVersion: 2 });
  assert.equal(other.outcome, "applied");
  assert.equal(store.claimClarification({ incidentId: "inc-2", targetId: "weekly", purpose: "opening", questionVersion: 1 }).outcome, "stale");

  const draft = store.createDraft({ contentEventId: "c-draft", effectiveVersion: "v1" });
  assert.equal(draft.outcome, "applied");
  const reset = store.beginSession("s2");
  assert.equal(reset.outcome, "applied");
  assert.equal(store.state().sessionEpoch, "s2");
  assert.equal(store.state().controlRevision, 1);
  assert.equal(store.drafts()[0]!.state, "invalidated");
  assert.equal(store.drafts()[0]!.reason, "session_changed");
  assert.equal(store.beginSession("s2").outcome, "duplicate");
});

test("evidence contributions are idempotent per key, reject stale revisions and never overwrite newer facts", (t) => {
  const { store, clock } = newStore(t);
  const base = {
    rootType: "inbound", rootId: "root-1", rootVersion: "rv1", purpose: "opening", subjectId: "subject-1",
    factId: "fact-1", signal: "explicit", quoteSpan: "0-4", excerpt: "verbatim", occurredAt: startAt,
  };
  const first = store.recordContribution(base);
  assert.equal(first.outcome, "applied");
  assert.equal(first.evidence!.revision, 1);
  assert.equal(store.recordContribution({ ...base, occurredAt: startAt + 9_999 }).outcome, "duplicate");
  assert.equal(store.evidence().length, 1);

  const stale = store.recordContribution({ ...base, excerpt: "changed" });
  assert.equal(stale.outcome, "stale");
  assert.equal(stale.reason, "evidence_revision");
  assert.equal(store.evidence().filter((row) => row.state === "current").length, 1);
  assert.equal(store.currentEvidenceByKey("inbound", "root-1", "opening", "subject-1", "fact-1")!.revision, 1);

  const next = store.recordContribution({ ...base, excerpt: "changed", expectedRevision: 1 });
  assert.equal(next.outcome, "applied");
  assert.equal(next.evidence!.revision, 2);
  assert.equal(store.evidence().filter((row) => row.revision === 1)[0]!.state, "superseded");
  assert.equal(store.currentEvidenceByKey("inbound", "root-1", "opening", "subject-1", "fact-1")!.excerpt, "changed");

  const late = store.recordContribution({ ...base, excerpt: "late-old-task", expectedRevision: 1 });
  assert.equal(late.outcome, "stale");
  assert.equal(store.currentEvidenceByKey("inbound", "root-1", "opening", "subject-1", "fact-1")!.excerpt, "changed");

  assert.equal(store.recordContribution({ ...base, purpose: "learning" }).outcome, "applied");
  assert.equal(store.recordContribution({ ...base, subjectId: "subject-2" }).outcome, "applied");
  assert.equal(store.evidence().filter((row) => row.state === "current").length, 3);

  clock.at += 100;
  assert.equal(store.recordContribution({ ...base, factId: "expired", expiresAt: clock.at }).outcome, "invalid");
  assert.equal(store.recordContribution({ ...base, factId: "expired", expiresAt: clock.at }).reason, "already_expired");
});

test("revocation invalidates evidence and dependents immediately, but keeps an independently complete group as recompute work", (t) => {
  const { store } = newStore(t);
  const e1 = contribution(store, "root-e1", "f1");
  const e2 = contribution(store, "root-e2", "f2");
  const e3 = contribution(store, "root-e3", "f3");
  const h = store.addDerived({
    type: "claim", id: "conclusion-h",
    groups: [
      [{ kind: "evidence", id: e1.id, revision: 1 }, { kind: "evidence", id: e2.id, revision: 1 }],
      [{ kind: "evidence", id: e3.id, revision: 1 }],
    ],
  });
  assert.equal(h.outcome, "applied");
  assert.equal(h.object!.revision, 1);
  const j = store.addDerived({ type: "experience", id: "experience-j", groups: [[{ kind: "derived", id: "conclusion-h", revision: 1 }]] });
  assert.equal(j.outcome, "applied");
  const k = store.addDerived({ type: "opening", id: "opening-k", groups: [[{ kind: "evidence", id: e1.id, revision: 1 }]] });
  assert.equal(k.outcome, "applied");

  const revoked = store.revoke({ targetType: "evidence_root", targetId: "root-e1", reason: "owner_forgot" });
  assert.equal(revoked.outcome, "applied");
  assert.equal(revoked.revocationSeq, 1);
  assert.equal(revoked.invalidatedEvidence, 1);
  assert.equal(revoked.invalidatedDerived, 3);
  assert.equal(store.currentDerived("conclusion-h"), undefined);
  assert.equal(store.derivedRevision("conclusion-h", 1)!.state, "invalid");
  assert.equal(store.derivedRevision("experience-j", 1)!.state, "invalid");
  assert.equal(store.derivedRevision("opening-k", 1)!.state, "invalid");
  const recompute = store.tasks().filter((task) => task.kind === "recompute");
  assert.equal(recompute.length, 1);
  assert.equal(recompute[0]!.targetId, "conclusion-h");
  assert.ok(store.tasks().some((task) => task.kind === "cleanup" && task.targetId === "root-e1"));
  assert.equal(store.revoke({ targetType: "evidence_root", targetId: "root-e1", reason: "again" }).revocationSeq, 2);

  const blocked = store.recordContribution({
    rootType: "inbound", rootId: "root-e1", rootVersion: "rv1", purpose: "opening", subjectId: "subject-a",
    factId: "new-fact", occurredAt: startAt,
  });
  assert.equal(blocked.outcome, "invalid");
  assert.equal(blocked.reason, "root_revoked");
  assert.equal(store.tasks().filter((task) => task.kind === "recompute").length, 1);
});

test("derived objects reject incomplete support, cycles and explicit revocation replay", (t) => {
  const { store } = newStore(t);
  const e = contribution(store, "root-cycle", "f1");
  const a = store.addDerived({ type: "thing", id: "a", groups: [[{ kind: "evidence", id: e.id, revision: 1 }]] });
  assert.equal(a.outcome, "applied");
  const b = store.addDerived({ type: "thing", id: "b", groups: [[{ kind: "derived", id: "a", revision: 1 }]] });
  assert.equal(b.outcome, "applied");
  const cyclic = store.addDerived({
    type: "thing", id: "a", expectedRevision: 1, groups: [[{ kind: "derived", id: "b", revision: 1 }]],
  });
  assert.equal(cyclic.outcome, "invalid");
  assert.equal(cyclic.reason, "dependency_cycle");
  assert.equal(store.currentDerived("a")!.revision, 1);

  const incomplete = store.addDerived({
    type: "thing", id: "c", groups: [[{ kind: "evidence", id: e.id, revision: 9 }]],
  });
  assert.equal(incomplete.outcome, "held");
  assert.equal(incomplete.reason, "support_group_incomplete");

  const h = store.addDerived({ type: "claim", id: "h2", groups: [[{ kind: "evidence", id: e.id, revision: 1 }]] });
  assert.equal(h.outcome, "applied");
  const revoked = store.revoke({ targetType: "derived", targetId: "h2", reason: "owner_withdrew_experience" });
  assert.equal(revoked.invalidatedDerived, 1);
  assert.equal(store.currentDerived("h2"), undefined);
  assert.ok(store.tasks().some((task) => task.kind === "cleanup" && task.targetType === "derived" && task.targetId === "h2"));
  assert.ok(!store.tasks().some((task) => task.kind === "recompute" && task.targetId === "h2"));
  const again = store.addDerived({ type: "claim", id: "h2", expectedRevision: 1, groups: [[{ kind: "evidence", id: e.id, revision: 1 }]] });
  assert.equal(again.outcome, "invalid");
  assert.equal(again.reason, "derived_revoked");
});

test("C boundary: leases are reclaimable before start, expired started jobs need reconciliation and unknown results are never re-run", (t) => {
  const { store, clock } = newStore(t);
  const ref = { jobId: "job-1", stepId: "research-round", meter: "research_model" };
  const claimed = store.claimJob({ ...ref, kind: "research", leaseMs: 1_000, inputVersions: { topic: 1 } });
  assert.equal(claimed.outcome, "applied");
  assert.equal(claimed.job!.claimEpoch, 1);
  assert.equal(claimed.job!.state, "reserved");
  assert.equal(store.claimJob({ ...ref, kind: "research", leaseMs: 1_000, inputVersions: { topic: 1 } }).outcome, "denied");
  assert.equal(store.startJob({ ...ref, claimEpoch: 2 }).outcome, "stale");
  assert.equal(store.startJob({ ...ref, claimEpoch: 1 }).outcome, "applied");
  assert.equal(store.startJob({ ...ref, claimEpoch: 1 }).outcome, "duplicate");

  clock.at += 2_000;
  const expired = store.claimJob({ ...ref, kind: "research", leaseMs: 1_000, inputVersions: { topic: 1 } });
  assert.equal(expired.outcome, "held");
  assert.equal(expired.reason, "started_job_lease_expired");
  assert.equal(expired.job!.state, "unknown");
  const retry = store.claimJob({ ...ref, kind: "research", leaseMs: 1_000, inputVersions: { topic: 1 } });
  assert.equal(retry.outcome, "denied");
  assert.equal(retry.reason, "reconcile_unknown");
  assert.equal(store.settleJob({ ...ref, claimEpoch: 1, outcome: "accepted" }).outcome, "invalid");

  const reserved = { jobId: "job-2", stepId: "reflection", meter: "research_model" };
  const first = store.claimJob({ ...reserved, kind: "reflection", leaseMs: 1_000, inputVersions: { topic: 2 } });
  assert.equal(first.outcome, "applied");
  clock.at += 2_000;
  const reclaimed = store.claimJob({ ...reserved, kind: "reflection", leaseMs: 1_000, inputVersions: { topic: 2 } });
  assert.equal(reclaimed.outcome, "applied");
  assert.equal(reclaimed.reclaimed, true);
  assert.equal(reclaimed.job!.claimEpoch, 2);
  assert.equal(store.settleJob({ ...reserved, claimEpoch: 1, outcome: "released" }).outcome, "stale");
  assert.equal(store.settleJob({ ...reserved, claimEpoch: 2, outcome: "released" }).outcome, "applied");
  assert.equal(store.claimJob({ ...reserved, kind: "reflection", leaseMs: 1_000, inputVersions: { topic: 2 } }).outcome, "duplicate");

  const done = { jobId: "job-3", stepId: "research-round", meter: "research_model" };
  assert.equal(store.claimJob({ ...done, kind: "research", leaseMs: 10_000, inputVersions: { topic: 3 } }).outcome, "applied");
  assert.equal(store.startJob({ ...done, claimEpoch: 1 }).outcome, "applied");
  assert.equal(store.settleJob({ ...done, claimEpoch: 1, outcome: "accepted", nextCondition: "review_at" }).outcome, "applied");
  assert.equal(store.job(done.jobId, done.stepId, done.meter)!.state, "settled");
  assert.equal(store.job(done.jobId, done.stepId, done.meter)!.outcome, "accepted");
});

test("E boundary: one durable attempt is recorded before the host call, unknown results are not retried and receipts stay layered", (t) => {
  const { store } = newStore(t);
  const base = { contentEventId: "content-1", effectiveVersion: "v1", substanceKey: "substance-1", dayId: "2027-01-04", routeRef: "route-g1" };
  const first = store.claimAttempt({ ...base, attemptId: "attempt-1" });
  assert.equal(first.outcome, "applied");
  assert.equal(first.attempt!.state, "claimed");
  assert.equal(first.attempt!.hostCall, "pending");
  assert.equal(first.attempt!.transcript, "pending");
  assert.equal(first.attempt!.channel, "not_requested");
  assert.equal(first.attempt!.phone, "unknown");
  assert.equal(first.attempt!.attribution, "none");
  assert.equal(first.attempt!.inputSeq, 0);

  const duplicate = store.claimAttempt({ ...base, attemptId: "attempt-2", substanceKey: "substance-2" });
  assert.equal(duplicate.outcome, "duplicate");
  assert.equal(duplicate.reason, "attempt_exists");
  const sameSubstance = store.claimAttempt({ ...base, attemptId: "attempt-3", contentEventId: "content-2", effectiveVersion: "v1", substanceKey: "substance-1" });
  assert.equal(sameSubstance.outcome, "duplicate");
  assert.equal(store.attempts().length, 1);

  const refused = store.claimAttempt({
    ...base, attemptId: "attempt-refused", contentEventId: "content-refused", substanceKey: "substance-refused",
  }, () => ({ allowed: false, reason: "budget_empty", outcome: "denied" }));
  assert.equal(refused.outcome, "denied");
  assert.equal(refused.reason, "budget_empty");
  assert.equal(store.attempts().length, 1);

  const handed = store.recordAttemptReceipt({ attemptId: "attempt-1", hostCall: "posted", transcript: "written" });
  assert.equal(handed.outcome, "applied");
  assert.equal(handed.attempt!.state, "handed_off");
  assert.equal(handed.attempt!.hostCall, "posted");
  assert.equal(handed.attempt!.transcript, "written");
  assert.equal(handed.attempt!.channel, "not_requested");
  assert.equal(handed.attempt!.phone, "unknown");

  const uncertain = store.claimAttempt({ ...base, attemptId: "attempt-unknown", contentEventId: "content-unknown", effectiveVersion: "v1", substanceKey: "substance-unknown" });
  assert.equal(uncertain.outcome, "applied");
  assert.equal(store.recordAttemptReceipt({ attemptId: "attempt-unknown", hostCall: "unknown", transcript: "pending" }).attempt!.state, "handed_off");
  const noRetry = store.claimAttempt({ ...base, attemptId: "attempt-retry", contentEventId: "content-unknown", effectiveVersion: "v1", substanceKey: "substance-unknown" });
  assert.equal(noRetry.outcome, "duplicate");
  assert.equal(store.recordAttemptReceipt({ attemptId: "attempt-unknown", state: "recorded", phone: "confirmed" }).outcome, "applied");
  const regressed = store.recordAttemptReceipt({ attemptId: "attempt-unknown", state: "handed_off" });
  assert.equal(regressed.outcome, "invalid");
  assert.equal(regressed.reason, "state_regression");
  assert.throws(() => store.recordAttemptReceipt({ attemptId: "attempt-unknown", hostCall: "invented" }), StorageError);

  const cancellable = store.claimAttempt({ ...base, attemptId: "attempt-cancel", contentEventId: "content-cancel", effectiveVersion: "v1", substanceKey: "substance-cancel", deliveryRequested: true });
  assert.equal(cancellable.attempt!.channel, "pending");
  const cancelled = store.cancelAttemptBeforeCall("attempt-cancel", "owner_stop");
  assert.equal(cancelled.outcome, "applied");
  assert.equal(cancelled.attempt!.state, "cancelled_before_call");
  assert.equal(cancelled.attempt!.hostCall, "skipped");
  assert.equal(cancelled.attempt!.phone, "unknown");
  assert.equal(store.claimAttempt({ ...base, attemptId: "attempt-cancel-2", contentEventId: "content-cancel", effectiveVersion: "v1", substanceKey: "substance-cancel" }).outcome, "duplicate");
  assert.equal(store.cancelAttemptBeforeCall("attempt-1", "too_late").outcome, "denied");

  const pending = admitted(store, "wechat", "m-pending");
  const blocked = store.claimAttempt({ ...base, attemptId: "attempt-blocked", contentEventId: "content-blocked", effectiveVersion: "v1", substanceKey: "substance-blocked" });
  assert.equal(blocked.outcome, "held");
  assert.equal(blocked.reason, "pending_input");
  assert.equal(store.attempts().length, 3);
  assert.equal(store.recovery().pendingInputs, 1);
  void pending;
});

test("the store binds an opaque scope and binding, and keeps revisions monotonic", (t) => {
  const { store } = newStore(t);
  assert.equal(store.state().scopeRef, scopeRef);
  assert.equal(store.state().bindingEpoch, bindingEpoch);
  assert.equal(store.state().mode, "closed");
  const before = store.state().ledgerRevision;
  admitted(store, "wechat", "m1");
  assert.ok(store.state().ledgerRevision > before);
  assert.equal(store.state().timeZone, "Asia/Shanghai");
  assert.equal(fixedClock().now(), startAt);
});

test("layer schema v4: active open rejects a v3 file; migration-only read-only open accepts it", (t) => {
  const { file, store } = newStore(t);
  assert.equal(Number((store.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version), 4);
  store.close();
  const raw = new DatabaseSync(file);
  try { raw.exec("PRAGMA user_version = 3"); } finally { raw.close(); }
  // The active reader must not silently open an older semantic version.
  assert.throws(
    () => LayerStore.open({ file, scopeRef, bindingEpoch }),
    /Unknown layer store format version/,
  );
  // W12 migration may inspect/copy a v3 source read-only into an independent
  // v4 target, but never upgrades the source in place.
  const legacy = openLayerDatabase({
    file, scopeRef, bindingEpoch, readOnly: true, allowLegacyVersion: true,
  });
  try {
    assert.equal(Number((legacy.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version), 3);
    assert.equal(legacy.created, false);
  } finally {
    legacy.db.close();
  }
});
