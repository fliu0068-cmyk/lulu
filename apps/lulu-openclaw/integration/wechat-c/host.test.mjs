// WeChat reliability E2 harness: locked OpenClaw 2026.12.23 host, real
// persistent notice queue, synthetic plugin and loopback channel transport.
// Run: node --test apps/lulu-openclaw/integration/wechat-c/host.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startFakeTransport } from "./fake-transport.mjs";
import { createHost, mainSession, waitUntil } from "./host.mjs";

const pluginId = "wechat-c-probe";
const channelId = "wechat-c-fake";
const oldTarget = "owner-old@im.wechat";
const oldAccount = "fake-account";
const newTarget = "owner-new@im.wechat";
const newAccount = "fake-account-2";
const queueId = (key) => "plugin-notice:" + pluginId + ":" + key;
const RECOVERY_BACKOFF_WAIT_MS = 6_500;

async function startWithSession(options = {}) {
  const transport = await startFakeTransport();
  const host = await createHost({ transportUrl: transport.url, ...options });
  if (options.beforeStart) await options.beforeStart(host);
  await host.start();
  await host.createSession();
  await host.stop();
  await host.patchDelivery({ to: oldTarget, accountId: oldAccount });
  await host.start();
  return { transport, host };
}

async function preConnectFailure(transport) {
  transport.setHandler(async () => ({
    throwWith: { message: "connect refused", code: "ECONNREFUSED", syscall: "connect" },
  }));
}

function queueRow(state, key) {
  return state.queue.find((row) => row.id === queueId(key));
}

async function stopAndCleanup({ transport, host }) {
  try { await host.cleanup(); } finally { transport.close(); }
}

test("X11 normal notice: queue id, channel call, transcript mirror and idempotent repeat", { timeout: 120_000 }, async () => {
  const fixture = await startWithSession();
  const { transport, host } = fixture;
  try {
    assert.deepEqual(await host.notice({
      idempotencyKey: "normal-1", notice: { type: "lulu.test", text: "normal notice" }, deliver: true,
    }), { status: "posted", delivered: true });
    let state = await host.readState();
    assert.equal(transport.calls.length, 1);
    assert.equal(transport.calls[0].to, oldTarget);
    assert.equal(transport.calls[0].text, "normal notice");
    // The channel context exposes segment counters but no queue/attempt id.
    assert.equal(transport.calls[0].deliveryQueueId, null);
    assert.equal(transport.calls[0].deliveryPartIndex, 0);
    assert.equal(transport.calls[0].deliveryPartCount, 1);
    assert.equal(state.notices.length, 1);
    assert.equal(state.notices[0].text, "normal notice");
    assert.equal(state.notices[0].idempotencyKey, "normal-1");
    assert.equal(state.notices[0].noticeType, "lulu.test");
    assert.equal(queueRow(state, "normal-1").status, "completed");

    // Same key returns posted/delivered and neither calls the channel nor
    // appends another transcript entry.
    assert.deepEqual(await host.notice({
      idempotencyKey: "normal-1", notice: { type: "lulu.test", text: "normal notice" }, deliver: true,
    }), { status: "posted", delivered: true });
    state = await host.readState();
    assert.equal(transport.calls.length, 1);
    assert.equal(state.notices.length, 1);

    // A notice without deliver is transcript-only: posted, delivered=false,
    // no queue row and no channel call.
    assert.deepEqual(await host.notice({
      idempotencyKey: "no-deliver", notice: { type: "lulu.test", text: "transcript only" },
    }), { status: "posted", delivered: false });
    state = await host.readState();
    assert.equal(transport.calls.length, 1);
    assert.equal(state.notices.length, 2);
    assert.equal(queueRow(state, "no-deliver"), undefined);

    // Explicit host channel skip: route is skipped before the channel, the
    // transcript is still appended and the receipt says delivered=false.
    assert.deepEqual(await host.notice({
      idempotencyKey: "skip-channels", notice: { type: "lulu.test", text: "skip channel notice" },
      deliver: true, skipChannels: [channelId],
    }), { status: "posted", delivered: false });
    state = await host.readState();
    assert.equal(transport.calls.length, 1);
    assert.equal(state.notices.length, 3);
    assert.equal(queueRow(state, "skip-channels"), undefined);

    // A captured generation no longer matches after a reset: skipped before
    // any channel call or transcript append.
    const stale = await host.capture();
    assert.equal((await host.rpc("sessions.reset", { key: mainSession, reason: "new" })).ok, true);
    assert.deepEqual(await host.notice({
      generation: stale, idempotencyKey: "stale-generation",
      notice: { type: "lulu.test", text: "stale generation notice" }, deliver: true,
    }), { status: "skipped", reason: "session-changed" });
    state = await host.readState();
    assert.equal(transport.calls.length, 1);
    assert.equal(state.notices.length, 3);
    assert.equal(queueRow(state, "stale-generation"), undefined);
  } finally { await stopAndCleanup(fixture); }
});

test("X11 suppressed or identity-less channel result is posted delivered=true and later unknown, never replayed", { timeout: 120_000 }, async () => {
  const fixture = await startWithSession();
  const { transport, host } = fixture;
  try {
    transport.setHandler(async (_call, count) => count === 1
      ? { result: { channel: channelId, messageId: "" } }
      : { result: { channel: channelId } });
    for (const key of ["suppressed-1", "missing-id-1"]) {
      assert.deepEqual(await host.notice({
        idempotencyKey: key, notice: { type: "lulu.test", text: "no accepted identity " + key }, deliver: true,
      }), { status: "posted", delivered: true });
    }
    let state = await host.readState();
    assert.equal(transport.calls.length, 2);
    assert.equal(state.notices.length, 2, "host still appends the transcript mirror");
    for (const key of ["suppressed-1", "missing-id-1"]) {
      const row = queueRow(state, key);
      assert.equal(row.status, "pending");
      assert.equal(row.recovery_state, "unknown_after_send");
      assert.equal(row.last_error, "platform send returned no delivery identity");
      assert.equal(row.entry.retryCount, 1);
    }
    // After backoff, startup recovery refuses blind replay and settles the
    // unresolved entries as failed; the channel is not called again.
    transport.setHandler(null);
    await host.stop();
    await delay(RECOVERY_BACKOFF_WAIT_MS);
    await host.start();
    await delay(2_500);
    state = await host.readState();
    assert.equal(transport.calls.length, 2, "no blind replay of an unknown channel result");
    for (const key of ["suppressed-1", "missing-id-1"]) {
      const row = queueRow(state, key);
      assert.equal(row.status, "failed");
      assert.equal(row.entry.recoveryState, "completed_bounded");
      assert.match(state.log, /refusing blind replay without adapter reconciliation|platform send returned no delivery identity/u);
    }
    assert.equal(state.notices.length, 2);
  } finally { await stopAndCleanup(fixture); }
});

test("X12 pre-connect failure becomes pending and startup recovery sends to the stale queued route without transcript", { timeout: 150_000 }, async () => {
  const fixture = await startWithSession();
  const { transport, host } = fixture;
  try {
    await preConnectFailure(transport);
    const receipt = await host.notice({
      idempotencyKey: "route-1", notice: { type: "lulu.test", text: "stale route notice" }, deliver: true,
    });
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.stage, "delivery");
    let state = await host.readState();
    let row = queueRow(state, "route-1");
    assert.equal(row.status, "pending");
    assert.equal(row.target, oldTarget);
    assert.equal(row.account_id, oldAccount);
    assert.equal(row.recovery_state, null);
    assert.equal(row.entry.onlyUnsentFailures, true);
    assert.equal(transport.calls.length, 1, "the failed live attempt did reach the transport");

    await host.stop();
    await host.patchDelivery({ to: newTarget, accountId: newAccount });
    transport.setHandler(null);
    await delay(RECOVERY_BACKOFF_WAIT_MS);
    await host.start();
    await waitUntil(() => transport.calls.length > 1, "stale-route startup recovery call", 25_000);
    await delay(1_500);
    state = await host.readState();
    assert.equal(transport.calls.length, 2);
    assert.equal(transport.calls[1].to, oldTarget, "recovery used the queued route, not the current session route");
    assert.equal(transport.calls[1].accountId, oldAccount);
    assert.equal(transport.calls[1].text, "stale route notice");
    assert.equal(state.session.entry.delivery.context.to, newTarget, "the current session was rebound");
    assert.equal(state.notices.length, 0, "recovery delivered without a transcript mirror");
    row = queueRow(state, "route-1");
    assert.equal(row.status, "completed");
    assert.equal(row.target, null, "completed retention no longer keeps the queued route");
  } finally { await stopAndCleanup(fixture); }
});

test("X12 ambiguous send failure (ECONNRESET) is not replayed after restart", { timeout: 150_000 }, async () => {
  const fixture = await startWithSession();
  const { transport, host } = fixture;
  try {
    transport.setHandler(async () => ({
      throwWith: { message: "socket reset after send", code: "ECONNRESET" },
    }));
    const receipt = await host.notice({
      idempotencyKey: "ambiguous-1", notice: { type: "lulu.test", text: "ambiguous notice" }, deliver: true,
    });
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.stage, "delivery");
    let state = await host.readState();
    let row = queueRow(state, "ambiguous-1");
    assert.equal(transport.calls.length, 1);
    assert.equal(row.status, "pending");
    assert.equal(row.recovery_state, "send_attempt_started");
    assert.ok(row.entry.platformSendStartedAt > 0);

    transport.setHandler(null);
    await host.stop();
    await delay(RECOVERY_BACKOFF_WAIT_MS);
    await host.start();
    await delay(2_500);
    state = await host.readState();
    assert.equal(transport.calls.length, 1, "ambiguous channel outcome must not be resent");
    row = queueRow(state, "ambiguous-1");
    assert.equal(row.status, "failed");
    assert.match(state.log, /refusing blind replay without adapter reconciliation/u);
  } finally { await stopAndCleanup(fixture); }
});

test("X11 transcript failure after channel acceptance: same-key retry appends once and never recalls the channel", { timeout: 120_000 }, async () => {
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
    const failed = await host.notice({
      idempotencyKey: "transcript-1", notice: { type: "lulu.test", text: "transcript failure notice" }, deliver: true,
    });
    assert.equal(failed.status, "failed");
    assert.equal(failed.stage, "transcript");
    assert.match(failed.error, /session rebound/u);
    let state = await host.readState();
    assert.equal(transport.calls.length, 1, "channel acceptance happened before transcript failure");
    assert.equal(state.notices.length, 0, "old generation transcript was not appended");
    assert.equal(queueRow(state, "transcript-1").status, "completed");

    // A retry of the same host idempotency key reuses the accepted queue
    // entry: no second channel call, and now the transcript mirror is added.
    assert.deepEqual(await host.notice({
      idempotencyKey: "transcript-1", notice: { type: "lulu.test", text: "transcript failure notice" }, deliver: true,
    }), { status: "posted", delivered: true });
    state = await host.readState();
    assert.equal(transport.calls.length, 1);
    assert.equal(state.notices.length, 1);
    assert.equal(state.notices[0].text, "transcript failure notice");
    assert.equal(state.notices[0].idempotencyKey, "transcript-1");
  } finally { await stopAndCleanup(fixture); }
});

test("X12 disabling the posting plugin before recovery rejects the queued notice without a channel call", { timeout: 150_000 }, async () => {
  const fixture = await startWithSession();
  const { transport, host } = fixture;
  try {
    await preConnectFailure(transport);
    const receipt = await host.notice({
      idempotencyKey: "disabled-1", notice: { type: "lulu.test", text: "disabled plugin notice" }, deliver: true,
    });
    assert.equal(receipt.status, "failed");
    assert.equal(transport.calls.length, 1);
    await host.stop();
    transport.setHandler(null);
    await host.updateConfig({ enabled: false });
    await delay(RECOVERY_BACKOFF_WAIT_MS);
    await host.start();
    await delay(2_500);
    const state = await host.readState();
    assert.equal(transport.calls.length, 1, "no channel call after the posting plugin was disabled");
    const rejected = queueRow(state, "disabled-1");
    assert.ok(rejected === undefined || rejected.status === "failed",
      "the rejected entry is not left as a deliverable completed item");
    assert.match(state.log, /Refusing a queued plugin notice|no longer active/u);
    assert.equal(state.notices.length, 0);
  } finally { await stopAndCleanup(fixture); }
});

test("X12 channel-side current-binding guard rejects a stale queued route before the transport", { timeout: 150_000 }, async () => {
  let guardFile;
  const fixture = await startWithSession({
    async beforeStart(host) {
      guardFile = join(host.dir, "binding-guard.json");
      await host.updateConfig({ pluginConfig: { guardFile } });
      await writeFile(guardFile, JSON.stringify({ to: oldTarget, accountId: oldAccount }));
    },
  });
  const { transport, host } = fixture;
  try {
    await preConnectFailure(transport);
    const receipt = await host.notice({
      idempotencyKey: "guard-1", notice: { type: "lulu.test", text: "guarded notice" }, deliver: true,
    });
    assert.equal(receipt.status, "failed");
    assert.equal(transport.calls.length, 1);
    await host.stop();
    await host.patchDelivery({ to: newTarget, accountId: newAccount });
    await writeFile(guardFile, JSON.stringify({ to: newTarget, accountId: newAccount }));
    transport.setHandler(null);
    await delay(RECOVERY_BACKOFF_WAIT_MS);
    await host.start();
    await delay(2_500);
    const state = await host.readState();
    assert.equal(transport.calls.length, 1, "the guarded channel rejected before reaching the transport");
    const row = queueRow(state, "guard-1");
    assert.equal(row.target, oldTarget);
    assert.equal(row.recovery_state, "send_attempt_started");
    assert.match(row.last_error, /Weixin recipient or account mismatch/u);
    assert.equal(state.session.entry.delivery.context.to, newTarget);
  } finally { await stopAndCleanup(fixture); }
});

test("X11/X13 identifiers, receipt parts and duplicate text: host returns only route boolean and distinct queue ids", { timeout: 120_000 }, async () => {
  const fixture = await startWithSession();
  const { transport, host } = fixture;
  try {
    const serverIds = [];
    transport.setHandler(async (_call, count) => {
      const serverId = "server-" + count;
      serverIds.push(serverId);
      return { result: {
        channel: channelId,
        messageId: "client-" + count,
        serverMessageId: serverId,
        receipt: {
          primaryPlatformMessageId: serverId,
          platformMessageIds: [serverId],
          parts: [{ index: 0, platformMessageId: serverId, kind: "text" }],
        },
      } };
    });
    const first = await host.notice({
      idempotencyKey: "ids-1", notice: { type: "lulu.test", text: "identical opening" }, deliver: true,
    });
    assert.deepEqual(first, { status: "posted", delivered: true },
      "postSessionNotice does not return client/server/queue identifiers or receipt parts");

    // Same text under another attempt key is a distinct queue item and a
    // distinct channel call; no text-based dedupe occurs at the host.
    const second = await host.notice({
      idempotencyKey: "ids-2", notice: { type: "lulu.test", text: "identical opening" }, deliver: true,
    });
    assert.deepEqual(second, { status: "posted", delivered: true });
    assert.equal(transport.calls.length, 2);
    assert.equal(transport.calls[1].text, "identical opening");
    assert.equal(transport.calls[1].deliveryQueueId, null);
    assert.equal(transport.calls[0].deliveryQueueId, null);

    // Long opaque ids are accepted by the channel pipeline; they are not
    // returned or retained in the visible receipt.
    transport.setHandler(async () => ({
      result: { channel: channelId, messageId: "id-" + "x".repeat(300), serverMessageId: "srv-" + "9".repeat(200) },
    }));
    assert.deepEqual(await host.notice({
      idempotencyKey: "ids-long", notice: { type: "lulu.test", text: "long id notice" }, deliver: true,
    }), { status: "posted", delivered: true });

    // A receipt with one accepted part and one part lacking an id is still
    // reported as posted/delivered at the host boundary.
    transport.setHandler(async () => ({
      result: { channel: channelId, messageId: "", receipt: {
        primaryPlatformMessageId: "srv-part-0", platformMessageIds: ["srv-part-0"],
        parts: [{ index: 0, platformMessageId: "srv-part-0", kind: "text" },
          { index: 1, platformMessageId: "", kind: "text" }],
      } },
    }));
    assert.deepEqual(await host.notice({
      idempotencyKey: "ids-missing-part", notice: { type: "lulu.test", text: "missing part notice" }, deliver: true,
    }), { status: "posted", delivered: true });

    const state = await host.readState();
    assert.equal(state.notices.length, 4);
    for (const key of ["ids-1", "ids-2", "ids-long", "ids-missing-part"]) {
      assert.equal(queueRow(state, key).status, "completed");
      assert.equal(JSON.stringify(queueRow(state, key).entry).includes("server-"), false,
        "completed queue retention holds no platform message id");
    }
  } finally { await stopAndCleanup(fixture); }
});

test("X12 same-key live retry after a route change still sends to the queued old route", { timeout: 150_000 }, async () => {
  const fixture = await startWithSession();
  const { transport, host } = fixture;
  try {
    await preConnectFailure(transport);
    const first = await host.notice({
      idempotencyKey: "same-key-route", notice: { type: "lulu.test", text: "same-key stale route notice" }, deliver: true,
    });
    assert.equal(first.status, "failed");
    assert.equal(first.stage, "delivery");
    assert.equal(transport.calls.length, 1);

    // Rebind the session while keeping the transport unavailable so startup
    // recovery leaves the pending item in place instead of completing it.
    await host.stop();
    await host.patchDelivery({ to: newTarget, accountId: newAccount });
    await delay(RECOVERY_BACKOFF_WAIT_MS);
    await host.start();
    await waitUntil(() => transport.calls.length >= 2, "recovery attempt with old route", 25_000);
    await delay(1_000);
    assert.equal(transport.calls[1].to, oldTarget);
    assert.equal(transport.calls[1].accountId, oldAccount);

    // The caller explicitly retries the same attempt key after the current
    // session route changed. The host reuses the queued pending entry and
    // still directs the channel call to the old route.
    transport.setHandler(null);
    const retried = await host.notice({
      idempotencyKey: "same-key-route", notice: { type: "lulu.test", text: "same-key stale route notice" }, deliver: true,
    });
    assert.deepEqual(retried, { status: "posted", delivered: true });
    await delay(1_000);
    const state = await host.readState();
    assert.equal(transport.calls.length, 3);
    assert.equal(transport.calls[2].to, oldTarget, "same-key retry kept the stale queued route despite the current binding");
    assert.equal(transport.calls[2].accountId, oldAccount);
    assert.equal(state.session.entry.delivery.context.to, newTarget);
    assert.equal(state.notices.length, 1, "transcript is appended only in the new session after channel acceptance");
  } finally { await stopAndCleanup(fixture); }
});
