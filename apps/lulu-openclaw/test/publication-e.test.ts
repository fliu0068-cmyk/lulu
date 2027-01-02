// W11 E1: HandoffGuard + persistent original-attempt state wired into the real
// publication handoff path. Synthetic store/host/policy only; main-session
// behavior and the production-closed default are preserved.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ControlBook, OpeningBook,
  type OpeningCompareResult, type OpeningExternalPolicySnapshot, type OpeningTimingInput,
} from "../core/index.ts";
import { ensureBudget } from "../core/budget/index.ts";
import { fixedClock, newStore } from "../core/test/store-support.ts";
import {
  PublicationBook, SyntheticHost, publicationChannelBindingRef,
} from "../src/publication/index.ts";
import type { Model } from "../src/model.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FI = Date.parse("2027-01-04T02:00:00Z");
const ROUTE = "route-weixin-1";

function idleTiming(at: number): OpeningTimingInput {
  return { attention: "idle", lastOwnerActivityAt: at - HOUR };
}

interface ERigOptions {
  readonly externalDelivery?: "closed" | "enabled";
  readonly permission?: "granted" | "not_requested" | "revoked" | "unverified";
}

function eRig(t: TestContext, options: ERigOptions = {}) {
  const env = newStore(t, { clock: fixedClock(FI) });
  env.store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" }));
  const controls = new ControlBook(env.store, { now: env.now });
  const book = new OpeningBook({
    store: env.store, now: env.now, controls, experienceMode: "disabled",
    rules: {
      timeZone: "Asia/Shanghai", quietStart: 0, quietEnd: 0, idleMs: 0, intervalMs: 0,
      proposalTtlMs: 5 * 60_000,
    },
  });
  const host = new SyntheticHost({ now: env.now, probe: "unknown", messageIds: false });
  const model: Model = async (prompt, signal) => {
    signal.throwIfAborted();
    if (!prompt.startsWith("LULU_PUBLISH_VERIFY")) throw Error("unexpected model prompt");
    return { grounded: true };
  };
  const snapshot = (): OpeningExternalPolicySnapshot => ({
    observedAt: env.clock.at,
    permission: options.permission ?? "granted",
    capability: "ready", eligibility: "eligible",
    listener: "unique", inbound: "healthy", outbound: "healthy", availability: "available",
    binding: {
      bindingEpoch: env.store.bindingEpoch, routeRef: ROUTE, routeRevision: "rev-1",
      channelBindingRef: publicationChannelBindingRef(host.state.channel, host.state.accountId),
    },
    pet: { state: "online", observedAt: env.clock.at },
    muted: false,
  });
  let policyProvider: (() => OpeningExternalPolicySnapshot | null) = () => snapshot();
  const build = () => new PublicationBook({
    store: env.store, now: env.now, openings: book, controls, host, model,
    timing: async () => idleTiming(env.clock.at),
    externalDelivery: options.externalDelivery ?? "enabled",
    externalPolicy: async () => policyProvider(),
    budget: { timeZone: "Asia/Shanghai" },
    owner: { senderId: "owner-dm", channel: "openclaw-weixin", accountId: "bot" },
  });
  const publisher = build();
  const target = "T-e";
  const grant = controls.grant({
    target, purpose: "opening",
    evidence: { eventId: "grant:" + target, quote: "授权 " + target },
    expiresAt: env.clock.at + 30 * DAY,
  });
  assert.equal(grant.result, "applied", JSON.stringify(grant));
  const added = book.registerCandidate({
    contentEventId: "ce:e", version: "v1", origin: "owner_update", target,
    contentKey: "ck:e", classId: "owner_update", factual: false,
    validUntil: env.clock.at + 5 * DAY,
    requiredGrants: [{ target, purpose: "opening" }],
    routeRef: ROUTE, recipientRef: "owner-dm", title: "标题", body: "内容",
  });
  assert.equal(added.outcome, "applied", JSON.stringify(added));
  const propose = async (text: string): Promise<NonNullable<OpeningCompareResult["proposal"]>> => {
    const compared = await book.compare({
      now: env.clock.at, timing: idleTiming(env.clock.at),
      route: { routeRef: ROUTE, recipientRef: "owner-dm" },
      model: (view) => {
        const chosen = view.candidates[0]?.candidateId;
        return chosen ? { action: "say", candidateId: chosen, text } : { action: "skip" };
      },
    });
    assert.equal(compared.outcome, "say", JSON.stringify(compared));
    return compared.proposal!;
  };
  return {
    env, host, book, publisher, propose, snapshot, build,
    setProvider: (value: () => OpeningExternalPolicySnapshot | null) => { policyProvider = value; },
  };
}

test("E1 valid first send: guard persists handed state, no content copy, and a later reconcile never resends", async (t) => {
  const rig = eRig(t);
  const proposal = await rig.propose("同步开场。");
  const result = await rig.publisher.publish(proposal.proposalId);
  assert.equal(result.outcome, "published", JSON.stringify(result));
  assert.equal(result.externalDecision, "sync");
  assert.equal(rig.host.state.calls.length, 1, "one host handoff");
  assert.equal(rig.host.state.calls[0]!.deliver, true);
  const stored = rig.publisher.guardRecord(result.attemptId!);
  assert.equal(stored?.handoff, "handed");
  assert.equal(stored?.state, "handed");
  assert.equal(stored?.attempt.content, "", "guard store keeps no second content copy");
  // A fresh PublicationBook instance over the same SQLite store sees the
  // persisted handed state and only reconciles (no second host call).
  const restarted = rig.build();
  assert.equal(restarted.guardRecord(result.attemptId!)?.handoff, "handed");
  const recovered = await restarted.recoverHandoff(result.attemptId!);
  assert.equal(recovered.outcome, "blocked");
  assert.match(recovered.reason ?? "", /reconcile_only:already-handed-to-host/u);
  assert.equal(rig.host.state.calls.length, 1, "handed attempt is never resent");
  const gate = await restarted.preDeliveryGate({
    deliveryKey: "plugin-notice:lulu:" + stored!.attempt.idempotencyKey,
    phase: "dispatch", channel: "openclaw-weixin", to: "owner-dm", accountId: "bot",
  });
  assert.equal(gate.allow, false, "a completed handed attempt is denied at the pre-channel gate");
  assert.equal(rig.host.state.calls.length, 1);
});

test("E1 valid unhanded attempt: guard blocks before the host call, then the same persisted attempt is handed at most once after a fresh instance", async (t) => {
  const rig = eRig(t);
  let calls = 0;
  // Calls 1 and 2 are the initial/final policy reads. The third read is the
  // guard's last-moment revalidation: make it unknown so the guard blocks
  // before the host call and leaves the attempt not_handed.
  rig.setProvider(() => {
    calls += 1;
    return calls === 3 ? null : rig.snapshot();
  });
  const proposal = await rig.propose("待恢复开场。");
  const blocked = await rig.publisher.publish(proposal.proposalId);
  assert.equal(blocked.outcome, "blocked", JSON.stringify(blocked));
  assert.match(blocked.reason ?? "", /^handoff_blocked:/u);
  assert.equal(rig.host.state.calls.length, 0, "guard blocked before the host call");
  const attemptId = blocked.attemptId!;
  assert.equal(rig.publisher.guardRecord(attemptId)?.handoff, "not_handed");
  const gate = await rig.publisher.preDeliveryGate({
    deliveryKey: "plugin-notice:lulu:" + rig.publisher.guardRecord(attemptId)!.attempt.idempotencyKey,
    phase: "dispatch", channel: "openclaw-weixin", to: "owner-dm", accountId: "bot",
  });
  assert.equal(gate.allow, false, "not-handed guard state fails closed at the pre-channel gate");

  rig.setProvider(() => rig.snapshot());
  const restarted = rig.build();
  const recovered = await restarted.recoverHandoff(attemptId);
  assert.equal(recovered.outcome, "published", JSON.stringify(recovered));
  assert.equal(recovered.hostCalls, 1);
  assert.equal(rig.host.state.calls.length, 1, "the persisted not-handed attempt was handed once");
  assert.equal(rig.host.state.calls[0]!.deliver, true);
  assert.equal(restarted.guardRecord(attemptId)?.handoff, "handed");
  const handedAgain = await restarted.recoverHandoff(attemptId);
  assert.equal(handedAgain.outcome, "blocked");
  assert.match(handedAgain.reason ?? "", /reconcile_only:already-handed-to-host/u);
  assert.equal(rig.host.state.calls.length, 1, "never handed twice");
});

test("E1 default closed and not_requested keep the main-session-only path with no guard handoff", async (t) => {
  const closed = eRig(t, { externalDelivery: "closed" });
  const proposalClosed = await closed.propose("外部关闭开场。");
  const closedResult = await closed.publisher.publish(proposalClosed.proposalId);
  assert.equal(closedResult.outcome, "published", JSON.stringify(closedResult));
  assert.equal(closedResult.externalDecision, "main_only_fallback");
  assert.equal(closedResult.externalReason, "external_delivery_closed");
  assert.equal(closed.host.state.calls.length, 1);
  assert.equal(closed.host.state.calls[0]!.deliver, false, "production closed never requests the channel");
  assert.equal(closed.host.state.channelCalls.length, 0);
  assert.equal(closed.publisher.guardRecord(closedResult.attemptId!), undefined,
    "no external guard handoff is created when the main-session-only path runs");

  const notRequested = eRig(t, { permission: "not_requested" });
  const proposalNot = await notRequested.propose("未请求开场。");
  const notResult = await notRequested.publisher.publish(proposalNot.proposalId);
  assert.equal(notResult.outcome, "published", JSON.stringify(notResult));
  assert.equal(notResult.externalDecision, "not_requested");
  assert.equal(notRequested.host.state.calls.length, 1);
  assert.equal(notRequested.host.state.calls[0]!.deliver, false);
  assert.equal(notRequested.host.state.channelCalls.length, 0);
});
