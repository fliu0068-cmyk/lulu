// Fixed-host (locked OpenClaw 2026.12.23) observations for X11-X13/J3 with a
// real postSessionNotice, real persistent queue, synthetic channel and
// loopback transport only. Run:
//   node --test apps/lulu-openclaw/integration/wechat-d/host-fixed.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startFakeTransport } from "./fake-transport.mjs";
import { channelId, createHost, mainSession, waitUntil } from "./host.mjs";
import { evidenceFromHostReceipt } from "../../src/wechat/evidence.ts";
import { HandoffGuard } from "../../src/wechat/guard.ts";

const oldTarget = "owner-old@im.wechat";
const oldAccount = "fake-account";
const newTarget = "owner-new@im.wechat";
const newAccount = "fake-account-2";
const RECOVERY_BACKOFF_WAIT_MS = 6_500;

function queueRow(state, key) {
  return state.queue.find((row) => row.id === "plugin-notice:lulu:" + key);
}
const noticeKey = (name) => "lulu:" + name;

function makeAttempt(overrides = {}) {
  return {
    attemptId: "attempt-old",
    idempotencyKey: noticeKey("attempt-old"),
    contentEventId: "content-1",
    effectiveVersion: 3,
    scopeRef: "scope-main",
    bindingEpoch: 7,
    sessionId: "session-old",
    sessionEpoch: 2,
    routeRevision: 11,
    policyRevision: 4,
    authorizationRevision: 5,
    inputSeq: 9,
    dayId: "2026-12-31",
    binding: { accountId: oldAccount, senderId: oldTarget },
    route: { channel: channelId, to: oldTarget, accountId: oldAccount },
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

async function startWithSession() {
  const transport = await startFakeTransport();
  const host = await createHost({ transportUrl: transport.url });
  await host.start();
  await host.createSession();
  await host.stop();
  await host.patchDelivery({ to: oldTarget, accountId: oldAccount });
  await host.start();
  return { transport, host };
}

async function stopAndCleanup({ transport, host }) {
  try { await host.cleanup(); } finally { transport.close(); }
}

function preConnectFailure(transport) {
  transport.setHandler(async () => ({
    throwWith: { message: "connect refused", code: "ECONNREFUSED", syscall: "connect" },
  }));
}

test("X11 fixed host returns only status/delivered; suppression is delivered=true and host evidence never upgrades", { timeout: 180_000 }, async () => {
  const fixture = await startWithSession();
  const { transport, host } = fixture;
  try {
    assert.deepEqual(await host.notice({
      idempotencyKey: noticeKey("normal-1"), notice: { type: "lulu-opening", text: "normal notice" }, deliver: true,
    }), { status: "posted", delivered: true });
    let state = await host.readState();
    assert.equal(transport.calls.length, 1);
    assert.equal(transport.calls[0].to, oldTarget);
    assert.equal(transport.calls[0].text, "normal notice");
    assert.equal(transport.calls[0].deliveryQueueId, null, "host context carries no queue id value");
    assert.equal(transport.calls[0].deliveryPartIndex, 0);
    assert.equal(transport.calls[0].deliveryPartCount, 1);
    assert.equal(state.notices.length, 1);
    assert.equal(queueRow(state, noticeKey("normal-1")).status, "completed");

    // Same key is idempotent: no second channel call, no second transcript.
    assert.deepEqual(await host.notice({
      idempotencyKey: noticeKey("normal-1"), notice: { type: "lulu-opening", text: "normal notice" }, deliver: true,
    }), { status: "posted", delivered: true });
    state = await host.readState();
    assert.equal(transport.calls.length, 1);
    assert.equal(state.notices.length, 1);

    // Channel suppression (empty messageId) and a missing messageId both
    // produce posted delivered=true at the host boundary.
    transport.setHandler(async (_call, count) => count === 2
      ? { result: { channel: channelId, messageId: "" } }
      : { result: { channel: channelId } });
    for (const key of ["suppressed-1", "missing-id-1"]) {
      assert.deepEqual(await host.notice({
        idempotencyKey: noticeKey(key), notice: { type: "lulu-opening", text: "no accepted identity " + key }, deliver: true,
      }), { status: "posted", delivered: true });
    }
    state = await host.readState();
    assert.equal(transport.calls.length, 3);
    assert.equal(state.notices.length, 3, "host still appends transcript mirrors");
    for (const key of ["suppressed-1", "missing-id-1"]) {
      const row = queueRow(state, noticeKey(key));
      assert.equal(row.status, "pending");
      assert.equal(row.recovery_state, "unknown_after_send");
      assert.equal(row.last_error, "platform send returned no delivery identity");
    }

    // Host-only evidence stays unknown at the channel/phone/visibility layers.
    const request = {
      attemptId: "attempt-suppressed", deliverRequested: true, channel: channelId,
      to: oldTarget, accountId: oldAccount, idempotencyKey: noticeKey("suppressed-1"),
    };
    const hostOnly = evidenceFromHostReceipt(request, { status: "posted", delivered: true });
    assert.equal(hostOnly.host.delivered.value, true);
    assert.equal(hostOnly.host.transcript.value, "written");
    assert.equal(hostOnly.channel.called.value, null);
    assert.equal(hostOnly.channel.accepted.value, null);
    assert.equal(hostOnly.channel.serverMessageId.value, null);
    assert.equal(hostOnly.channel.segments.value, null);
    assert.equal(hostOnly.phone.value, null);
    assert.equal(hostOnly.visibility.value, null);
    assert.equal(hostOnly.unanswered.counted, false);

    // Even direct fake-transport observation with only a client id does not
    // become acceptance or a server receipt.
    const direct = evidenceFromHostReceipt(request, { status: "posted", delivered: true }, {
      attemptId: "attempt-suppressed", called: "yes",
      result: { channel: channelId, messageId: "client-2" },
      hostPart: { index: 0, count: 1 },
      upstreamDropped: { serverMessageId: true, platformParts: true },
    });
    assert.equal(direct.channel.called.value, "yes");
    assert.equal(direct.channel.accepted.value, null);
    assert.equal(direct.channel.accepted.reason, "client-id-is-not-server-receipt");
    assert.equal(direct.channel.clientId.value, "client-2");
    assert.equal(direct.channel.serverMessageId.value, null);
    assert.equal(direct.channel.segments.value, null);
    assert.equal(direct.channel.receipt.value, null);

    // After backoff, fixed-host recovery refuses blind replay of identity-less
    // sends and settles them as failed; the channel is not called again.
    transport.setHandler(null);
    await host.stop();
    await delay(RECOVERY_BACKOFF_WAIT_MS);
    await host.start();
    await delay(2_500);
    state = await host.readState();
    assert.equal(transport.calls.length, 3);
    for (const key of ["suppressed-1", "missing-id-1"]) {
      const row = queueRow(state, noticeKey(key));
      assert.equal(row.status, "failed");
      assert.equal(row.entry.recoveryState, "completed_bounded");
    }
    assert.match(state.log, /refusing blind replay without adapter reconciliation|platform send returned no delivery identity/u);
  } finally { await stopAndCleanup(fixture); }
});

test("X12 fixed host auto-recovers a queued notice to the stale route after rebind; Lulu guard does not re-invoke", { timeout: 180_000 }, async () => {
  const fixture = await startWithSession();
  const { transport, host } = fixture;
  try {
    await preConnectFailure(transport);
    const attempt = makeAttempt({ idempotencyKey: noticeKey("route-1") });
    const guard = new HandoffGuard({ loadLatest: async () => latestFor(attempt), now: () => 5_000 });
    guard.add(attempt);
    const handed = await guard.handoff(attempt.attemptId, (a) => host.notice({
      idempotencyKey: a.idempotencyKey, notice: { type: "lulu-opening", text: a.content }, deliver: true,
    }));
    assert.equal(handed.kind, "handed");
    assert.equal(handed.receipt.status, "failed");
    assert.equal(handed.receipt.stage, "delivery");
    assert.equal(transport.calls.length, 1);
    let state = await host.readState();
    let row = queueRow(state, noticeKey("route-1"));
    assert.equal(row.status, "pending");
    assert.equal(row.target, oldTarget);
    assert.equal(row.account_id, oldAccount);
    assert.equal(row.entry.onlyUnsentFailures, true);

    await host.stop();
    await host.patchDelivery({ to: newTarget, accountId: newAccount });
    transport.setHandler(null);
    await delay(RECOVERY_BACKOFF_WAIT_MS);
    await host.start();
    await waitUntil(() => transport.calls.length > 1, "stale-route startup recovery call", 25_000);
    await delay(1_500);
    state = await host.readState();
    assert.equal(transport.calls.length, 2);
    assert.equal(transport.calls[1].to, oldTarget, "fixed host recovery uses the queued old route");
    assert.equal(transport.calls[1].accountId, oldAccount);
    assert.equal(transport.calls[1].text, attempt.content);
    assert.equal(state.session.entry.delivery.context.to, newTarget);
    assert.equal(state.notices.length, 0, "recovery delivered without a transcript mirror");
    row = queueRow(state, noticeKey("route-1"));
    assert.equal(row.status, "completed");

    // Lulu guard had frozen the attempt at host handoff. Recovery only
    // reconciles and never invokes the host again, even after the rebind.
    const recovered = await guard.recover(attempt.attemptId);
    assert.equal(recovered.kind, "reconcile-only");
    assert.equal(guard.get(attempt.attemptId).handoff, "handed");
    assert.equal(transport.calls.length, 2);
    const claimedAgain = await guard.claim(attempt.attemptId);
    assert.equal(claimedAgain.kind, "reconcile-only");
    assert.equal(transport.calls.length, 2);
  } finally { await stopAndCleanup(fixture); }
});

test("X12 fixed host same-key retry reuses the old queued route; Lulu guard never reuses the key", { timeout: 180_000 }, async () => {
  const fixture = await startWithSession();
  const { transport, host } = fixture;
  try {
    await preConnectFailure(transport);
    const key = noticeKey("same-key-route");
    const first = await host.notice({
      idempotencyKey: key, notice: { type: "lulu-opening", text: "same-key stale route notice" }, deliver: true,
    });
    assert.equal(first.status, "failed");
    assert.equal(first.stage, "delivery");
    assert.equal(transport.calls.length, 1);

    // Keep the transport failing during startup so fixed-host recovery leaves
    // the pending item in place (still on the old queued route).
    await host.stop();
    await host.patchDelivery({ to: newTarget, accountId: newAccount });
    await delay(RECOVERY_BACKOFF_WAIT_MS);
    await host.start();
    await waitUntil(() => transport.calls.length >= 2, "recovery attempt with old route", 25_000);
    await delay(1_000);
    assert.equal(transport.calls[1].to, oldTarget);
    assert.equal(transport.calls[1].accountId, oldAccount);

    // A direct same-key retry (which Lulu's guard contract forbids for a handed
    // attempt) still sends the old queued content to the old route.
    transport.setHandler(null);
    const retried = await host.notice({
      idempotencyKey: key, notice: { type: "lulu-opening", text: "same-key stale route notice" }, deliver: true,
    });
    assert.deepEqual(retried, { status: "posted", delivered: true });
    await delay(1_000);
    const state = await host.readState();
    assert.equal(transport.calls.length, 3);
    assert.equal(transport.calls[2].to, oldTarget, "fixed host same-key retry kept the stale queued route");
    assert.equal(transport.calls[2].accountId, oldAccount);
    assert.equal(state.session.entry.delivery.context.to, newTarget);
    assert.equal(state.notices.length, 1);

    // Lulu-side recovery of the handed attempt creates no fresh attempt and
    // makes no further host call. It also refuses to redirect to the new route.
    const attempt = makeAttempt({ idempotencyKey: key });
    const guard = new HandoffGuard({ loadLatest: async () => latestFor(attempt), now: () => 5_000 });
    guard.add(attempt);
    let invoked = 0;
    const handed = await guard.handoff(attempt.attemptId, async () => {
      invoked += 1;
      return { status: "failed", stage: "delivery", error: "pre-connect failure" };
    });
    assert.equal(handed.kind, "handed");
    const recovered = await guard.recover(attempt.attemptId);
    assert.equal(recovered.kind, "reconcile-only");
    assert.equal(invoked, 1);
    const changedLatest = latestFor(attempt, {
      binding: { accountId: newAccount, senderId: newTarget, epoch: 8 },
      route: { channel: channelId, to: newTarget, accountId: newAccount, revision: 12 },
    });
    const guardChanged = new HandoffGuard({ loadLatest: async () => changedLatest, now: () => 5_000 });
    guardChanged.add(makeAttempt({ attemptId: "attempt-unhanded", idempotencyKey: noticeKey("unhanded") }));
    const blocked = await guardChanged.recover("attempt-unhanded");
    assert.equal(blocked.kind, "block");
    assert.ok(blocked.reasons.includes("route-changed"));
    assert.ok(blocked.reasons.includes("binding-changed"));
    assert.equal(guardChanged.store.list().length, 1, "old content is never redirected to a new account");
  } finally { await stopAndCleanup(fixture); }
});

test("X11 transcript-stage failure after acceptance: Lulu reconcile does not re-call the notice to backfill a transcript", { timeout: 120_000 }, async () => {
  const fixture = await startWithSession();
  const { transport, host } = fixture;
  try {
    let first = true;
    transport.setHandler(async (_call, count) => {
      if (first) {
        first = false;
        const reset = await host.rpc("sessions.reset", { key: mainSession, reason: "new" });
        assert.equal(reset.ok, true);
      }
      return { result: { channel: channelId, messageId: "client-" + count } };
    });
    const attempt = makeAttempt({ idempotencyKey: noticeKey("transcript-1") });
    const guard = new HandoffGuard({ loadLatest: async () => latestFor(attempt), now: () => 5_000 });
    guard.add(attempt);
    let invokes = 0;
    const handed = await guard.handoff(attempt.attemptId, async (a) => {
      invokes += 1;
      return host.notice({
        idempotencyKey: a.idempotencyKey, notice: { type: "lulu-opening", text: a.content }, deliver: true,
      });
    });
    assert.equal(handed.kind, "handed");
    assert.equal(handed.receipt.status, "failed");
    assert.equal(handed.receipt.stage, "transcript");
    assert.match(handed.receipt.error, /session rebound/u);
    let state = await host.readState();
    assert.equal(transport.calls.length, 1, "channel acceptance happened before transcript failure");
    assert.equal(state.notices.length, 0, "old generation transcript was not appended");
    assert.equal(queueRow(state, noticeKey("transcript-1")).status, "completed");
    assert.equal(handed.evidence.host.transcript.value, "failed");
    assert.equal(handed.evidence.channel.accepted.value, null, "host receipt does not expose channel acceptance");

    // Lulu recovery only reconciles; no second postSessionNotice call is made
    // to backfill the transcript. The old attempt stays frozen.
    const recovered = await guard.recover(attempt.attemptId);
    assert.equal(recovered.kind, "reconcile-only");
    assert.equal(invokes, 1);
    assert.equal(transport.calls.length, 1);
    state = await host.readState();
    assert.equal(state.notices.length, 0);

    // For the record, the fixed host's own same-key idempotent retry would
    // append the transcript without calling the channel again. Lulu must not
    // trigger this as a recovery/backfill action; the guard above does not.
    assert.deepEqual(await host.notice({
      idempotencyKey: noticeKey("transcript-1"), notice: { type: "lulu-opening", text: attempt.content }, deliver: true,
    }), { status: "posted", delivered: true });
    state = await host.readState();
    assert.equal(transport.calls.length, 1);
    assert.equal(state.notices.length, 1);
    assert.equal(guard.get(attempt.attemptId).handoff, "handed");
  } finally { await stopAndCleanup(fixture); }
});

test("X12 fixed host does not replay an ambiguous ECONNRESET; Lulu guard reconcile-only", { timeout: 150_000 }, async () => {
  const fixture = await startWithSession();
  const { transport, host } = fixture;
  try {
    transport.setHandler(async () => ({
      throwWith: { message: "socket reset after send", code: "ECONNRESET" },
    }));
    const attempt = makeAttempt({ idempotencyKey: noticeKey("ambiguous-1") });
    const guard = new HandoffGuard({ loadLatest: async () => latestFor(attempt), now: () => 5_000 });
    guard.add(attempt);
    const handed = await guard.handoff(attempt.attemptId, (a) => host.notice({
      idempotencyKey: a.idempotencyKey, notice: { type: "lulu-opening", text: a.content }, deliver: true,
    }));
    assert.equal(handed.kind, "handed");
    assert.equal(handed.receipt.status, "failed");
    assert.equal(handed.receipt.stage, "delivery");
    let state = await host.readState();
    let row = queueRow(state, noticeKey("ambiguous-1"));
    assert.equal(transport.calls.length, 1);
    assert.equal(row.status, "pending");
    assert.equal(row.recovery_state, "send_attempt_started");

    transport.setHandler(null);
    await host.stop();
    await delay(RECOVERY_BACKOFF_WAIT_MS);
    await host.start();
    await delay(2_500);
    state = await host.readState();
    assert.equal(transport.calls.length, 1, "ambiguous channel outcome must not be resent");
    row = queueRow(state, noticeKey("ambiguous-1"));
    assert.equal(row.status, "failed");
    assert.match(state.log, /refusing blind replay without adapter reconciliation/u);
    const recovered = await guard.recover(attempt.attemptId);
    assert.equal(recovered.kind, "reconcile-only");
    assert.equal(transport.calls.length, 1);
    assert.equal(guard.get(attempt.attemptId).handoff, "handed");
  } finally { await stopAndCleanup(fixture); }
});

test("X12 valid unhanded attempt has a provable normal path: fresh key, one channel call, transcript mirror", { timeout: 120_000 }, async () => {
  const fixture = await startWithSession();
  const { transport, host } = fixture;
  try {
    const attempt = makeAttempt({ attemptId: "attempt-unhanded", idempotencyKey: noticeKey("attempt-unhanded") });
    const guard = new HandoffGuard({ loadLatest: async () => latestFor(attempt), now: () => 5_000 });
    guard.add(attempt);
    const recovered = await guard.recover(attempt.attemptId);
    assert.equal(recovered.kind, "fresh-attempt");
    assert.notEqual(recovered.attempt.idempotencyKey, attempt.idempotencyKey);
    assert.match(recovered.attempt.idempotencyKey, /^lulu:/u);
    assert.equal(recovered.attempt.content, attempt.content);
    assert.equal(guard.get(attempt.attemptId).state, "superseded");

    // Fresh attempt text is posted with its new host idempotency key.
    const handed = await guard.handoff(recovered.attempt.attemptId, (a) => host.notice({
      idempotencyKey: a.idempotencyKey,
      notice: { type: "lulu-opening", text: "fresh synthetic opening", data: { id: a.attemptId } },
      deliver: true,
    }));
    assert.equal(handed.kind, "handed");
    assert.equal(handed.receipt.status, "posted");
    const calls = transport.calls;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].to, oldTarget);
    assert.equal(calls[0].text, "fresh synthetic opening");
    const state = await host.readState();
    assert.equal(state.notices.length, 1);
    assert.equal(state.notices[0].idempotencyKey, recovered.attempt.idempotencyKey);
    assert.equal(state.notices[0].text, "fresh synthetic opening");
    assert.equal(queueRow(state, recovered.attempt.idempotencyKey).status, "completed");
    assert.equal(queueRow(state, attempt.idempotencyKey), undefined, "old key was never enqueued");
    // The old attempt can never be claimed afterwards.
    const oldClaim = await guard.claim(attempt.attemptId);
    assert.equal(oldClaim.kind, "block");
    assert.ok(oldClaim.reasons.includes("attempt-superseded"));
    assert.equal(transport.calls.length, 1);
  } finally { await stopAndCleanup(fixture); }
});

test("X13/J3 two identical openings with different keys are two queue items and two channel calls; host returns no ids", { timeout: 120_000 }, async () => {
  const fixture = await startWithSession();
  const { transport, host } = fixture;
  try {
    const serverIds = [];
    transport.setHandler(async (_call, count) => {
      const serverId = "server-same-text-" + count;
      serverIds.push(serverId);
      return { result: {
        channel: channelId, messageId: "client-same-text-" + count, serverMessageId: serverId,
        receipt: { primaryPlatformMessageId: serverId, platformMessageIds: [serverId],
          parts: [{ index: 0, platformMessageId: serverId, kind: "text" }] },
      } };
    });
    const first = await host.notice({
      idempotencyKey: noticeKey("same-text-1"), notice: { type: "lulu-opening", text: "identical opening" }, deliver: true,
    });
    const second = await host.notice({
      idempotencyKey: noticeKey("same-text-2"), notice: { type: "lulu-opening", text: "identical opening" }, deliver: true,
    });
    assert.deepEqual(first, { status: "posted", delivered: true },
      "postSessionNotice does not return queue/client/server ids or receipt parts");
    assert.deepEqual(second, { status: "posted", delivered: true });
    assert.equal(transport.calls.length, 2, "same text under another key is not deduplicated by the host");
    assert.equal(transport.calls[0].text, "identical opening");
    assert.equal(transport.calls[1].text, "identical opening");
    assert.equal(transport.calls[0].deliveryQueueId, null);
    assert.equal(transport.calls[1].deliveryQueueId, null);
    assert.equal(JSON.stringify(first).includes("server-same-text-"), false);
    assert.equal(JSON.stringify(second).includes("server-same-text-"), false);
    const state = await host.readState();
    assert.equal(state.notices.length, 2);
    assert.equal(queueRow(state, noticeKey("same-text-1")).status, "completed");
    assert.equal(queueRow(state, noticeKey("same-text-2")).status, "completed");
    assert.notEqual(queueRow(state, noticeKey("same-text-1")).id, queueRow(state, noticeKey("same-text-2")).id);
    assert.equal(serverIds.length, 2);
  } finally { await stopAndCleanup(fixture); }
});
