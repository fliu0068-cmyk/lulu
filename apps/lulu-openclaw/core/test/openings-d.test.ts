// W10 C10@2.0 E1: decisions 08/09 external-sync state machine.
// Synthetic local SQLite, fixed clock, scripted model/timing and an injected
// policy port only. No real model, network, WeChat, phone or personal data.

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, OpeningBook,
  type OpeningCandidateRecord, type OpeningExternalPolicySnapshot, type OpeningRules,
  type OpeningTimingInput,
} from "../index.ts";
import { ensureBudget } from "../budget/index.ts";
import { fixedClock, newStore } from "./store-support.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2027-01-05T00:00:00Z");
const ROUTE = "route-weixin-1";
const CHANNEL_BINDING = "bind:wechat-account-a";

function idleTiming(at: number): OpeningTimingInput {
  return { attention: "idle", lastOwnerActivityAt: at - HOUR };
}

interface RigOptions {
  readonly rules?: Partial<OpeningRules>;
  readonly withPolicyPort?: boolean;
}

function rig(t: TestContext, options: RigOptions = {}) {
  const env = newStore(t, { clock: fixedClock(T0) });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const controls = new ControlBook(env.store, { now: env.now });
  let policy: OpeningExternalPolicySnapshot | null = null;
  const book = new OpeningBook({
    store: env.store, now: env.now, controls, experienceMode: "disabled",
    rules: {
      timeZone: "Asia/Shanghai", quietStart: 0, quietEnd: 0, idleMs: 0, intervalMs: 0,
      proposalTtlMs: 5 * 60_000, ...(options.rules ?? {}),
    },
    ...(options.withPolicyPort === false ? {} : { externalPolicy: async () => policy }),
    externalPolicyMaxAgeMs: 60_000,
    petFreshnessMs: 60_000,
  });
  const grant = (target: string) => {
    const result = controls.grant({
      target, purpose: "opening", evidence: { eventId: "grant:" + target, quote: "授权 " + target },
      expiresAt: env.clock.at + 30 * DAY,
    });
    assert.equal(result.result, "applied", JSON.stringify(result));
  };
  const register = (id: string, target = "T:" + id): OpeningCandidateRecord => {
    grant(target);
    const at = env.clock.at;
    const registered = book.registerCandidate({
      contentEventId: "ce:" + id, version: "v1", origin: "owner_update", target,
      contentKey: "ck:" + id, classId: "owner_update", factual: false,
      validUntil: at + 5 * DAY, requiredGrants: [{ target, purpose: "opening" }],
      routeRef: ROUTE, recipientRef: "owner-dm", title: "标题 " + id, body: "内容 " + id,
    });
    assert.equal(registered.outcome, "applied", JSON.stringify(registered));
    return registered.candidate!;
  };
  const propose = async (text: string, id = "one") => {
    register(id);
    const at = env.clock.at;
    return book.compare({
      now: at, timing: idleTiming(at), route: { routeRef: ROUTE, recipientRef: "owner-dm" },
      model: (view) => {
        const chosen = view.candidates[0];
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
      channelBindingRef: CHANNEL_BINDING,
    },
    pet: { state: "online", observedAt: env.clock.at },
    muted: false,
    ...overrides,
  });
  return { env, controls, book, grant, register, propose, snapshot, setPolicy: (value: OpeningExternalPolicySnapshot | null) => { policy = value; } };
}

type Rig = ReturnType<typeof rig>;

test("W10 D decision 08: independent permission, capability and at-time eligibility gate external sync", async (t) => {
  const rigged = rig(t);
  const proposal = (await rigged.propose("合格开场。")).proposal!;
  const evaluate = (overrides: Partial<OpeningExternalPolicySnapshot> = {}) =>
    rigged.book.evaluateExternalSync({
      proposalId: proposal.proposalId, snapshot: rigged.snapshot(overrides), at: rigged.env.clock.at,
    });

  const ok = evaluate();
  assert.equal(ok.decision, "sync");
  assert.equal(ok.reason, null);
  assert.equal(ok.checks.permission, "ok");
  assert.equal(ok.checks.capability, "ok");
  assert.equal(ok.checks.eligibility, "ok");
  assert.equal(ok.checks.listener, "ok");
  assert.equal(ok.checks.inbound, "ok");
  assert.equal(ok.checks.outbound, "ok");
  assert.equal(ok.observedAt, rigged.env.clock.at);

  // No independent permission / revoked / unverified: never queued, no
  // backfill, and the main-session publication may still proceed.
  for (const permission of ["not_requested", "revoked", "unverified"] as const) {
    const result = evaluate({ permission });
    assert.equal(result.decision, "not_requested", permission);
    assert.equal(result.reason, "permission_" + permission);
    assert.equal(result.checks.permission, "not_requested");
  }
  // Capability not verified/closed or at-time ineligible is also not_requested.
  assert.equal(evaluate({ capability: "not_ready" }).decision, "not_requested");
  assert.equal(evaluate({ eligibility: "ineligible" }).decision, "not_requested");
  // Unknown capability or eligibility is not guessed: defer.
  assert.equal(evaluate({ capability: "unknown" }).decision, "deferred_pending_recheck");
  assert.equal(evaluate({ eligibility: "unknown" }).decision, "deferred_pending_recheck");
});

test("W10 D decision 09: unavailable + pet online is main-only; offline defers; unknown never guesses", async (t) => {
  const rigged = rig(t);
  const proposal = (await rigged.propose("微信不可用时降级。")).proposal!;
  const at = rigged.env.clock.at;
  const evaluate = (overrides: Partial<OpeningExternalPolicySnapshot> = {}) =>
    rigged.book.evaluateExternalSync({ proposalId: proposal.proposalId, snapshot: rigged.snapshot(overrides), at });

  const online = evaluate({ availability: "unavailable", pet: { state: "online", observedAt: at } });
  assert.equal(online.decision, "main_only_fallback");
  assert.equal(online.reason, "wechat_unavailable:availability_unavailable");
  assert.equal(online.checks.pet, "online");

  const offline = evaluate({ availability: "unavailable", pet: { state: "offline", observedAt: at } });
  assert.equal(offline.decision, "deferred_pending_recheck");
  assert.equal(offline.reason, "wechat_unavailable:availability_unavailable:pet_offline");

  const unknownPet = evaluate({ availability: "unavailable", pet: { state: "unknown", observedAt: at } });
  assert.equal(unknownPet.decision, "deferred_pending_recheck");
  assert.match(unknownPet.reason!, /pet_unknown$/);

  // Stale pet evidence is unknown, never online/offline.
  const stalePet = evaluate({
    availability: "unavailable", pet: { state: "online", observedAt: at - 61_000 },
  });
  assert.equal(stalePet.decision, "deferred_pending_recheck");
  assert.equal(stalePet.checks.pet, "unknown_or_stale");

  // Confirmed partial failures degrade separately; duplicate listeners never
  // start a second listener and follow the same unavailable branch.
  assert.equal(evaluate({ listener: "duplicate", pet: { state: "online", observedAt: at } }).reason,
    "wechat_unavailable:listener_duplicate");
  assert.equal(evaluate({ listener: "none", pet: { state: "online", observedAt: at } }).decision, "main_only_fallback");
  assert.equal(evaluate({ inbound: "degraded", pet: { state: "online", observedAt: at } }).reason,
    "wechat_unavailable:inbound_degraded");
  assert.equal(evaluate({ outbound: "degraded", pet: { state: "online", observedAt: at } }).reason,
    "wechat_unavailable:outbound_degraded");
  // Unknown availability/listener/health can never be guessed, even with an
  // online pet; it defers.
  for (const overrides of [
    { availability: "unknown" as const }, { listener: "unknown" as const },
    { inbound: "unknown" as const }, { outbound: "unknown" as const },
  ]) {
    const result = evaluate({ ...overrides, pet: { state: "online", observedAt: at } });
    assert.equal(result.decision, "deferred_pending_recheck", JSON.stringify(overrides));
  }
  // When WeChat is available the pet state is irrelevant to the sync.
  assert.equal(evaluate({ pet: { state: "offline", observedAt: at } }).decision, "sync");
  assert.equal(evaluate({ pet: { state: "unknown", observedAt: null } }).decision, "sync");
});

test("W10 D freshness, binding, route version and mute are independently enforced", async (t) => {
  const rigged = rig(t);
  const proposal = (await rigged.propose("绑定与路由。")).proposal!;
  const at = rigged.env.clock.at;
  const evaluate = (overrides: Partial<OpeningExternalPolicySnapshot> = {}) =>
    rigged.book.evaluateExternalSync({ proposalId: proposal.proposalId, snapshot: rigged.snapshot(overrides), at });

  assert.equal(evaluate({ observedAt: at - 61_000 }).reason, "policy_stale");
  assert.equal(evaluate({ observedAt: at + 120_000 }).reason, "policy_observed_at_unknown");
  assert.equal(evaluate({ muted: true }).reason, "muted");
  assert.equal(evaluate({ muted: "unknown" }).reason, "mute_unknown");
  // Rebind / route change never sends old content to the new account.
  assert.equal(evaluate({
    binding: { bindingEpoch: "old-binding", routeRef: ROUTE, routeRevision: "rev-1" },
  }).reason, "rebind");
  assert.equal(evaluate({
    binding: { bindingEpoch: rigged.env.store.bindingEpoch, routeRef: "route-new", routeRevision: "rev-1" },
  }).reason, "route_changed");
  assert.equal(evaluate({
    binding: { bindingEpoch: rigged.env.store.bindingEpoch, routeRef: ROUTE, routeRevision: "" },
  }).reason, "route_revision_unknown");
  assert.equal(evaluate({ binding: null }).reason, "binding_unknown");

  // A claimed attempt pins its route revision and channel binding; recovery
  // with a newer revision or binding is blocked.
  const linked = rigged.book.recordAttempt({
    attemptId: "att:route-1", proposalId: proposal.proposalId, at, state: "claimed",
    routeRevision: "rev-1", channelBindingRef: CHANNEL_BINDING,
  });
  assert.equal(linked.outcome, "applied", JSON.stringify(linked));
  const withAttempt = (overrides: Partial<OpeningExternalPolicySnapshot> = {}) =>
    rigged.book.evaluateExternalSync({
      proposalId: proposal.proposalId, attemptId: "att:route-1", snapshot: rigged.snapshot(overrides),
      at, mode: "recovery",
    });
  assert.equal(withAttempt().decision, "sync");
  assert.equal(withAttempt({
    binding: { bindingEpoch: rigged.env.store.bindingEpoch, routeRef: ROUTE, routeRevision: "rev-2", channelBindingRef: CHANNEL_BINDING },
  }).reason, "route_changed");
  assert.equal(withAttempt({
    binding: { bindingEpoch: rigged.env.store.bindingEpoch, routeRef: ROUTE, routeRevision: "rev-1", channelBindingRef: "bind:other" },
  }).reason, "rebind");
});

test("W10 D recovery processes withdrawal, pending input, expiry and mute before re-evaluation", async (t) => {
  {
    const rigged = rig(t);
    const proposal = (await rigged.propose("撤回优先。")).proposal!;
    const at = rigged.env.clock.at;
    rigged.book.withdrawProposal(proposal.proposalId, "owner_stop");
    const result = rigged.book.evaluateExternalSync({
      proposalId: proposal.proposalId, snapshot: rigged.snapshot(), at,
    });
    assert.equal(result.decision, "blocked");
    assert.equal(result.reason, "proposal_withdrawn");
    assert.equal(result.checks.withdrawal, "blocked");
  }
  {
    const rigged = rig(t);
    await rigged.propose("待处理输入优先。");
    const inbound = rigged.env.store.registerInbound({
      sourceNamespace: "weixin.test", sourceMessageId: "late-1", contentFingerprint: "fp:late-1",
      receivedAt: rigged.env.clock.at,
    });
    assert.equal(inbound.outcome, "applied");
    const result = rigged.book.evaluateExternalSync({
      proposalId: rigged.book.proposals()[0]!.proposalId, snapshot: rigged.snapshot(), at: rigged.env.clock.at,
    });
    assert.equal(result.decision, "deferred_pending_recheck");
    assert.equal(result.reason, "pending_input");
    assert.equal(result.checks.pending_input, "deferred");
  }
  {
    const rigged = rig(t);
    const proposal = (await rigged.propose("邀请撤回优先。")).proposal!;
    const at = rigged.env.clock.at;
    assert.equal(rigged.book.recordAttempt({
      attemptId: "att:withdraw-1", proposalId: proposal.proposalId, at, state: "claimed",
    }).outcome, "applied");
    assert.equal(rigged.book.withdrawInvitation({
      attemptId: "att:withdraw-1", reason: "withdrawn", at: at + 1,
    }).outcome, "applied");
    const result = rigged.book.evaluateExternalSync({
      proposalId: proposal.proposalId, attemptId: "att:withdraw-1", snapshot: rigged.snapshot(), at: at + 2,
      mode: "recovery",
    });
    assert.equal(result.decision, "blocked");
    assert.equal(result.reason, "invitation_ineligible");
  }
  {
    const rigged = rig(t);
    const proposal = (await rigged.propose("过期优先。")).proposal!;
    const at = rigged.env.clock.at + 6 * 60_000;
    rigged.env.clock.at = at;
    const result = rigged.book.evaluateExternalSync({
      proposalId: proposal.proposalId, snapshot: rigged.snapshot(), at,
    });
    assert.equal(result.decision, "blocked");
    assert.equal(result.reason, "expired");
    assert.equal(result.checks.expiry, "blocked");
  }
  {
    const rigged = rig(t);
    const proposal = (await rigged.propose("静音优先。")).proposal!;
    const result = rigged.book.evaluateExternalSync({
      proposalId: proposal.proposalId, snapshot: rigged.snapshot({ muted: true }), at: rigged.env.clock.at,
    });
    assert.equal(result.decision, "blocked");
    assert.equal(result.reason, "muted");
    assert.equal(result.checks.mute, "blocked");
  }
});

test("W10 D final state is observable on the proposal/attempt without creating attempts or counts", async (t) => {
  const rigged = rig(t);
  const proposal = (await rigged.propose("可观察状态。")).proposal!;
  const at = rigged.env.clock.at;
  const attemptsBefore = rigged.book.attempts().length;
  const recorded = rigged.book.recordExternalSync({
    proposalId: proposal.proposalId, snapshot: rigged.snapshot({ availability: "unavailable", pet: { state: "online", observedAt: at } }), at,
  });
  assert.equal(recorded.decision, "main_only_fallback");
  const proposalState = rigged.book.externalSyncState({ proposalId: proposal.proposalId });
  assert.equal(proposalState?.decision, "main_only_fallback");
  assert.equal(proposalState?.reason, "wechat_unavailable:availability_unavailable");
  assert.equal(proposalState?.snapshot?.pet.state, "online");
  assert.equal(proposalState?.checks.pet, "online");
  assert.equal(rigged.book.attempts().length, attemptsBefore, "evaluation never claims or counts");

  // A recovery evaluation on the original attempt overwrites only the latest
  // state and preserves the attempt identity.
  assert.equal(rigged.book.recordAttempt({
    attemptId: "att:observe-1", proposalId: proposal.proposalId, at, state: "claimed",
    routeRevision: "rev-1", channelBindingRef: CHANNEL_BINDING,
  }).outcome, "applied");
  const recovery = rigged.book.recordExternalSync({
    proposalId: proposal.proposalId, attemptId: "att:observe-1",
    snapshot: rigged.snapshot({ availability: "unavailable", pet: { state: "offline", observedAt: at } }),
    at, mode: "recovery",
  });
  assert.equal(recovery.decision, "deferred_pending_recheck");
  assert.equal(recovery.recovery, true);
  const attemptState = rigged.book.externalSyncState({ attemptId: "att:observe-1" });
  assert.equal(attemptState?.decision, "deferred_pending_recheck");
  assert.equal(attemptState?.recovery, true);
  assert.ok(rigged.book.externalSyncStates().some((item) => item.attemptId === "att:observe-1"));
  assert.equal(rigged.book.attempts().length, 1);

  // The explicitly injected port path also works and has no production switch.
  const before = rigged.book.status().revision;
  rigged.setPolicy(rigged.snapshot({ permission: "not_requested" }));
  const refreshed = await rigged.book.refreshExternalSync({ proposalId: proposal.proposalId });
  assert.equal(refreshed.decision, "not_requested");
  assert.equal(refreshed.reason, "permission_not_requested");
  assert.equal(rigged.book.status().revision, before, "external evaluation is not a new opening decision");

  const noPort = rig(t, { withPolicyPort: false });
  const p2 = (await noPort.propose("无端口保守暂缓。")).proposal!;
  const deferred = await noPort.book.refreshExternalSync({ proposalId: p2.proposalId });
  assert.equal(deferred.decision, "deferred_pending_recheck");
  assert.equal(deferred.reason, "policy_port_unavailable");
});

test("W10 D conservative policy: not_requested and unavailable+online branches need no WeChat binding/route", async (t) => {
  const rigged = rig(t);
  const proposal = (await rigged.propose("保守策略仍可主会话。")).proposal!;
  const at = rigged.env.clock.at;
  const evaluate = (overrides: Partial<OpeningExternalPolicySnapshot> = {}) =>
    rigged.book.evaluateExternalSync({
      proposalId: proposal.proposalId, snapshot: rigged.snapshot(overrides), at,
    });
  const unknownChannel = {
    listener: "unknown" as const, inbound: "unknown" as const, outbound: "unknown" as const,
    availability: "unknown" as const, pet: { state: "unknown" as const, observedAt: null },
    binding: null,
  };
  const noRoute = { binding: null };

  // No independent permission / unverified permission: not_requested, and
  // listener/health/availability/pet/binding/route are never consulted.
  for (const permission of ["not_requested", "revoked", "unverified"] as const) {
    const result = evaluate({ ...unknownChannel, permission });
    assert.equal(result.decision, "not_requested", permission);
    assert.equal(result.reason, "permission_" + permission);
    assert.equal(result.checks.permission, "not_requested");
    assert.equal("rebind" in result.checks, false, "no WeChat binding check on this branch");
    assert.equal("route" in result.checks, false, "no WeChat route check on this branch");
    assert.equal(result.checks.listener, undefined, "listener is not consulted");
    assert.equal(result.checks.pet, undefined, "pet is not consulted");
  }
  // Capability not accepted/ready or at-time ineligible: not_requested.
  const capability = evaluate({ ...unknownChannel, capability: "not_ready" });
  assert.equal(capability.decision, "not_requested");
  assert.equal(capability.reason, "capability_not_ready");
  assert.equal("rebind" in capability.checks, false);
  const ineligible = evaluate({ ...unknownChannel, eligibility: "ineligible" });
  assert.equal(ineligible.decision, "not_requested");
  assert.equal(ineligible.reason, "eligibility_ineligible");
  assert.equal("route" in ineligible.checks, false);

  // Unknown capability/eligibility still defers (never guessed).
  assert.equal(evaluate({ ...noRoute, capability: "unknown" }).decision, "deferred_pending_recheck");
  assert.equal(evaluate({ ...noRoute, eligibility: "unknown" }).decision, "deferred_pending_recheck");

  // Confirmed unavailable + fresh online pet: main-only fallback without any
  // WeChat binding/route.
  const online = evaluate({
    ...noRoute, availability: "unavailable", pet: { state: "online", observedAt: at },
  });
  assert.equal(online.decision, "main_only_fallback");
  assert.equal(online.reason, "wechat_unavailable:availability_unavailable");
  assert.equal(online.checks.pet, "online");
  assert.equal("rebind" in online.checks, false);
  assert.equal("route" in online.checks, false);

  // Confirmed unavailable + offline/unknown/stale pet: defer, no placeholder.
  for (const pet of [
    { state: "offline" as const, observedAt: at },
    { state: "unknown" as const, observedAt: at },
    { state: "online" as const, observedAt: at - 61_000 },
  ]) {
    const deferred = evaluate({ ...noRoute, availability: "unavailable", pet });
    assert.equal(deferred.decision, "deferred_pending_recheck", JSON.stringify(pet));
    assert.equal("rebind" in deferred.checks, false);
  }

  // Sync is the only branch that requires a proven binding and route.
  const missingBinding = evaluate({ binding: null });
  assert.equal(missingBinding.decision, "deferred_pending_recheck");
  assert.equal(missingBinding.reason, "binding_unknown");
  const routeChanged = evaluate({
    binding: {
      bindingEpoch: rigged.env.store.bindingEpoch, routeRef: "route-new",
      routeRevision: "rev-1", channelBindingRef: CHANNEL_BINDING,
    },
  });
  assert.equal(routeChanged.decision, "blocked");
  assert.equal(routeChanged.reason, "route_changed");
  assert.equal(evaluate().decision, "sync");
});
