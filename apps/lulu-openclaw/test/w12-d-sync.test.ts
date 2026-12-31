// W12 D: read-only channel readiness, pet freshness, failure and notification
// de-duplication view. Synthetic SQLite only; the query never switches a live
// capability and is exercised through a read-only store connection.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, OpeningBook,
  type OpeningExternalPolicySnapshot, type OpeningTimingInput,
} from "../core/index.ts";
import { ensureBudget, usage } from "../core/budget/index.ts";
import { fixedClock, newStore } from "../core/test/store-support.ts";
import { ensurePublicationSchema } from "../src/publication/schema.ts";
import { registerFailure } from "../src/status/failure.ts";
import { channelStatusQuery, notificationDedupeQuery } from "../src/status/index.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2027-01-05T00:00:00Z");
const ROUTE = "route-weixin-1";

function idleTiming(at: number): OpeningTimingInput {
  return { attention: "idle", lastOwnerActivityAt: at - HOUR };
}

async function rig(t: TestContext) {
  const env = newStore(t, { clock: fixedClock(T0) });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const controls = new ControlBook(env.store, { now: env.now });
  const book = new OpeningBook({
    store: env.store, now: env.now, controls, experienceMode: "disabled",
    rules: { timeZone: "Asia/Shanghai", quietStart: 0, quietEnd: 0, idleMs: 0, intervalMs: 0, proposalTtlMs: 5 * 60_000 },
    externalPolicyMaxAgeMs: 60_000, petFreshnessMs: 60_000,
  });
  const target = "T:w12";
  const grant = controls.grant({
    target, purpose: "opening", evidence: { eventId: "grant:" + target, quote: "授权 " + target },
    expiresAt: env.clock.at + 30 * DAY,
  });
  assert.equal(grant.result, "applied", JSON.stringify(grant));
  const registered = book.registerCandidate({
    contentEventId: "ce:w12", version: "v1", origin: "owner_update", target, contentKey: "ck:w12",
    classId: "owner_update", factual: false, validUntil: env.clock.at + 5 * DAY,
    requiredGrants: [{ target, purpose: "opening" }], routeRef: ROUTE, recipientRef: "owner-dm",
    title: "标题", body: "内容",
  });
  assert.equal(registered.outcome, "applied", JSON.stringify(registered));
  const compared = await book.compare({
    now: env.clock.at, timing: idleTiming(env.clock.at), route: { routeRef: ROUTE, recipientRef: "owner-dm" },
    model: (view) => {
      const chosen = view.candidates[0];
      return chosen ? { action: "say", candidateId: chosen.candidateId, text: "状态只读。" } : { action: "skip" };
    },
  });
  assert.equal(compared.outcome, "say");
  const proposal = compared.proposal!;
  const snapshot = (overrides: Partial<OpeningExternalPolicySnapshot> = {}): OpeningExternalPolicySnapshot => ({
    observedAt: env.clock.at,
    permission: "granted", capability: "ready", eligibility: "eligible",
    listener: "unique", inbound: "healthy", outbound: "healthy", availability: "unavailable",
    binding: {
      bindingEpoch: env.store.bindingEpoch, routeRef: ROUTE, routeRevision: "rev-1",
      channelBindingRef: "bind:wechat-account-a",
    },
    pet: { state: "offline", observedAt: env.clock.at },
    muted: false,
    ...overrides,
  });
  return { env, controls, book, proposal, snapshot };
}

test("W12 D: status exposes capability, health, pet freshness, last decision and failures read-only", async (t) => {
  const rigged = await rig(t);
  const at = rigged.env.clock.at;
  const recorded = rigged.book.recordExternalSync({
    proposalId: rigged.proposal.proposalId,
    snapshot: rigged.snapshot({ availability: "unavailable", outbound: "degraded", inbound: "healthy" }),
    at,
  });
  assert.equal(recorded.decision, "deferred_pending_recheck");
  assert.equal(recorded.reason, "wechat_unavailable:availability_unavailable:pet_offline");

  const ledgerBefore = rigged.env.store.state().ledgerRevision;
  const controlBefore = rigged.env.store.state().controlRevision;
  const query = channelStatusQuery(rigged.env.store, { now: at });
  assert.equal(query.schema, "lulu.w12.channel-status.v1");
  assert.equal(query.readOnly, true);
  assert.equal(query.readiness?.permission, "granted");
  assert.equal(query.readiness?.capability, "ready");
  assert.equal(query.readiness?.eligibility, "eligible");
  assert.equal(query.readiness?.availability, "unavailable");
  assert.equal(query.readiness?.listener, "unique");
  assert.equal(query.readiness?.inbound, "healthy");
  assert.equal(query.readiness?.outbound, "degraded", "inbound and outbound health stay separate");
  assert.equal(query.readiness?.muted, false);
  assert.equal(query.readiness?.bindingEpoch, rigged.env.store.bindingEpoch);
  assert.equal(query.readiness?.routeRef, ROUTE);
  assert.equal(query.readiness?.routeRevision, "rev-1");
  assert.equal(query.readiness?.channelBindingRef, "bind:wechat-account-a");
  assert.equal(query.readiness?.petState, "offline");
  assert.equal(query.readiness?.petObservedAt, at);
  assert.equal(query.readiness?.petFresh, true);
  assert.equal(query.readiness?.fresh, true);
  assert.equal(query.lastDecision?.decision, "deferred_pending_recheck");
  assert.equal(query.lastDecision?.source, "w10_proposal");
  assert.equal(query.lastDecision?.proposalId, rigged.proposal.proposalId);
  assert.equal(query.decisions.some((item) => item.decision === "deferred_pending_recheck"), true);
  assert.equal(query.deliveries.length, 0);

  // A stale pet/policy observation is reported as not fresh, never assumed.
  const stale = channelStatusQuery(rigged.env.store, { now: at + 61_000 });
  assert.equal(stale.readiness?.petFresh, false);
  assert.equal(stale.readiness?.fresh, false);

  // A read-only connection proves the query performs no writes.
  const readOnly = rigged.env.open({ readOnly: true });
  try {
    const viewed = channelStatusQuery(readOnly, { now: at });
    assert.equal(viewed.lastDecision?.decision, "deferred_pending_recheck");
    assert.equal(viewed.readiness?.petState, "offline");
  } finally {
    readOnly.close();
  }
  assert.equal(rigged.env.store.state().ledgerRevision, ledgerBefore, "query does not advance the ledger");
  assert.equal(rigged.env.store.state().controlRevision, controlBefore, "query does not change controls");
});

test("W12 D: failure versions and notification de-duplication are visible without claiming a notice", async (t) => {
  const rigged = await rig(t);
  const at = rigged.env.clock.at;
  const first = registerFailure({
    store: rigged.env.store, failureKey: "wechat-connection", failureVersion: "v1",
    reason: "outbound_degraded", highImpact: true, now: at,
  });
  assert.equal(first.outcome, "applied");
  assert.equal(first.failure.noticeState, "urgent_pending");
  const duplicate = registerFailure({
    store: rigged.env.store, failureKey: "wechat-connection", failureVersion: "v1",
    reason: "outbound_degraded", highImpact: true, now: at + 1,
  });
  assert.equal(duplicate.outcome, "duplicate");
  const second = registerFailure({
    store: rigged.env.store, failureKey: "wechat-connection", failureVersion: "v2",
    reason: "outbound_degraded_again", highImpact: true, now: at + 2,
  });
  assert.equal(second.outcome, "applied");
  assert.equal(second.failure.noticeState, "urgent_pending");
  const ordinary = registerFailure({
    store: rigged.env.store, failureKey: "search-source", failureVersion: "v1",
    reason: "source_error", now: at + 3,
  });
  assert.equal(ordinary.failure.noticeState, "natural_chat");

  const query = channelStatusQuery(rigged.env.store, { now: at + 4, failureLimit: 10 });
  assert.equal(query.failures.length, 3);
  assert.equal(query.failures.some((item) => item.failureKey === "wechat-connection" && item.failureVersion === "v2"), true);
  assert.equal(query.notifications.schema, "lulu.w12.notifications.v1");
  assert.equal(query.notifications.dedupeKey, "failure_key+failure_version");
  assert.equal(query.notifications.total, 3);
  assert.equal(query.notifications.urgentPending, 1, "the superseded version can no longer be claimed");
  assert.equal(query.notifications.redundantVersions, 1);
  const group = query.notifications.groups.find((item) => item.failureKey === "wechat-connection");
  assert.ok(group);
  assert.equal(group!.versionCount, 2);
  assert.equal(group!.latestVersion, "v2");
  assert.equal(group!.deduplicated, true);
  assert.equal(group!.urgentPending, 1);
  assert.equal(group!.versions.find((item) => item.failureVersion === "v1")?.noticeState, "state_only");
  const standalone = notificationDedupeQuery(rigged.env.store);
  assert.deepEqual(standalone, query.notifications);
  // Reading the view did not claim or send any notice; both urgent states are
  // unchanged on the store.
  const again = channelStatusQuery(rigged.env.store, { now: at + 5 });
  assert.equal(again.notifications.urgentPending, 1);
});

test("W12 D: delivery observations join attempt layers, suppression and effective external decision read-only", async (t) => {
  const rigged = await rig(t);
  const at = rigged.env.clock.at;
  const dayId = rigged.env.store.transaction((tx) =>
    usage(tx, {}, { timeZone: "Asia/Shanghai" }).activeDayId);
  assert.ok(dayId);
  const claim = rigged.env.store.claimAttempt({
    attemptId: "att:w12:1", contentEventId: "ce:w12", effectiveVersion: "v1",
    substanceKey: "sub:w12", routeRef: ROUTE, dayId: dayId!, idempotencyKey: "idem:w12",
    deliveryRequested: true,
  });
  assert.equal(claim.outcome, "applied", JSON.stringify(claim));
  assert.equal(rigged.env.store.recordAttemptReceipt({ attemptId: "att:w12:1", state: "handed_off" }).outcome, "applied");
  assert.equal(rigged.env.store.recordAttemptReceipt({
    attemptId: "att:w12:1", state: "recorded", hostCall: "unknown", transcript: "unknown",
    channel: "unknown", phone: "unknown", attribution: "none",
  }).outcome, "applied");
  const state = rigged.env.store.state();
  ensurePublicationSchema(rigged.env.store.db);
  const snapshot = rigged.snapshot({ availability: "unavailable", pet: { state: "online", observedAt: at } });
  rigged.env.store.transaction((tx) => {
    tx.db.prepare(`INSERT INTO publication_attempt_context
      (attempt_id, proposal_id, scope_ref, binding_epoch, route_revision, policy_revision, session_epoch,
       session_id, generation_ref, route_ref, input_seq, day_id, content_event_id, effective_version,
       target, content_key, recipient_ref, required_grants_json, route_signal, visibility,
       external_decision, external_reason, external_snapshot_json, external_checked_at, external_recovery,
       suppressed, suppression_reason, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "att:w12:1", rigged.proposal.proposalId, state.scopeRef, state.bindingEpoch, "rev-1", state.policyRevision,
      state.sessionEpoch, "g1", "gen-1", ROUTE, state.inputSeq, dayId, "ce:w12", "v1", "T:w12", "ck:w12",
      "owner-dm", "[]", "unknown", "unknown", "main_only_fallback",
      "wechat_unavailable:availability_unavailable", JSON.stringify(snapshot), at + 10, 1,
      1, "transport_suppressed", at, at,
    );
  });
  const query = channelStatusQuery(rigged.env.store, { now: at + 11 });
  assert.equal(query.lastDecision?.source, "w11_attempt");
  assert.equal(query.lastDecision?.decision, "main_only_fallback");
  assert.equal(query.readiness?.petState, "online");
  assert.equal(query.deliveries.length, 1);
  const delivery = query.deliveries[0]!;
  assert.equal(delivery.attemptId, "att:w12:1");
  assert.equal(delivery.hostCall, "unknown");
  assert.equal(delivery.transcript, "unknown");
  assert.equal(delivery.channel, "unknown");
  assert.equal(delivery.phone, "unknown");
  assert.equal(delivery.visibility, "unknown");
  assert.equal(delivery.externalDecision, "main_only_fallback");
  assert.equal(delivery.externalReason, "wechat_unavailable:availability_unavailable");
  assert.equal(delivery.suppressed, true);
  assert.equal(delivery.recipientRef, "owner-dm");
  assert.equal(delivery.routeRef, ROUTE);
  assert.equal(delivery.routeRevision, "rev-1");
  assert.equal(delivery.normalPath, "reconcile_only");
  // The effective W11 decision is read-only; the query itself never changes
  // how the unknown attempt would be handled.
  const readOnly = rigged.env.open({ readOnly: true });
  try {
    const viewed = channelStatusQuery(readOnly, { now: at + 11 });
    assert.equal(viewed.deliveries[0]?.suppressed, true);
    assert.equal(viewed.deliveries[0]?.normalPath, "reconcile_only");
  } finally {
    readOnly.close();
  }
});
