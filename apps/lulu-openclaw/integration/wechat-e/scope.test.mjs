// E2 E gate scope regression on the D synthetic harness (read-only reuse):
// the E pre-delivery gate only matches Lulu plugin notices. It fails closed
// when the Lulu hook is unavailable; non-Lulu plugin notices, normal replies
// and explicit reminders keep the locked-host behavior.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startModel } from "../fixture.mjs";
import { channelId, createHost, mainSession, waitUntil } from "../wechat-d/host.mjs";
import { startFakeTransport } from "../wechat-d/fake-transport.mjs";

const patchedCli = process.env.LULU_E_PATCHED_CLI;
const skip = patchedCli ? false : "set LULU_E_PATCHED_CLI to the isolated E-patched openclaw.mjs";
const oldTarget = "owner-old@im.wechat";
const oldAccount = "fake-account";
const newTarget = "owner-new@im.wechat";
const newAccount = "fake-account-2";
const RECOVERY_BACKOFF_WAIT_MS = 6_500;
const gateEnv = { OPENCLAW_LULU_PRE_DELIVERY_GATE: "enabled" };

test("E gate ON fails closed for a Lulu notice without a hook and leaves a non-Lulu plugin notice unchanged", { skip, timeout: 180_000 }, async () => {
  const transport = await startFakeTransport();
  const host = await createHost({ cli: patchedCli, transportUrl: transport.url, extraEnv: gateEnv });
  try {
    await host.start();
    await host.createSession();
    await host.stop();
    await host.patchDelivery({ to: oldTarget, accountId: oldAccount });
    await host.start();
    const other = await host.otherNotice({
      idempotencyKey: "other-e-1", notice: { type: "other-plugin-notice", text: "other plugin notice" }, deliver: true,
    });
    assert.deepEqual(other, { status: "posted", delivered: true });
    await delay(500);
    assert.equal(transport.calls.length, 1, "non-Lulu plugin notice still reaches the channel");
    assert.equal(transport.calls[0].to, oldTarget);
    // The D harness loads no production Lulu plugin, so the E gate finds no
    // Lulu pre-delivery hook. It must fail closed before the channel call.
    const lulu = await host.notice({
      idempotencyKey: "lulu-e-1", notice: { type: "lulu-opening", text: "lulu without hook" }, deliver: true,
    });
    assert.equal(lulu.status, "failed");
    assert.equal(lulu.stage, "delivery");
    assert.match(String(lulu.error ?? ""), /pre-delivery check unavailable|failing closed/u);
    await delay(800);
    assert.equal(transport.calls.length, 1, "Lulu notice without hook never reaches the channel");
    const state = await host.readState();
    assert.equal(state.queue.length, 2);
    assert.equal(state.queue.find((row) => row.id.includes("lulu-e-1")).status, "pending");
    assert.equal(state.queue.find((row) => row.id.includes("other-e-1")).status, "completed");
  } finally {
    try { await host.cleanup(); } finally { transport.close(); }
  }
});

test("E gate ON leaves explicit reminder and normal reply deliveries (pending-final) auto-recovering unchanged", { skip, timeout: 240_000 }, async () => {
  const transport = await startFakeTransport();
  const model = await startModel();
  const host = await createHost({
    cli: patchedCli, transportUrl: transport.url, modelUrl: model.url, extraEnv: gateEnv,
  });
  try {
    await host.start();
    await host.createSession();
    await host.stop();
    await host.patchDelivery({ to: oldTarget, accountId: oldAccount });
    await host.start();
    transport.setHandler(async () => ({
      throwWith: { message: "connect refused", code: "ECONNREFUSED", syscall: "connect" },
    }));
    const sent = await host.rpc("chat.send", {
      sessionKey: mainSession, message: "hello", deliver: true, idempotencyKey: "normal-reply-e-1",
    });
    assert.equal(sent.status, "started");
    await waitUntil(() => model.calls.length >= 1 && transport.calls.length >= 1, "normal reply attempt", 25_000);
    const added = await host.rpc("cron.add", {
      name: "synthetic-e-reminder-1",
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
