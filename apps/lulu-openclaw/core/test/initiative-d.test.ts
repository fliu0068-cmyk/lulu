// W10 C10@2.0 E1 integration checks: external sync stays outside explicit
// reminders/default conversation, and an offline deferral keeps exactly one
// selection re-evaluable without a placeholder, attempt or count.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, OpeningBook,
  type OpeningExternalPolicySnapshot, type OpeningTimingInput,
} from "../index.ts";
import { ensureBudget, usage } from "../budget/index.ts";
import { fixedClock, newStore } from "./store-support.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2027-01-05T00:00:00Z");
const ROUTE = "route-weixin-1";

function idleTiming(at: number): OpeningTimingInput {
  return { attention: "idle", lastOwnerActivityAt: at - HOUR };
}

function rig(t: TestContext, withPort = true) {
  const env = newStore(t, { clock: fixedClock(T0) });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const controls = new ControlBook(env.store, { now: env.now });
  let policy: OpeningExternalPolicySnapshot | null = null;
  const book = new OpeningBook({
    store: env.store, now: env.now, controls, experienceMode: "disabled",
    rules: { timeZone: "Asia/Shanghai", quietStart: 0, quietEnd: 0, idleMs: 0, intervalMs: 0, proposalTtlMs: 5 * 60_000 },
    ...(withPort ? { externalPolicy: async () => policy } : {}),
    externalPolicyMaxAgeMs: 60_000, petFreshnessMs: 60_000,
  });
  const grant = (target: string) => {
    const result = controls.grant({
      target, purpose: "opening", evidence: { eventId: "grant:" + target, quote: "授权 " + target },
      expiresAt: env.clock.at + 30 * DAY,
    });
    assert.equal(result.result, "applied", JSON.stringify(result));
  };
  const register = (id: string, target = "T:" + id): void => {
    grant(target);
    const at = env.clock.at;
    const registered = book.registerCandidate({
      contentEventId: "ce:" + id, version: "v1", origin: "owner_update", target,
      contentKey: "ck:" + id, classId: "owner_update", factual: false, validUntil: at + 5 * DAY,
      requiredGrants: [{ target, purpose: "opening" }], routeRef: ROUTE, recipientRef: "owner-dm",
      title: "标题 " + id, body: "内容 " + id,
    });
    assert.equal(registered.outcome, "applied", JSON.stringify(registered));
  };
  const propose = (text: string, pick?: string) => {
    const at = env.clock.at;
    return book.compare({
      now: at, timing: idleTiming(at), route: { routeRef: ROUTE, recipientRef: "owner-dm" },
      model: (view) => {
        const chosen = pick ? view.candidates.find((item) => item.candidateId === pick) : view.candidates[0];
        return chosen ? { action: "say", candidateId: chosen.candidateId, text } : { action: "skip" };
      },
    });
  };
  const snapshot = (overrides: Partial<OpeningExternalPolicySnapshot> = {}): OpeningExternalPolicySnapshot => ({
    observedAt: env.clock.at,
    permission: "granted", capability: "ready", eligibility: "eligible",
    listener: "unique", inbound: "healthy", outbound: "healthy", availability: "available",
    binding: {
      bindingEpoch: env.store.bindingEpoch, routeRef: ROUTE, routeRevision: "rev-1",
      channelBindingRef: "bind:wechat-account-a",
    },
    pet: { state: "online", observedAt: env.clock.at },
    muted: false,
    ...overrides,
  });
  const openingAttemptUsed = () => env.store.transaction((tx) =>
    usage(tx, {}, { timeZone: "Asia/Shanghai" }).byMeter.opening_attempt.used);
  return {
    env, controls, book, register, propose, snapshot, openingAttemptUsed,
    setPolicy: (value: OpeningExternalPolicySnapshot | null) => { policy = value; },
  };
}

test("W10 D: offline deferral keeps one selection re-evaluable with zero placeholders/counts and reminders stay independent", async (t) => {
  const rigged = rig(t);
  rigged.register("a");
  const proposal = (await rigged.propose("暂缓后重评。")).proposal!;
  assert.equal(rigged.book.attempts().length, 0);
  assert.equal(rigged.openingAttemptUsed(), 0);

  const deferred = rigged.book.recordExternalSync({
    proposalId: proposal.proposalId,
    snapshot: rigged.snapshot({ availability: "unavailable", pet: { state: "offline", observedAt: rigged.env.clock.at } }),
  });
  assert.equal(deferred.decision, "deferred_pending_recheck");
  assert.equal(rigged.book.attempts().length, 0, "a deferral never pre-claims a placeholder");
  assert.equal(rigged.openingAttemptUsed(), 0, "a deferral never consumes an opening count");
  const proposals = rigged.book.proposals();
  assert.equal(proposals.length, 1, "the single selection stays re-evaluable");
  assert.equal(proposals[0]!.proposalId, proposal.proposalId);
  assert.equal(rigged.book.candidates({ state: "current" }).length, 1);
  assert.equal(rigged.book.externalSyncState({ proposalId: proposal.proposalId })?.decision, "deferred_pending_recheck");

  // Explicit reminders/ordinary replies have their own paths: recording one
  // neither consumes the opening nor changes the external decision.
  const reminder = rigged.book.recordActivity({
    at: rigged.env.clock.at + 60_000, eventId: "explicit-reminder:1", kind: "explicit_reminder",
  });
  assert.equal(reminder.outcome, "applied");
  assert.equal(rigged.book.attempts().length, 0);
  assert.equal(rigged.openingAttemptUsed(), 0);
  assert.equal(rigged.book.externalSyncState({ proposalId: proposal.proposalId })?.decision, "deferred_pending_recheck");

  // Recovery re-evaluates the same selection: pet still offline defers, a
  // fresh online pet with confirmed unavailability is main-only (no backfill).
  const stillOffline = await rigged.book.refreshExternalSync({ proposalId: proposal.proposalId });
  assert.equal(stillOffline.decision, "deferred_pending_recheck");
  rigged.setPolicy(rigged.snapshot({
    availability: "unavailable", pet: { state: "online", observedAt: rigged.env.clock.at },
  }));
  const mainOnly = await rigged.book.refreshExternalSync({ proposalId: proposal.proposalId });
  assert.equal(mainOnly.decision, "main_only_fallback");
  assert.equal(mainOnly.recovery, false);
  assert.equal(rigged.book.attempts().length, 0);
  assert.equal(rigged.openingAttemptUsed(), 0);
});

test("W10 D: all eligible candidates share one selection; there is no second WeChat-only value filter", async (t) => {
  const rigged = rig(t);
  rigged.register("a");
  rigged.register("b");
  const compared = await rigged.propose("同一次选择。");
  assert.equal(compared.outcome, "say");
  assert.ok(compared.proposal, "one proposal from one comparison");
  assert.equal(rigged.book.proposals().length, 1);
  assert.equal(rigged.book.attempts().length, 0);
  assert.equal(rigged.openingAttemptUsed(), 0);
  const id = compared.proposal!.proposalId;
  const synced = rigged.book.recordExternalSync({ proposalId: id, snapshot: rigged.snapshot() });
  assert.equal(synced.decision, "sync");
  // The other eligible candidate is still current for a later independent
  // comparison; the external decision did not run a second selection or
  // consume/attempt it.
  assert.equal(rigged.book.candidates({ state: "current" }).length, 2);
  assert.equal(rigged.book.attempts().length, 0);
  assert.equal(rigged.openingAttemptUsed(), 0);
  assert.equal(rigged.book.proposals().length, 1);
  const reminder = rigged.book.recordActivity({
    at: rigged.env.clock.at + 60_000, eventId: "explicit-reminder:2", kind: "explicit_reminder",
  });
  assert.equal(reminder.outcome, "applied");
  assert.equal(rigged.book.externalSyncState({ proposalId: id })?.decision, "sync");
  assert.equal(rigged.book.attempts().length, 0);
});

test("W10 D: no injected policy port means no external action and no live switch", async (t) => {
  const rigged = rig(t, false);
  rigged.register("a");
  const proposal = (await rigged.propose("默认不外部。")).proposal!;
  const refreshed = await rigged.book.refreshExternalSync({ proposalId: proposal.proposalId });
  assert.equal(refreshed.decision, "deferred_pending_recheck");
  assert.equal(refreshed.reason, "policy_port_unavailable");
  assert.equal(rigged.book.externalSyncState({ proposalId: proposal.proposalId }), null,
    "no decision is persisted without an explicit policy evaluation");
  assert.equal(rigged.book.attempts().length, 0);
  assert.equal(rigged.book.candidates({ state: "current" }).length, 1);
  assert.equal(rigged.openingAttemptUsed(), 0);
});

test("W10 D: conservative not_requested policy needs no WeChat binding/route and keeps main available", async (t) => {
  const rigged = rig(t);
  rigged.register("a");
  const proposal = (await rigged.propose("保守许可仍可主会话。")).proposal!;
  const conservative = rigged.snapshot({
    permission: "not_requested",
    binding: null,
    availability: "unknown",
    listener: "unknown",
    inbound: "unknown",
    outbound: "unknown",
    pet: { state: "unknown", observedAt: null },
  });
  const result = rigged.book.recordExternalSync({ proposalId: proposal.proposalId, snapshot: conservative });
  assert.equal(result.decision, "not_requested");
  assert.equal(result.reason, "permission_not_requested");
  assert.equal("rebind" in result.checks, false);
  assert.equal("route" in result.checks, false);
  assert.equal(result.checks.listener, undefined);
  assert.equal(result.checks.pet, undefined);
  assert.equal(rigged.book.attempts().length, 0);
  assert.equal(rigged.openingAttemptUsed(), 0);
  assert.equal(rigged.book.proposals().find((item) => item.proposalId === proposal.proposalId)?.state, "proposed");
  assert.equal(rigged.book.candidates({ state: "current" }).length, 1);
  const reminder = rigged.book.recordActivity({
    at: rigged.env.clock.at + 60_000, eventId: "explicit-reminder:3", kind: "explicit_reminder",
  });
  assert.equal(reminder.outcome, "applied");
  assert.equal(rigged.book.externalSyncState({ proposalId: proposal.proposalId })?.decision, "not_requested");
});
