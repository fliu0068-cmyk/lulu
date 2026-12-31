// Lulu-side guard, evidence and reference rules for X11-X13/J3 (synthetic only).
// Run: node --test apps/lulu-openclaw/integration/wechat-d/guard.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import {
  attributeReference, countUnanswered, evidenceFromHostReceipt,
} from "../../src/wechat/evidence.ts";
import { evaluateLatest, HandoffGuard, MemoryAttemptStore } from "../../src/wechat/guard.ts";

function makeAttempt(overrides = {}) {
  return {
    attemptId: "attempt-1",
    idempotencyKey: "lulu:attempt-1",
    contentEventId: "content-1",
    effectiveVersion: 3,
    scopeRef: "scope-main",
    bindingEpoch: 7,
    sessionId: "session-A",
    sessionEpoch: 2,
    routeRevision: 11,
    policyRevision: 4,
    authorizationRevision: 5,
    inputSeq: 9,
    dayId: "2026-12-31",
    binding: { accountId: "fake-account", senderId: "owner-a@im.wechat" },
    route: { channel: "wechat-d-fake", to: "owner-a@im.wechat", accountId: "fake-account" },
    content: "synthetic opening text",
    deliverRequested: true,
    ...overrides,
  };
}

function latestFor(attempt, overrides = {}) {
  return {
    authorization: { permitted: true, revision: attempt.authorizationRevision },
    binding: { ...attempt.binding, epoch: attempt.bindingEpoch },
    route: { ...attempt.route, revision: attempt.routeRevision },
    session: { sessionId: attempt.sessionId, epoch: attempt.sessionEpoch },
    pendingInput: { unverified: false, inputSeq: attempt.inputSeq },
    content: { eventId: attempt.contentEventId, version: attempt.effectiveVersion, withdrawn: false },
    policy: { revision: attempt.policyRevision, muted: false, expiresAt: 1_000_000 },
    now: 5_000,
    ...overrides,
  };
}

function setup(attempt = makeAttempt(), latest = latestFor(attempt)) {
  const state = { latest };
  const calls = [];
  const receipts = [];
  const guard = new HandoffGuard({
    loadLatest: async () => state.latest,
    now: () => state.latest.now,
  });
  guard.add(attempt);
  async function invoke(a) {
    calls.push({ attemptId: a.attemptId, idempotencyKey: a.idempotencyKey, content: a.content });
    const next = receipts.shift() ?? { status: "posted", delivered: true };
    return next;
  }
  return { guard, state, calls, receipts, invoke, attempt };
}

const HOST_POSTED = { status: "posted", delivered: true };

test("X11 evidence never upgrades host delivered/client id into acceptance, receipt, phone or visibility", () => {
  const attempt = makeAttempt();
  const facts = {
    attemptId: attempt.attemptId, deliverRequested: true, channel: attempt.route.channel,
    to: attempt.route.to, accountId: attempt.route.accountId, idempotencyKey: attempt.idempotencyKey,
  };

  const hostOnly = evidenceFromHostReceipt(facts, HOST_POSTED);
  assert.equal(hostOnly.host.status, "posted");
  assert.equal(hostOnly.host.delivered.value, true);
  assert.equal(hostOnly.host.delivered.basis, "host");
  assert.equal(hostOnly.host.transcript.value, "written");
  assert.equal(hostOnly.channel.called.value, null);
  assert.equal(hostOnly.channel.called.basis, "unknown");
  assert.equal(hostOnly.channel.accepted.value, null);
  assert.equal(hostOnly.channel.serverMessageId.value, null);
  assert.equal(hostOnly.channel.clientId.value, null);
  assert.equal(hostOnly.phone.value, null);
  assert.equal(hostOnly.visibility.value, null);
  assert.equal(hostOnly.attribution.value, null);
  assert.equal(hostOnly.route.deliveryQueueId.value, null);
  assert.equal(hostOnly.unanswered.counted, false);

  const noDeliver = evidenceFromHostReceipt({ ...facts, deliverRequested: false }, { status: "posted", delivered: false });
  assert.equal(noDeliver.channel.called.value, "no");
  assert.equal(noDeliver.channel.called.reason, "deliver-not-requested");
  assert.equal(noDeliver.channel.accepted.value, null);

  // delivered=false is a host signal, not proof that no channel call happened.
  const falseDelivered = evidenceFromHostReceipt(facts, { status: "posted", delivered: false });
  assert.equal(falseDelivered.channel.called.value, null);
  assert.equal(falseDelivered.channel.accepted.value, null);

  // Tencent 2.4.10 outer result: client id only, server id dropped upstream.
  const clientOnly = evidenceFromHostReceipt(facts, HOST_POSTED, {
    attemptId: attempt.attemptId, called: "yes",
    result: { channel: "openclaw-weixin", messageId: "client-1" },
    hostPart: { index: 0, count: 1 },
    upstreamDropped: { serverMessageId: true, platformParts: true },
  });
  assert.equal(clientOnly.channel.called.value, "yes");
  assert.equal(clientOnly.channel.accepted.value, null);
  assert.equal(clientOnly.channel.accepted.reason, "client-id-is-not-server-receipt");
  assert.equal(clientOnly.channel.clientId.value, "client-1");
  assert.equal(clientOnly.channel.serverMessageId.value, null);
  assert.equal(clientOnly.channel.serverMessageId.reason, "upstream-dropped-server-message-id");
  assert.equal(clientOnly.channel.segments.value, null);
  assert.equal(clientOnly.channel.segments.reason, "upstream-dropped-platform-parts");
  assert.equal(clientOnly.channel.receipt.value, null);
  assert.equal(clientOnly.channel.hostSegment.value.index, 0);
  assert.equal(clientOnly.channel.hostSegment.value.count, 1);
  assert.equal(clientOnly.phone.value, null);

  // Direct server id is acceptance evidence only for the returned id.
  const accepted = evidenceFromHostReceipt(facts, HOST_POSTED, {
    attemptId: attempt.attemptId, called: "yes",
    result: { channel: "openclaw-weixin", messageId: "client-2", serverMessageId: "7321215900123456789012345" },
  });
  assert.equal(accepted.channel.accepted.value, "yes");
  assert.equal(accepted.channel.serverMessageId.value, "7321215900123456789012345");
  assert.equal(typeof accepted.channel.serverMessageId.value, "string");

  // Partial segmented receipt keeps the missing segment id unknown.
  const partial = evidenceFromHostReceipt(facts, HOST_POSTED, {
    attemptId: attempt.attemptId, called: "yes",
    result: { channel: "openclaw-weixin", messageId: "", receipt: {
      primaryPlatformMessageId: "server-part-0", platformMessageIds: ["server-part-0"],
      parts: [
        { index: 0, platformMessageId: "server-part-0", kind: "text" },
        { index: 1, platformMessageId: "", kind: "text" },
      ],
    } },
  });
  assert.equal(partial.channel.accepted.value, "partial");
  assert.equal(partial.channel.receipt.value, "partial");
  assert.deepEqual(partial.channel.segments.value, [
    { index: 0, platformMessageId: "server-part-0" },
    { index: 1, platformMessageId: null },
  ]);

  // Suppressed channel result still has host delivered=true; acceptance is no.
  const suppressed = evidenceFromHostReceipt(facts, HOST_POSTED, {
    attemptId: attempt.attemptId, called: "yes",
    result: { channel: "openclaw-weixin", messageId: "", suppressed: true },
  });
  assert.equal(suppressed.host.delivered.value, true);
  assert.equal(suppressed.channel.accepted.value, "no");
  assert.equal(suppressed.channel.suppressed.value, true);
  assert.equal(suppressed.phone.value, null);

  // A channel adapter that was provably never called gives a direct "no".
  const preConnect = evidenceFromHostReceipt(facts, { status: "failed", stage: "delivery" },
    { attemptId: attempt.attemptId, called: "no", error: { code: "ECONNREFUSED", beforeTransport: true } });
  assert.equal(preConnect.channel.called.value, "no");
  assert.equal(preConnect.channel.accepted.value, "no");
  assert.equal(preConnect.host.transcript.value, null);

  // Evidence from another attempt is rejected, never mixed in.
  const otherAttempt = evidenceFromHostReceipt(facts, HOST_POSTED, {
    attemptId: "attempt-other", called: "yes",
    result: { channel: "openclaw-weixin", serverMessageId: "server-other" },
  });
  assert.equal(otherAttempt.channel.called.value, null);
  assert.equal(otherAttempt.channel.serverMessageId.value, null);
});

test("X13 no display, open window, busy or valid reply never counts unanswered", () => {
  const shown = { value: "shown", basis: "direct" };
  const unknown = { value: null, basis: "unknown", reason: "no-display-evidence" };
  assert.equal(countUnanswered({ visibility: unknown, windowClosed: true, ownerBusy: false, validReply: false }).counted, false);
  assert.equal(countUnanswered({ visibility: shown, windowClosed: false, ownerBusy: false, validReply: false }).counted, false);
  assert.equal(countUnanswered({ visibility: shown, windowClosed: true, ownerBusy: true, validReply: false }).counted, false);
  assert.equal(countUnanswered({ visibility: shown, windowClosed: true, ownerBusy: false, validReply: true }).counted, false);
  assert.equal(countUnanswered({ visibility: shown, windowClosed: true, ownerBusy: false, validReply: false }).counted, true);
  // A visibility value that is not direct evidence cannot count.
  const nonDirect = { value: "shown", basis: "derived" };
  assert.equal(countUnanswered({ visibility: nonDirect, windowClosed: true, ownerBusy: false, validReply: false }).counted, false);
});

test("X13/J3 exact reference attribution uses only trusted ids; duplicate text and ids conflict", () => {
  const outbounds = [
    { attemptId: "attempt-1", serverMessageIds: ["srv-1"], clientMessageIds: ["client-1"] },
    { attemptId: "attempt-2", serverMessageIds: ["srv-2"], clientMessageIds: ["client-2"] },
  ];
  // Same text is not even an input; an exact server id picks only attempt 2.
  assert.deepEqual(attributeReference(outbounds, { replyToId: "srv-2" }),
    { kind: "matched", attemptId: "attempt-2", candidate: "server", basis: "exact-id" });
  assert.deepEqual(attributeReference(outbounds, { replyToId: "client-1" }),
    { kind: "matched", attemptId: "attempt-1", candidate: "client", basis: "exact-id" });
  // Short sentence or a quote body without an id stays unmatched.
  assert.deepEqual(attributeReference(outbounds, {}), { kind: "unmatched", reason: "no-quote-id" });
  assert.deepEqual(attributeReference(outbounds, { replyToIsQuote: true }),
    { kind: "unmatched", reason: "quote-without-trusted-id" });
  assert.deepEqual(attributeReference(outbounds, { replyToId: "unknown-id" }),
    { kind: "unmatched", reason: "id-not-known-for-any-attempt" });
  // Upstream candidates that disagree must not be guessed.
  assert.deepEqual(attributeReference(outbounds, { replyToId: "srv-1", svrId: "srv-1", itemMsgId: "client-2" }),
    { kind: "conflict", candidates: ["srv-1", "client-2"], reason: "svr-id-and-item-msg-id-disagree" });
  assert.deepEqual(attributeReference(outbounds, { replyToId: "srv-2", svrId: "srv-1" }),
    { kind: "conflict", candidates: ["srv-2", "srv-1"], reason: "forwarded-and-upstream-ids-disagree" });
  // Two attempts with the same server id are one-id-multi-meaning.
  const duplicate = [{ ...outbounds[0] }, { attemptId: "attempt-3", serverMessageIds: ["srv-1"], clientMessageIds: [] }];
  assert.deepEqual(attributeReference(duplicate, { replyToId: "srv-1" }),
    { kind: "conflict", candidates: ["attempt-1", "attempt-3"], reason: "one-id-maps-to-multiple-attempts" });
});

test("X12 first handoff revalidates and claims before invoking the host exactly once", async () => {
  const { guard, calls, invoke, attempt } = setup();
  const decision = await guard.handoff(attempt.attemptId, invoke);
  assert.equal(decision.kind, "handed");
  assert.equal(decision.receipt.status, "posted");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].idempotencyKey, attempt.idempotencyKey);
  const stored = guard.get(attempt.attemptId);
  assert.equal(stored.handoff, "handed");
  assert.equal(stored.state, "handed");
  assert.equal(stored.evidence.host.delivered.value, true);
  assert.equal(stored.evidence.channel.called.value, null);
  assert.equal(stored.evidence.channel.accepted.value, null);
  // A later recovery of the handed attempt only reconciles.
  const recovered = await guard.recover(attempt.attemptId);
  assert.equal(recovered.kind, "reconcile-only");
  assert.equal(calls.length, 1);
});

test("X12 stale authorization, binding, route, session, pending input, withdrawal, expiry, mute and content block without calling the host", async (t) => {
  const cases = [
    ["stale authorization", { authorization: { permitted: true, revision: 99 } }, "authorization-stale-revision"],
    ["revoked authorization", { authorization: { permitted: false, revision: 5 } }, "authorization-not-permitted"],
    ["unknown authorization", { authorization: "unknown" }, "authorization-unknown"],
    ["rebound account", { binding: { accountId: "fake-account-2", senderId: "owner-new@im.wechat", epoch: 8 } }, "binding-changed"],
    ["changed route target", { route: { channel: "wechat-d-fake", to: "owner-new@im.wechat", accountId: "fake-account-2", revision: 12 } }, "route-changed"],
    ["changed route revision", { route: { channel: "wechat-d-fake", to: "owner-a@im.wechat", accountId: "fake-account", revision: 12 } }, "route-changed"],
    ["changed session", { session: { sessionId: "session-B", epoch: 2 } }, "session-changed"],
    ["unverified pending input", { pendingInput: { unverified: true, inputSeq: 10 } }, "pending-unverified-input"],
    ["newer verified input", { pendingInput: { unverified: false, inputSeq: 10 } }, "pending-unverified-input"],
    ["withdrawn content", { content: { eventId: "content-1", version: 3, withdrawn: true } }, "content-withdrawn"],
    ["edited content version", { content: { eventId: "content-1", version: 4, withdrawn: false } }, "content-version-changed"],
    ["expired", { policy: { revision: 4, muted: false, expiresAt: 5_000 } }, "expired"],
    ["muted", { policy: { revision: 4, muted: true, expiresAt: 1_000_000 } }, "muted"],
    ["changed policy revision", { policy: { revision: 5, muted: false, expiresAt: 1_000_000 } }, "policy-revision-changed"],
    ["unknown route", { route: "unknown" }, "route-unknown"],
    ["unknown content", { content: "unknown" }, "content-unknown"],
  ];
  for (const [name, overrides, expected] of cases) {
    await t.test(name, async () => {
      const attempt = makeAttempt();
      const { guard, calls, invoke } = setup(attempt, latestFor(attempt, overrides));
      const decision = await guard.handoff(attempt.attemptId, invoke);
      assert.equal(decision.kind, "block", JSON.stringify(decision));
      assert.ok(decision.reasons.includes(expected), name + ": " + decision.reasons);
      assert.equal(calls.length, 0);
      assert.equal(guard.get(attempt.attemptId).handoff, "not_handed");
      // Recovery is also blocked; it must not turn stale content into a fresh
      // attempt or redirect it to the new account.
      const recovered = await guard.recover(attempt.attemptId);
      assert.equal(recovered.kind, "block");
      assert.equal(calls.length, 0);
      assert.equal(guard.store.list().filter((r) => r.attempt.attemptId !== attempt.attemptId).length, 0);
    });
  }
});

test("X12 last-moment change between claim and confirm blocks before the host call", async () => {
  const attempt = makeAttempt();
  let loads = 0;
  const state = { latest: latestFor(attempt) };
  const calls = [];
  const guard = new HandoffGuard({
    loadLatest: async () => {
      loads += 1;
      // Claim check is valid; the confirm check sees a withdrawal.
      return loads === 1 ? state.latest : latestFor(attempt, {
        content: { eventId: "content-1", version: 3, withdrawn: true },
      });
    },
    now: () => 5_000,
  });
  guard.add(attempt);
  const decision = await guard.handoff(attempt.attemptId, async () => {
    calls.push("invoked");
    return HOST_POSTED;
  });
  assert.equal(decision.kind, "block");
  assert.ok(decision.reasons.includes("content-withdrawn"));
  assert.equal(calls.length, 0);
  assert.equal(guard.get(attempt.attemptId).handoff, "not_handed");
  assert.equal(guard.get(attempt.attemptId).state, "blocked");
});

test("X12 state change after a reserved claim blocks the old claim too", async () => {
  const attempt = makeAttempt();
  const { guard, state, calls, invoke } = setup(attempt);
  const claimed = await guard.claim(attempt.attemptId);
  assert.equal(claimed.kind, "deliver");
  state.latest = latestFor(attempt, { route: { channel: "wechat-d-fake", to: "owner-new@im.wechat", accountId: "fake-account-2", revision: 12 } });
  const decision = await guard.handoff(attempt.attemptId, invoke);
  assert.equal(decision.kind, "block");
  assert.ok(decision.reasons.includes("route-changed"));
  assert.equal(calls.length, 0);
});

test("X12 handed-off, unknown and ambiguous attempts reconcile only; no resend and no transcript backfill", async () => {
  for (const handoff of ["handed", "unknown"]) {
    const attempt = makeAttempt();
    const { guard, calls, invoke, receipts } = setup(attempt);
    if (handoff === "handed") {
      receipts.push({ status: "failed", stage: "delivery", error: "pre-connect failure" });
      const first = await guard.handoff(attempt.attemptId, invoke);
      assert.equal(first.kind, "handed");
      assert.equal(first.receipt.status, "failed");
      assert.equal(calls.length, 1);
    } else {
      const record = guard.get(attempt.attemptId);
      record.handoff = "unknown";
      guard.store.put(record);
    }
    const recovered = await guard.recover(attempt.attemptId);
    assert.equal(recovered.kind, "reconcile-only");
    assert.equal(calls.length, handoff === "handed" ? 1 : 0);
    assert.equal(guard.get(attempt.attemptId).handoff, handoff);
    assert.equal(guard.store.list().length, 1, "no fresh attempt for an already handed/unknown record");
    const again = await guard.handoff(attempt.attemptId, invoke);
    assert.equal(again.kind, "reconcile-only");
    assert.equal(calls.length, handoff === "handed" ? 1 : 0);
  }
});

test("X12 valid unhanded attempt has a provable normal path through a fresh attempt and key", async () => {
  const attempt = makeAttempt();
  const { guard, calls, invoke } = setup(attempt);
  const recovered = await guard.recover(attempt.attemptId);
  assert.equal(recovered.kind, "fresh-attempt");
  assert.notEqual(recovered.attempt.attemptId, attempt.attemptId);
  assert.notEqual(recovered.attempt.idempotencyKey, attempt.idempotencyKey);
  assert.match(recovered.attempt.idempotencyKey, /^lulu:/u);
  assert.equal(recovered.attempt.content, attempt.content);
  assert.deepEqual(recovered.attempt.binding, attempt.binding);
  assert.deepEqual(recovered.attempt.route, attempt.route);
  assert.equal(guard.get(attempt.attemptId).state, "superseded");
  // The old record cannot be claimed or recovered again.
  const oldClaim = await guard.claim(attempt.attemptId);
  assert.equal(oldClaim.kind, "block");
  assert.ok(oldClaim.reasons.includes("attempt-superseded"));
  const oldAgain = await guard.recover(attempt.attemptId);
  assert.equal(oldAgain.kind, "reconcile-only");
  // The fresh attempt uses the normal handoff path exactly once.
  const handed = await guard.handoff(recovered.attempt.attemptId, invoke);
  assert.equal(handed.kind, "handed");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].attemptId, recovered.attempt.attemptId);
  assert.equal(calls[0].idempotencyKey, recovered.attempt.idempotencyKey);
  assert.equal(calls[0].idempotencyKey !== attempt.idempotencyKey, true);
});

test("X12 guard state survives snapshot/restore: frozen handed attempt stays reconcile-only", async () => {
  const attempt = makeAttempt();
  let calls = 0;
  const guard = new HandoffGuard({ loadLatest: async () => latestFor(attempt), now: () => 5_000 });
  guard.add(attempt);
  const decision = await guard.handoff(attempt.attemptId, async () => {
    calls += 1;
    return HOST_POSTED;
  });
  assert.equal(decision.kind, "handed");
  const restored = new HandoffGuard({
    store: new MemoryAttemptStore(guard.store.snapshot()),
    loadLatest: async () => latestFor(attempt),
    now: () => 5_000,
  });
  assert.equal(restored.get(attempt.attemptId).handoff, "handed");
  const recovered = await restored.recover(attempt.attemptId);
  assert.equal(recovered.kind, "reconcile-only");
  assert.equal(calls, 1);

  // A restored not-handed valid record still has a normal fresh-attempt path.
  const attempt2 = makeAttempt({ attemptId: "attempt-2", idempotencyKey: "lulu:attempt-2" });
  const guard2 = new HandoffGuard({ loadLatest: async () => latestFor(attempt2), now: () => 5_000 });
  guard2.add(attempt2);
  const restored2 = new HandoffGuard({
    store: new MemoryAttemptStore(guard2.store.snapshot()),
    loadLatest: async () => latestFor(attempt2),
    now: () => 5_000,
  });
  const fresh = await restored2.recover(attempt2.attemptId);
  assert.equal(fresh.kind, "fresh-attempt");
  assert.notEqual(fresh.attempt.idempotencyKey, attempt2.idempotencyKey);
});

test("evaluateLatest is the single decision point and reports all blocking reasons", () => {
  const attempt = makeAttempt();
  const valid = evaluateLatest(attempt, latestFor(attempt));
  assert.deepEqual(valid, { decision: "deliver", reasons: [] });
  const invalid = evaluateLatest(attempt, {
    authorization: "unknown", binding: "unknown", route: "unknown", session: "unknown",
    pendingInput: "unknown", content: "unknown", policy: "unknown", now: 5_000,
  });
  assert.equal(invalid.decision, "block");
  assert.deepEqual(new Set(invalid.reasons), new Set([
    "authorization-unknown", "binding-unknown", "route-unknown", "session-unknown",
    "pending-input-unknown", "content-unknown", "policy-unknown",
  ]));
});
