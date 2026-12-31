// Isolated patched OpenClaw 2026.12.23 (Lulu-only gate) E2 tests with the real
// postSessionNotice, real persistent queue, synthetic channel and loopback
// transport only. The patched copy lives outside the repository; point
// LULU_D_PATCHED_CLI at its openclaw/openclaw.mjs in an isolated experiment.
// Run:
//   LULU_D_PATCHED_CLI=<isolated>/openclaw/openclaw.mjs \
//     node --test apps/lulu-openclaw/integration/wechat-d/host-patched.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startFakeTransport } from "./fake-transport.mjs";
import { channelId, createHost, mainSession, waitUntil } from "./host.mjs";
import { startModel } from "../fixture.mjs";
import { HandoffGuard } from "../../src/wechat/guard.ts";

const patchedCli = process.env.LULU_D_PATCHED_CLI;
const skip = patchedCli ? false : "set LULU_D_PATCHED_CLI to the isolated patched openclaw.mjs";
const oldTarget = "owner-old@im.wechat";
const oldAccount = "fake-account";
const newTarget = "owner-new@im.wechat";
const newAccount = "fake-account-2";
const RECOVERY_BACKOFF_WAIT_MS = 6_500;
const noticeKey = (name) => "lulu:" + name;

function queueRow(state, id) {
  return state.queue.find((row) => row.id === id);
}
const luluQueueId = (key) => "plugin-notice:lulu:" + key;
const otherQueueId = (key) => "plugin-notice:wechat-d-other:" + key;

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

function preConnectFailure(transport) {
  transport.setHandler(async () => ({
    throwWith: { message: "connect refused", code: "ECONNREFUSED", syscall: "connect" },
  }));
}

async function startWithSession(options = {}) {
  const transport = options.transport ?? await startFakeTransport();
  const host = await createHost({ transportUrl: transport.url, ...options });
  await host.start();
  await host.createSession();
  await host.stop();
  await host.patchDelivery({ to: oldTarget, accountId: oldAccount });
  await host.start();
  return { transport, host };
}

async function stopAndCleanup({ transport, host, model }) {
  try { await host.cleanup(); } finally { transport.close(); model?.close(); }
}

test("patched copy with the gate unset behaves like the locked host (default OFF, old-route automatic recovery)", { skip, timeout: 150_000 }, async () => {
  const transport = await startFakeTransport();
  const host = await createHost({ cli: patchedCli, transportUrl: transport.url });
  try {
    await host.start();
    await host.createSession();
    await host.stop();
    await host.patchDelivery({ to: oldTarget, accountId: oldAccount });
    await host.start();
    preConnectFailure(transport);
    const key = noticeKey("gate-off-1");
    const first = await host.notice({
      idempotencyKey: key, notice: { type: "lulu-opening", text: "gate off queued notice" }, deliver: true,
    });
    assert.equal(first.status, "failed");
    assert.equal(transport.calls.length, 1);
    assert.equal(queueRow(await host.readState(), luluQueueId(key)).status, "pending");

    await host.stop();
    await host.patchDelivery({ to: newTarget, accountId: newAccount });
    transport.setHandler(null);
    await delay(RECOVERY_BACKOFF_WAIT_MS);
    await host.start();
    await waitUntil(() => transport.calls.length > 1, "gate-off automatic recovery", 25_000);
    await delay(1_500);
    const state = await host.readState();
    assert.equal(transport.calls.length, 2);
    assert.equal(transport.calls[1].to, oldTarget, "gate-off keeps the locked host queued-route behavior");
    assert.equal(transport.calls[1].text, "gate off queued notice");
    assert.equal(queueRow(state, luluQueueId(key)).status, "completed");
    assert.doesNotMatch(state.log, /Recovery skipped for Lulu notice/u);
  } finally {
    try { await host.cleanup(); } finally { transport.close(); }
  }
});

test("gate ON freezes pending Lulu notices, leaves non-Lulu notices and fresh Lulu attempts working", { skip, timeout: 240_000 }, async () => {
  const transport = await startFakeTransport();
  const host = await createHost({
    cli: patchedCli, transportUrl: transport.url,
    extraEnv: { OPENCLAW_LULU_NOTICE_SAFE_RECOVERY: "enabled" },
  });
  try {
    await host.start();
    await host.createSession();
    await host.stop();
    await host.patchDelivery({ to: oldTarget, accountId: oldAccount });
    await host.start();
    preConnectFailure(transport);
    const luluKey = noticeKey("freeze-1");
    const otherKey = "other-notice-1";
    const luluFirst = await host.notice({
      idempotencyKey: luluKey, notice: { type: "lulu-opening", text: "old Lulu queued content" }, deliver: true,
    });
    assert.equal(luluFirst.status, "failed");
    assert.equal(luluFirst.stage, "delivery");
    const otherFirst = await host.otherNotice({
      idempotencyKey: otherKey, notice: { type: "other-plugin-notice", text: "other queued content" }, deliver: true,
    });
    assert.equal(otherFirst.status, "failed");
    assert.equal(otherFirst.stage, "delivery");
    assert.equal(transport.calls.length, 2);
    let state = await host.readState();
    assert.equal(queueRow(state, luluQueueId(luluKey)).status, "pending");
    assert.equal(queueRow(state, otherQueueId(otherKey)).status, "pending");

    // Restart after a rebind: only the non-Lulu notice auto-recovers, exactly
    // as the locked host does, and it keeps its queued old route.
    await host.stop();
    await host.patchDelivery({ to: newTarget, accountId: newAccount });
    transport.setHandler(null);
    await delay(RECOVERY_BACKOFF_WAIT_MS);
    await host.start();
    await waitUntil(() => transport.calls.length > 2, "non-Lulu automatic recovery", 25_000);
    await delay(2_500);
    state = await host.readState();
    assert.equal(transport.calls.length, 3, "the frozen Lulu notice was not called");
    assert.equal(transport.calls[2].text, "other queued content");
    assert.equal(transport.calls[2].to, oldTarget, "non-Lulu plugin notice keeps original queued-route recovery");
    assert.equal(transport.calls[2].accountId, oldAccount);
    assert.equal(queueRow(state, otherQueueId(otherKey)).status, "completed");
    const frozen = queueRow(state, luluQueueId(luluKey));
    assert.equal(frozen.status, "pending");
    assert.equal(frozen.target, oldTarget);
    assert.match(state.log, /Recovery skipped for Lulu notice/u);
    assert.equal(state.notices.length, 0);

    // Another restart still must not send the old queued Lulu content.
    await host.restart();
    await delay(2_500);
    state = await host.readState();
    assert.equal(transport.calls.length, 3);
    assert.equal(queueRow(state, luluQueueId(luluKey)).status, "pending");

    // Explicit same-key retry of the pending Lulu notice is refused before any
    // channel call. Nothing is redirected to the current new route.
    const retried = await host.notice({
      idempotencyKey: luluKey, notice: { type: "lulu-opening", text: "old Lulu queued content" }, deliver: true,
    });
    assert.equal(retried.status, "failed");
    assert.equal(retried.stage, "delivery");
    assert.match(retried.error ?? "", /Lulu notice retry refused|frozen/u);
    assert.equal(transport.calls.length, 3);
    state = await host.readState();
    assert.equal(queueRow(state, luluQueueId(luluKey)).status, "pending");
    assert.equal(state.notices.length, 0);

    // Lulu revalidated and creates a FRESH attempt with a fresh key. Live
    // delivery uses the current route once; the old key stays frozen.
    const freshAttempt = makeAttempt({
      attemptId: "attempt-fresh",
      idempotencyKey: noticeKey("attempt-fresh"),
      binding: { accountId: newAccount, senderId: newTarget },
      route: { channel: channelId, to: newTarget, accountId: newAccount },
      routeRevision: 12,
      bindingEpoch: 8,
      content: "fresh valid opening",
    });
    const guard = new HandoffGuard({ loadLatest: async () => latestFor(freshAttempt), now: () => 5_000 });
    guard.add(freshAttempt);
    const recovered = await guard.recover(freshAttempt.attemptId);
    assert.equal(recovered.kind, "fresh-attempt");
    assert.notEqual(recovered.attempt.idempotencyKey, freshAttempt.idempotencyKey);
    const handed = await guard.handoff(recovered.attempt.attemptId, (a) => host.notice({
      idempotencyKey: a.idempotencyKey,
      notice: { type: "lulu-opening", text: "fresh valid opening", data: { id: a.attemptId } },
      deliver: true,
    }));
    assert.equal(handed.kind, "handed");
    assert.equal(handed.receipt.status, "posted");
    assert.equal(handed.receipt.delivered, true);
    await delay(500);
    state = await host.readState();
    assert.equal(transport.calls.length, 4);
    assert.equal(transport.calls[3].to, newTarget, "fresh attempt uses the current route");
    assert.equal(transport.calls[3].accountId, newAccount);
    assert.equal(transport.calls[3].text, "fresh valid opening");
    assert.equal(state.notices.length, 1);
    assert.equal(state.notices[0].idempotencyKey, recovered.attempt.idempotencyKey);
    assert.equal(queueRow(state, luluQueueId(luluKey)).status, "pending", "old queued entry is still frozen");
    assert.equal(queueRow(state, luluQueueId(recovered.attempt.idempotencyKey)).status, "completed");
    assert.equal(queueRow(state, luluQueueId(freshAttempt.idempotencyKey)), undefined,
      "the original pre-recovery key was never enqueued again");

    // A further restart still does not auto-send the frozen old entry.
    await host.restart();
    await delay(2_500);
    state = await host.readState();
    assert.equal(transport.calls.length, 4);
    assert.equal(queueRow(state, luluQueueId(luluKey)).status, "pending");
    assert.equal(state.notices.length, 1);
  } finally {
    try { await host.cleanup(); } finally { transport.close(); }
  }
});

test("gate ON leaves explicit reminder and normal reply deliveries (pending-final) auto-recovering unchanged", { skip, timeout: 240_000 }, async () => {
  const transport = await startFakeTransport();
  const model = await startModel();
  const host = await createHost({
    cli: patchedCli, transportUrl: transport.url, modelUrl: model.url,
    extraEnv: { OPENCLAW_LULU_NOTICE_SAFE_RECOVERY: "enabled" },
  });
  try {
    await host.start();
    await host.createSession();
    await host.stop();
    await host.patchDelivery({ to: oldTarget, accountId: oldAccount });
    await host.start();

    // Normal reply path: a real main-session turn through the synthetic model.
    preConnectFailure(transport);
    const sent = await host.rpc("chat.send", {
      sessionKey: mainSession, message: "hello", deliver: true, idempotencyKey: "normal-reply-1",
    });
    assert.equal(sent.status, "started");
    await waitUntil(() => model.calls.length >= 1 && transport.calls.length >= 1, "normal reply attempt", 25_000);

    // Explicit reminder path: Lulu reminders are OpenClaw automations with a
    // main-session systemEvent. The synthetic model produces the reply.
    const added = await host.rpc("cron.add", {
      name: "synthetic-reminder-1",
      schedule: { kind: "at", at: new Date(Date.now() + 1_500).toISOString() },
      sessionTarget: "main", wakeMode: "now",
      payload: { kind: "systemEvent", text: "synthetic reminder text" },
    });
    assert.ok(added.id, "cron reminder was created");
    await waitUntil(() => model.calls.length >= 2 && transport.calls.length >= 2, "reminder reply attempt", 35_000);
    await delay(1_000);
    let state = await host.readState();
    assert.equal(transport.calls.length, 2);
    assert.equal(state.queue.length, 2, "two pending-final normal deliveries");
    for (const row of state.queue) {
      assert.equal(row.status, "pending");
      assert.equal(row.entry.deliveryCompletion.kind, "pending-final");
      assert.equal(row.target, oldTarget);
    }

    // Restart: both pending-final deliveries are not Lulu plugin notices, so
    // the gate leaves the original automatic recovery behavior untouched.
    await host.stop();
    await host.patchDelivery({ to: newTarget, accountId: newAccount });
    transport.setHandler(null);
    await delay(RECOVERY_BACKOFF_WAIT_MS);
    await host.start();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      state = await host.readState();
      if (state.queue.length === 0 && /Recovered delivery/u.test(state.log)) break;
      await delay(300);
    }
    assert.equal(state.queue.length, 0, "both pending-final entries recovered");
    assert.equal((state.log.match(/Recovered delivery/gu) ?? []).length, 2,
      "normal reply and reminder recovery both ran");
    assert.ok(transport.calls.length >= 2);
    for (const call of transport.calls) {
      assert.equal(call.to, oldTarget, "pending-final delivery/recovery keeps the original queued route");
      assert.equal(call.text, "我记得北极星。");
    }
    assert.doesNotMatch(state.log, /Recovery skipped for Lulu notice/u);
  } finally {
    try { await host.cleanup(); } finally { transport.close(); model.close(); }
  }
});
