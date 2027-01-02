// X14/X15 reusable fake policy driver tests (E2 synthetic). These decisions are
// not wired into src/publication; host wiring remains pending lead/d-host/d-sync.
// Run: node --test apps/lulu-openclaw/integration/wechat-d/policy.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import {
  decideOpening, evaluateReconnect, FakeOpeningDriver, wechatAvailability,
} from "../../src/wechat/policy.ts";

const clearBacklog = () => ({ pendingInput: false, withdrawals: false, rebind: false, expiry: false, mute: false });

function opening(overrides = {}) {
  return {
    permission: "granted", capability: "ready", wechat: "available", pet: "offline",
    handoff: "not_handed", backlog: clearBacklog(), ...overrides,
  };
}

function cloud(overrides = {}) {
  return {
    permission: "granted", capability: "ready",
    listener: { active: 1, unique: "yes" },
    inbound: "healthy", outbound: "healthy", login: "valid",
    pet: "offline", backlog: clearBacklog(), handoff: "not_handed",
    ...overrides,
  };
}

test("X14 permission and WeChat availability decide handoff, main-only, or defer with no backfill", () => {
  assert.deepEqual(decideOpening(opening()), {
    kind: "handoff", main: "write", wechat: "same-notice", reason: "eligible-and-usable", backfill: false,
  });
  // Pet online does not block WeChat when WeChat is available.
  assert.equal(decideOpening(opening({ pet: "online" })).kind, "handoff");

  // No independent permission: main may publish, WeChat is not requested and
  // this content can never be backfilled later.
  const noPermission = decideOpening(opening({ permission: "absent" }));
  assert.equal(noPermission.kind, "main-only");
  assert.equal(noPermission.main, "write");
  assert.equal(noPermission.wechat, "not_requested");
  assert.equal(noPermission.backfill, false);

  // Capability explicitly not accepted/closed is treated like no permission
  // for WeChat, not as a temporary failure to queue.
  const notReady = decideOpening(opening({ capability: "not_ready" }));
  assert.equal(notReady.kind, "main-only");
  assert.equal(notReady.wechat, "not_requested");

  // Confirmed unavailable with pet online: main only, never backfill.
  const onlineFault = decideOpening(opening({ wechat: "unavailable", pet: "online" }));
  assert.equal(onlineFault.kind, "main-only");
  assert.equal(onlineFault.main, "write");
  assert.equal(onlineFault.wechat, "deferred-no-backfill");
  assert.equal(onlineFault.backfill, false);

  // Confirmed unavailable and pet offline: defer without occupying the slot.
  const offlineFault = decideOpening(opening({ wechat: "unavailable", pet: "offline" }));
  assert.equal(offlineFault.kind, "defer");
  assert.equal(offlineFault.main, "none");
  assert.equal(offlineFault.wechat, "none");

  // Unknown availability or pet state never pretends online/available.
  assert.equal(decideOpening(opening({ wechat: "unknown" })).kind, "defer");
  assert.equal(decideOpening(opening({ wechat: "unavailable", pet: "unknown" })).reason, "pet-state-unknown");
  assert.equal(decideOpening(opening({ permission: "unknown" })).kind, "defer");
  assert.equal(decideOpening(opening({ capability: "unknown" })).kind, "defer");

  // Handed or unknown handoff is reconcile-only, no fallback or reroute.
  for (const handoff of ["handed", "unknown"]) {
    const plan = decideOpening(opening({ handoff }));
    assert.equal(plan.kind, "reconcile-only");
    assert.equal(plan.main, "none");
    assert.equal(plan.wechat, "reconcile-only");
    assert.equal(plan.backfill, false);
  }
});

test("X14 one content event is handed off at most once and main-only content is never backfilled", () => {
  const driver = new FakeOpeningDriver();
  const first = driver.decide("content-1", opening({ pet: "online" }));
  assert.equal(first.kind, "handoff");
  assert.equal(first.wechat, "same-notice");
  // Even if a caller re-decides the same content while claiming not_handed,
  // the driver already recorded the one handoff.
  const second = driver.decide("content-1", opening({ pet: "online" }));
  assert.equal(second.kind, "reconcile-only");
  assert.equal(second.reason, "content-already-handed-once");
  assert.equal(driver.stateOf("content-1").state, "handed-once");

  // No permission then later granted: old content stays not_requested.
  const driver2 = new FakeOpeningDriver();
  const noPermission = driver2.decide("content-2", opening({ permission: "absent" }));
  assert.equal(noPermission.wechat, "not_requested");
  const laterGranted = driver2.decide("content-2", opening({ permission: "granted" }));
  assert.equal(laterGranted.kind, "main-only");
  assert.equal(laterGranted.main, "none", "main was already written once");
  assert.equal(laterGranted.wechat, "not_requested");
  assert.match(laterGranted.reason, /no-backfill/u);

  // Unavailable + pet online then WeChat recovers: old content is not backfilled.
  const driver3 = new FakeOpeningDriver();
  const fault = driver3.decide("content-3", opening({ wechat: "unavailable", pet: "online" }));
  assert.equal(fault.wechat, "deferred-no-backfill");
  const recovered = driver3.decide("content-3", opening({ wechat: "available" }));
  assert.equal(recovered.kind, "main-only");
  assert.equal(recovered.main, "none");
  assert.equal(recovered.wechat, "deferred-no-backfill");
  assert.equal(recovered.backfill, false);

  // Unavailable + pet offline is a deferral: after recovery the same content
  // is re-evaluated and can be handed off once.
  const driver4 = new FakeOpeningDriver();
  const deferred = driver4.decide("content-4", opening({ wechat: "unavailable", pet: "offline" }));
  assert.equal(deferred.kind, "defer");
  const reevaluated = driver4.decide("content-4", opening({ wechat: "available", pet: "offline" }));
  assert.equal(reevaluated.kind, "handoff");
  const again = driver4.decide("content-4", opening({ wechat: "available", pet: "offline" }));
  assert.equal(again.kind, "reconcile-only");

  // A blocked content event never reopens.
  const driver5 = new FakeOpeningDriver();
  const withdrawn = driver5.decide("content-5", opening({ backlog: { ...clearBacklog(), withdrawals: true } }));
  assert.equal(withdrawn.kind, "block");
  const later = driver5.decide("content-5", opening());
  assert.equal(later.kind, "block");
  assert.equal(later.reason, "withdrawn");
});

test("X14 backlog withdrawal, rebind, pending input, expiry and mute are processed before delivery", () => {
  assert.equal(decideOpening(opening({ backlog: { ...clearBacklog(), withdrawals: true } })).reason, "withdrawn");
  assert.equal(decideOpening(opening({ backlog: { ...clearBacklog(), expiry: true } })).reason, "expired");
  assert.equal(decideOpening(opening({ backlog: { ...clearBacklog(), mute: true } })).reason, "muted");
  assert.equal(decideOpening(opening({ backlog: { ...clearBacklog(), rebind: true } })).reason, "rebind-requires-new-attempt");
  assert.equal(decideOpening(opening({ backlog: { ...clearBacklog(), pendingInput: true } })).reason, "pending-input-unverified");
  assert.equal(decideOpening(opening({ backlog: "unknown" })).reason, "backlog-not-reconciled");
});

test("X15 reconnect requires unique listener, valid login, backlog catch-up and both-direction health; no probe", () => {
  const healthy = evaluateReconnect(cloud());
  assert.equal(healthy.kind, "handoff");
  assert.equal(healthy.wechat, "same-notice");
  assert.deepEqual(healthy.cloud, {
    listener: "unchanged", startAnotherListener: false,
    inbound: "healthy", outbound: "healthy", login: "valid",
  });
  assert.equal(healthy.probeSend, false);
  assert.equal(healthy.reminder, "independent");

  const duplicate = evaluateReconnect(cloud({ listener: { active: 2, unique: "no" } }));
  assert.equal(duplicate.kind, "block");
  assert.equal(duplicate.reason, "duplicate-listener");
  assert.equal(duplicate.cloud.listener, "duplicate-blocked");
  assert.equal(duplicate.cloud.startAnotherListener, false, "no competing listener is started");
  assert.equal(duplicate.wechat, "none");

  const noListener = evaluateReconnect(cloud({ listener: { active: 0, unique: "unknown" } }));
  assert.equal(noListener.kind, "defer");
  assert.equal(noListener.reason, "listener-unverified");
  assert.equal(noListener.cloud.startAnotherListener, false);

  // One-way failures are recorded separately and never treated as healthy.
  assert.equal(wechatAvailability("failed", "healthy"), "unavailable");
  assert.equal(wechatAvailability("healthy", "failed"), "unavailable");
  assert.equal(wechatAvailability("unknown", "healthy"), "unknown");
  assert.equal(wechatAvailability("healthy", "healthy"), "available");
  const inboundOnly = evaluateReconnect(cloud({ inbound: "failed", outbound: "healthy", pet: "online" }));
  assert.equal(inboundOnly.kind, "main-only");
  assert.equal(inboundOnly.wechat, "deferred-no-backfill");
  assert.equal(inboundOnly.cloud.inbound, "failed");
  assert.equal(inboundOnly.cloud.outbound, "healthy");
  assert.equal(inboundOnly.probeSend, false);
  const outboundOnly = evaluateReconnect(cloud({ inbound: "healthy", outbound: "failed", pet: "offline" }));
  assert.equal(outboundOnly.kind, "defer");
  assert.equal(outboundOnly.cloud.outbound, "failed");

  const expiredLogin = evaluateReconnect(cloud({ login: "expired" }));
  assert.equal(expiredLogin.kind, "block");
  assert.equal(expiredLogin.reason, "login-expired-no-auto-switch");
  assert.equal(expiredLogin.wechat, "none");
  const unknownLogin = evaluateReconnect(cloud({ login: "unknown" }));
  assert.equal(unknownLogin.kind, "defer");
  assert.equal(unknownLogin.reason, "login-state-unknown");

  // Reconnect with a withdrawal backlog blocks stale content before re-eval;
  // after catch-up (all clear) the same policy can hand off new content.
  const withdrawn = evaluateReconnect(cloud({ backlog: { ...clearBacklog(), withdrawals: true } }));
  assert.equal(withdrawn.kind, "block");
  assert.equal(withdrawn.reason, "withdrawn");
  assert.equal(withdrawn.reminder, "independent");
  const caughtUp = evaluateReconnect(cloud({ backlog: clearBacklog() }));
  assert.equal(caughtUp.kind, "handoff");
  const pending = evaluateReconnect(cloud({ backlog: { ...clearBacklog(), pendingInput: true } }));
  assert.equal(pending.kind, "defer");
  assert.equal(pending.reason, "pending-input-unverified");
  assert.equal(evaluateReconnect(cloud({ backlog: "unknown" })).reason, "backlog-not-reconciled");

  // Already handed or unknown handoff is reconcile-only even while offline.
  for (const handoff of ["handed", "unknown"]) {
    const plan = evaluateReconnect(cloud({ handoff, inbound: "failed", outbound: "failed" }));
    assert.equal(plan.kind, "reconcile-only");
    assert.equal(plan.wechat, "reconcile-only");
    assert.equal(plan.probeSend, false);
  }
});
