// E2 E: recovery/restart through the real Lulu plugin, real durable queue and
// fake transport. A crash between the durable enqueue and the pre-transport
// gate leaves the attempt persisted; the next process revalidates through
// the same guard path. A state change at any point blocks the old content
// and never redirects it to a newer account. Synthetic only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  bootE, startOpenings, waitFile, touchFile, clearBarrier, seedOpening, T0,
  OLD_TARGET, OLD_ACCOUNT,
} from "./support.mjs";
import {
  waitUntil, initialPolicy, openLuluDb, NEW_ACCOUNT, NEW_TARGET, CHANNEL,
  RECOVERY_BACKOFF_WAIT_MS,
} from "./host.mjs";

const patchedCli = process.env.LULU_E_PATCHED_CLI;
const skip = patchedCli ? false : "set LULU_E_PATCHED_CLI to the isolated E-patched openclaw.mjs";

function bindingRef(accountId) {
  return "bind:" + createHash("sha256").update(CHANNEL + "\n" + accountId).digest("hex").slice(0, 24);
}
async function luluRow(info, attemptId) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(info.file, { readOnly: true });
  try {
    return db.prepare(
      "SELECT guard_handoff, guard_state, guard_record_json, delivery_claim_state FROM publication_attempt_context WHERE attempt_id = ?",
    ).get(attemptId);
  } finally { db.close(); }
}
async function attemptFor(info, target) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(info.file, { readOnly: true });
  try {
    return db.prepare("SELECT attempt_id FROM publication_attempt_context WHERE target = ?").get(target)?.attempt_id;
  } finally { db.close(); }
}
const LEASE_WAIT_MS = 62_000;

test("E2 recovery: crash before transport -> restart startup cleanup removed the consumed content -> guard blocks safely (zero calls)",
  { skip, timeout: 300_000 }, async () => {
    const barrierDir = await mkdtemp(join(tmpdir(), "lulu-e-barrier-"));
    let env;
    try {
      env = await bootE({
        cli: patchedCli, gate: true, external: true, barrierDir,
        seed: async (info) => ({
          candidateId: await seedOpening(info, "T-recover-valid", { now: T0 }),
        }),
      });
      const host = env.host;
      const info = host.info;
      await host.control("POST", "/set", { now: T0 });
      await host.control("POST", "/channel-policy", {
        ...initialPolicy(info), observedAt: T0, petObservedAt: T0,
      });
      env.model.plan.compareReply = { action: "say", candidateId: env.seeded.candidateId, text: "恢复的开场" };
      await clearBarrier(barrierDir);
      const run = startOpenings(host);
      await waitFile(join(barrierDir, "entered"));
      assert.equal(env.transport.calls.length, 0, "no transport before the crash");
      let state = await host.readState();
      assert.equal(state.queue.length, 1, "durable queue row persisted before the crash");
      assert.equal(state.queue[0].status, "pending");
      const attemptId = await attemptFor(info, "T-recover-valid");
      assert.ok(attemptId);

      // SIGKILL at the barrier: the host durable queue entry and the Lulu
      // guard/attempt state both survive in SQLite.
      await host.crash();
      run.catch(() => {});
      await touchFile(join(barrierDir, "release")); // recovery dispatch must not wait
      // The host reserves a 60s producer-claim lease before the platform send
      // starts. Wait past it so startup recovery actually inspects the row.
      await delay(LEASE_WAIT_MS);
      await host.start();
      await delay(2_500);
      state = await host.readState();
      assert.equal(env.transport.calls.length, 0,
        "restart cleanup deletes consumed opening proposals, so the guard fails closed instead of resending old content");
      assert.equal(state.queue[0].status, "pending", "blocked recovery leaves the durable row frozen");
      assert.equal(state.queue[0].target, OLD_TARGET);
      const row = await luluRow(info, attemptId);
      assert.equal(String(row.guard_handoff), "handed", "guard state persisted across restart");
      const reasons = JSON.parse(String(row.guard_record_json)).reasons ?? [];
      assert.ok(reasons.includes("content-unknown") || reasons.includes("expired"),
        "guard recorded the missing-consumed-content block: " + JSON.stringify(reasons));

      // Further restarts also never resend the blocked old content.
      await host.stop();
      await host.start();
      await delay(1_500);
      assert.equal(env.transport.calls.length, 0, "old pending content is never resent after another restart");
    } finally {
      await env?.cleanup();
      await rm(barrierDir, { recursive: true, force: true });
    }
  });

test("E2 recovery: rebind between enqueue and recovery blocks the old content with zero channel calls and never redirects to the new account",
  { skip, timeout: 300_000 }, async () => {
    const barrierDir = await mkdtemp(join(tmpdir(), "lulu-e-barrier-"));
    let env;
    try {
      env = await bootE({
        cli: patchedCli, gate: true, external: true, barrierDir,
        seed: async (info) => ({ candidateId: await seedOpening(info, "T-recover-rebind", { now: T0 }) }),
      });
      const host = env.host;
      const info = host.info;
      await host.control("POST", "/set", { now: T0 });
      await host.control("POST", "/channel-policy", {
        ...initialPolicy(info), observedAt: T0, petObservedAt: T0,
      });
      env.model.plan.compareReply = { action: "say", candidateId: env.seeded.candidateId, text: "换绑前的旧内容" };
      await clearBarrier(barrierDir);
      const run = startOpenings(host);
      await waitFile(join(barrierDir, "entered"));
      const attemptId = await attemptFor(info, "T-recover-rebind");
      await host.crash();
      run.catch(() => {});
      // Rebind the synthetic recipient and policy before the new process
      // starts: old content must never go to the new account.
      await host.patchDelivery({ to: NEW_TARGET, accountId: NEW_ACCOUNT });
      await host.setPolicy({
        ...initialPolicy(info), observedAt: T0, petObservedAt: T0,
        bindingEpoch: info.bindingEpoch + ".r2", accountId: NEW_ACCOUNT,
        channelBindingRef: bindingRef(NEW_ACCOUNT),
        routeRef: "route-weixin-2", routeRevision: "rev-2",
      });
      await touchFile(join(barrierDir, "release"));
      await delay(LEASE_WAIT_MS);
      await host.start();
      await delay(2_500);
      assert.equal(env.transport.calls.length, 0, "no channel call for the rebound/stale old attempt");
      const state = await host.readState();
      assert.equal(state.queue.length, 1);
      assert.equal(state.queue[0].status, "pending", "blocked recovery keeps the frozen row pending");
      assert.equal(state.queue[0].target, OLD_TARGET, "queued old route was not rewritten");
      assert.equal(state.queue[0].account_id, OLD_ACCOUNT);
      const row = await luluRow(info, attemptId);
      const reasons = JSON.parse(String(row.guard_record_json)).reasons ?? [];
      assert.ok(reasons.some((reason) => ["binding-changed", "route-changed"].includes(reason)),
        "guard recorded the rebind/route block: " + JSON.stringify(reasons));
      // A Lulu publication recovery wake also only reconciles: no host call.
      await host.control("POST", "/run", { id: "lulu-publication" });
      await delay(800);
      assert.equal(env.transport.calls.length, 0, "reconcile/recovery wake never resends the old attempt");
    } finally {
      await env?.cleanup();
      await rm(barrierDir, { recursive: true, force: true });
    }
  });

test("E2 recovery: ambiguous channel outcome after a call is reconcile-only and never resent on restart",
  { skip, timeout: 300_000 }, async () => {
    let env;
    try {
      env = await bootE({
        cli: patchedCli, gate: true, external: true,
        seed: async (info) => ({ candidateId: await seedOpening(info, "T-ambiguous", { now: T0 }) }),
      });
      const host = env.host;
      const info = host.info;
      await host.control("POST", "/set", { now: T0 });
      await host.control("POST", "/channel-policy", {
        ...initialPolicy(info), observedAt: T0, petObservedAt: T0,
      });
      env.transport.setHandler(async () => ({
        throwWith: { message: "socket reset after send", code: "ECONNRESET" },
      }));
      env.model.plan.compareReply = { action: "say", candidateId: env.seeded.candidateId, text: "歧义结果的开场" };
      await host.control("POST", "/run", { id: "lulu-openings" });
      await delay(600);
      assert.equal(env.transport.calls.length, 1, "the channel transport was called once");
      let state = await host.readState();
      assert.equal(state.notices.length, 0, "no transcript mirror for the ambiguous delivery");
      const attemptId = await attemptFor(info, "T-ambiguous");
      assert.ok(attemptId);
      let row = await luluRow(info, attemptId);
      assert.equal(String(row.guard_handoff), "handed");
      assert.equal(String(row.delivery_claim_state), "used", "the call was already reserved and finished");

      env.transport.setHandler(null);
      await host.stop();
      await delay(RECOVERY_BACKOFF_WAIT_MS);
      await host.start();
      await delay(2_500);
      assert.equal(env.transport.calls.length, 1, "ambiguous outcome is never resent after restart");
      await host.control("POST", "/run", { id: "lulu-publication" });
      await delay(800);
      assert.equal(env.transport.calls.length, 1, "reconcile-only wake does not resend");
      row = await luluRow(info, attemptId);
      assert.equal(String(row.guard_handoff), "handed");
      state = await host.readState();
      assert.equal(state.notices.length, 0, "no transcript backfill via a new notice");
    } finally {
      await env?.cleanup();
    }
  });
