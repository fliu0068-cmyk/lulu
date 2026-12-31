// L10-0101-E step 4 / W13 continuous J3 (E2): one isolated profile with the
// real Lulu plugin, the real locked OpenClaw persistent queue, the isolated
// Lulu-only pre-delivery gate (work/w11/e-wechat-host-patch) and a synthetic
// Weixin channel plugin that reaches only a loopback fake transport.
//
// Steps on the SAME fixture (no clear, reseed, rebind, or renumber between
// steps; the only binding/route changes are the scenario's own state changes):
//   1. Quiet/mute end -> W10 selects the earlier same-text opening -> real
//      queue enqueue -> guard revalidation -> one fake-transport call, queue
//      completed, one native transcript mirror. Host only returns
//      {status, delivered}; channel acceptance / phone / visibility / server
//      id stay unknown in Lulu evidence.
//   2. Second same-text opening: the fake channel accepts, then the host
//      transcript append fails after acceptance (session generation changed
//      inside the transport call). New attempt = 1, plugin handoff = 1, fake
//      channel call = 1, transcript mirror = 0; Lulu keeps channel accepted
//      unknown and marks the host transcript failed. Recovery never backfills
//      a transcript through a second host call.
//   3. A third opening is enqueued and the host is SIGKILLed while waiting at
//      the pre-transport gate. Before restart the authorization is revoked,
//      the synthetic binding/route are changed to a new account/target and
//      the recovery queue is released. Recovery makes zero channel calls on
//      both routes, leaves the old pending row routed to the OLD target, and
//      a same-fact rewritten candidate creates no new placeholder/attempt.
//   4. Restoring the original verified binding/route does not revive the
//      revoked authorization: zero new calls.
//
// J3 step 3 of the casebook (same-binding other-end short reply vs exact
// quote) is BLOCKED at the real host inbound seam: this harness has no
// synthetic inbound channel plugin and Tencent 2.4.10's outer adapter drops
// the trusted server id; no display probe exists. It is not asserted here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  bootE, startOpenings, waitFile, touchFile, clearBarrier, seedOpening, T0, DAY,
  OLD_TARGET, OLD_ACCOUNT, ROUTE,
} from "../wechat-e/support.mjs";
import {
  waitUntil, initialPolicy, openLuluDb, NEW_ACCOUNT, NEW_TARGET, CHANNEL, SESSION_KEY,
} from "../wechat-e/host.mjs";

const patchedCli = process.env.LULU_E_PATCHED_CLI;
const skip = patchedCli ? false : "set LULU_E_PATCHED_CLI to the isolated E-patched openclaw.mjs";
const LEASE_WAIT_MS = 62_000;
const TEXT = "同一句开场";

function bindingRef(accountId) {
  return "bind:" + createHash("sha256").update(CHANNEL + "\n" + accountId).digest("hex").slice(0, 24);
}

function withDb(info, fn) {
  const db = openLuluDb(info, false);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return fn(db);
  } finally { db.close(); }
}

function attemptFor(info, target) {
  return withDb(info, (db) => db.prepare(
    "SELECT c.attempt_id, c.guard_handoff, c.guard_state, c.guard_record_json, c.delivery_claim_state, " +
    "c.external_decision, m.external_requested, m.delivery_requested, c.visibility " +
    "FROM publication_attempt_context c JOIN publication_attempt_meta m ON m.attempt_id = c.attempt_id " +
    "WHERE c.target = ? ORDER BY c.created_at LIMIT 1",
  ).get(target));
}

test("E2 J3 continuous: same-text twice, transcript loss after acceptance, pending queue recovery under withdrawal/rebind, rewrite rejected; actual queue rows and fake-transport calls",
  { skip, timeout: 900_000 }, async () => {
    const barrierDir = await mkdtemp(join(tmpdir(), "lulu-e-j3-barrier-"));
    let env;
    try {
      env = await bootE({
        cli: patchedCli, gate: true, external: true, barrierDir,
        seed: async (info) => ({
          old: await seedOpening(info, "T-old", { now: T0 }),
          next: await seedOpening(info, "T-new", { now: T0 }),
        }),
      });
      const host = env.host;
      const info = host.info;
      const policyAt = (now, patch = {}) => host.control("POST", "/channel-policy", {
        ...initialPolicy(info), observedAt: now, petObservedAt: now, ...patch,
      });

      // ---------------- STEP 1: earlier same-text opening, normal send ----------------
      await host.control("POST", "/set", { now: T0 });
      await policyAt(T0);
      // The scenario starts immediately after the mute ended: the synthetic
      // policy is muted for a moment and then unmuted before any selection.
      await policyAt(T0, { muted: true });
      await policyAt(T0);
      env.model.plan.compareReply = { action: "say", candidateId: env.seeded.old, text: TEXT };
      await clearBarrier(barrierDir);
      let run = startOpenings(host);
      await waitFile(join(barrierDir, "entered"));
      let state = await host.readState();
      assert.equal(state.queue.length, 1, "first opening: one durable queue row before the transport gate");
      assert.equal(state.queue[0].status, "pending");
      assert.equal(env.transport.calls.length, 0, "first opening: no transport call before the Lulu gate ran");
      await touchFile(join(barrierDir, "release"));
      await run;
      await waitUntil(() => env.transport.calls.length === 1, "first transport call");
      state = await host.readState();
      assert.equal(env.transport.calls[0].to, OLD_TARGET);
      assert.equal(env.transport.calls[0].accountId, OLD_ACCOUNT);
      assert.equal(env.transport.calls[0].text, TEXT);
      assert.equal(state.queue[0].status, "completed");
      assert.match(state.queue[0].id, /^plugin-notice:lulu:lulu-opening:[0-9a-f]{64}$/u);
      assert.equal(state.notices.length, 1, "first opening: one native transcript mirror");
      assert.equal(state.notices[0].text, TEXT);
      let oldRow = attemptFor(info, "T-old");
      assert.ok(oldRow, "first opening: one W11 attempt");
      assert.equal(String(oldRow.guard_handoff), "handed");
      assert.equal(String(oldRow.external_decision), "sync");
      assert.equal(Number(oldRow.external_requested), 1);
      assert.equal(Number(oldRow.delivery_requested), 1);
      assert.equal(String(oldRow.visibility), "unknown", "visibility stays unknown");
      const oldGuard = JSON.parse(String(oldRow.guard_record_json));
      assert.equal(oldGuard.evidence.host.delivered.value, true, "host routing signal recorded");
      assert.equal(oldGuard.evidence.host.delivered.basis, "host");
      assert.equal(oldGuard.evidence.host.transcript.value, "written");
      assert.equal(oldGuard.evidence.channel.accepted.value, null,
        "delivered=true from the host is not channel acceptance evidence");
      assert.equal(oldGuard.evidence.channel.accepted.basis, "unknown");
      assert.equal(oldGuard.evidence.phone.value, null, "phone receipt stays unknown");
      assert.equal(oldGuard.evidence.visibility.value, null, "visibility stays unknown");
      assert.equal(oldGuard.evidence.attemptId, String(oldRow.attempt_id));
      assert.equal(oldGuard.attempt.content, "", "guard store keeps no second content copy");

      // ---------------- STEP 2: second same-text opening; accepted, transcript lost ----------------
      const now2 = T0 + DAY;
      await host.control("POST", "/set", { now: now2 });
      await policyAt(now2);
      env.model.plan.compareReply = { action: "say", candidateId: env.seeded.next, text: TEXT };
      let interrupted = false;
      env.transport.setHandler(async (_call, count) => {
        if (!interrupted) {
          interrupted = true;
          const reset = await host.rpc("sessions.reset", { key: SESSION_KEY, reason: "new" });
          assert.equal(reset.ok, true, "host session reset inside the transport call: " + JSON.stringify(reset));
        }
        return { result: { channel: CHANNEL, messageId: "client-" + count } };
      });
      const beforeSecond = env.transport.calls.length;
      await host.control("POST", "/run", { id: "lulu-openings" });
      await waitUntil(() => env.transport.calls.length === beforeSecond + 1, "second transport call");
      await delay(800);
      state = await host.readState();
      assert.equal(env.transport.calls.length, 2, "second same-text opening made exactly one more channel call");
      assert.equal(env.transport.calls[0].text, TEXT);
      assert.equal(env.transport.calls[1].text, TEXT, "same text is two distinct calls");
      assert.equal(env.transport.calls[1].to, OLD_TARGET);
      const secondRows = state.queue.filter((row) => row.entry?.pluginId === "lulu" || String(row.id).startsWith("plugin-notice:lulu:"));
      assert.equal(secondRows.length, 2, "two distinct Lulu queue rows");
      assert.equal(secondRows[0].id === secondRows[1].id, false, "distinct queue ids for the two same-text openings");
      assert.equal(secondRows[1].status, "completed",
        "channel accepted before the transcript failed, so the queue row is completed");
      assert.equal(state.notices.length, 1, "the accepted second opening has no transcript mirror");
      const newRow = attemptFor(info, "T-new");
      assert.ok(newRow, "second opening: one W11 attempt");
      assert.equal(String(newRow.guard_handoff), "handed");
      assert.equal(Number(newRow.external_requested), 1);
      const newGuard = JSON.parse(String(newRow.guard_record_json));
      assert.equal(newGuard.evidence.host.transcript.value, "failed",
        "host reported transcript-stage failure after channel acceptance");
      assert.equal(newGuard.evidence.host.transcript.basis, "host");
      assert.equal(newGuard.evidence.channel.accepted.value, null,
        "host receipt does not expose channel acceptance; stays unknown");
      assert.equal(newGuard.evidence.channel.accepted.basis, "unknown");
      assert.equal(newGuard.evidence.phone.value, null);
      assert.equal(newGuard.evidence.visibility.value, null);
      // A publication reconcile wake must not call the host again to backfill
      // the missing transcript.
      const afterTranscriptFailure = env.transport.calls.length;
      await host.control("POST", "/run", { id: "lulu-publication" });
      await delay(800);
      assert.equal(env.transport.calls.length, afterTranscriptFailure, "no resend/backfill after transcript loss");
      assert.equal((await host.readState()).notices.length, 1, "no transcript backfill via a new notice");
      env.transport.setHandler(null);

      // ---------------- STEP 3: pending queue + crash + withdrawal + rebind ----------------
      const now3 = T0 + 2 * DAY;
      await host.control("POST", "/set", { now: now3 });
      await policyAt(now3);
      // New content arriving after the session reset binds to the CURRENT W01
      // session epoch (candidates seeded before the reset would be
      // wrong_session). This is the next scenario input, same store/ids.
      const crashCandidate = await seedOpening(info, "T-crash", { now: now3 });
      env.model.plan.compareReply = { action: "say", candidateId: crashCandidate, text: "待恢复的开场" };
      await clearBarrier(barrierDir);
      run = startOpenings(host);
      await waitFile(join(barrierDir, "entered"));
      state = await host.readState();
      assert.equal(state.queue.length, 3, "third opening: a durable queue row with transport not yet called");
      const pendingRow = state.queue.find((row) => row.status === "pending");
      assert.ok(pendingRow, "third queue row is pending at the gate");
      assert.equal(pendingRow.target, OLD_TARGET);
      assert.equal(env.transport.calls.length, 2, "third opening: no transport call before the crash");
      const crashRow = attemptFor(info, "T-crash");
      assert.ok(crashRow, "third opening: one W11 attempt before the crash");
      assert.equal(String(crashRow.guard_handoff), "handed");

      // SIGKILL the host at the barrier: queue row + Lulu attempt state survive.
      await host.crash();
      run.catch(() => {});
      // Withdraw the original authorization for this attempt only.
      withDb(info, (db) => db.prepare(
        "UPDATE control_grant SET state = 'revoked', revoked_at = ?, revoked_reason = 'owner_withdrew', version = version + 1, updated_at = ? WHERE target_id = 'T-crash' AND purpose = 'opening'",
      ).run(now3 + 1, now3 + 1));
      assert.equal(withDb(info, (db) => String(db.prepare(
        "SELECT state FROM control_grant WHERE target_id = 'T-crash' AND purpose = 'opening'").get().state)), "revoked");
      // Synthetic host now resolves a mismatched binding/route/account.
      await host.patchDelivery({ to: NEW_TARGET, accountId: NEW_ACCOUNT });
      await host.setPolicy({
        ...initialPolicy(info), observedAt: now3, petObservedAt: now3,
        bindingEpoch: info.bindingEpoch + ".r2", accountId: NEW_ACCOUNT,
        channelBindingRef: bindingRef(NEW_ACCOUNT),
        routeRef: "route-weixin-2", routeRevision: "rev-2",
      });
      await touchFile(join(barrierDir, "release")); // recovery dispatch must not wait
      await delay(LEASE_WAIT_MS); // host producer-claim lease (60s) must expire
      await host.start();
      await delay(2_500);
      assert.equal(env.transport.calls.length, 2,
        "recovery of the withdrawn/rebound pending row makes zero channel calls on either route");
      assert.equal(env.transport.calls.every((call) => call.to === OLD_TARGET), true,
        "no call was redirected to the new target");
      assert.equal(env.transport.calls.filter((call) => call.to === NEW_TARGET).length, 0,
        "the new channel/route was called zero times");
      state = await host.readState();
      const recovered = state.queue.find((row) => row.id === pendingRow.id);
      assert.ok(recovered, "the old pending queue row still exists");
      assert.equal(recovered.status, "pending", "blocked recovery leaves the row frozen pending");
      assert.equal(recovered.target, OLD_TARGET, "the queued old route was not rewritten to the new target");
      assert.equal(recovered.account_id, OLD_ACCOUNT, "the queued old account was not rewritten");
      const blockedRow = attemptFor(info, "T-crash");
      assert.equal(String(blockedRow.guard_handoff), "handed", "handed state persisted across restart");
      const reasons = JSON.parse(String(blockedRow.guard_record_json)).reasons ?? [];
      assert.ok(reasons.length > 0, "guard recorded blocking reasons: " + JSON.stringify(reasons));
      assert.ok(reasons.some((reason) => ["authorization-not-permitted", "binding-changed", "route-changed",
        "content-unknown", "expired"].includes(reason)), "expected guard block reasons: " + JSON.stringify(reasons));
      // A publication recovery/reconcile wake still makes no channel call.
      await host.control("POST", "/run", { id: "lulu-publication" });
      await delay(800);
      assert.equal(env.transport.calls.length, 2, "reconcile-only wake never resends the old attempt");

      // Same-fact rewritten candidate (same contentKey, new version/text) after
      // withdrawal: it cannot create a second placeholder or resend old content.
      const { LayerStore, ControlBook, OpeningBook } = await import("../../core/index.ts");
      {
        const store = LayerStore.open({
          file: info.file, scopeRef: info.scopeRef, bindingEpoch: info.bindingEpoch, create: false,
          now: () => now3 + 2_000, busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          const controls = new ControlBook(store, { now: () => now3 + 2_000 });
          const book = new OpeningBook({ store, now: () => now3 + 2_000, controls, rules: { timeZone: "Asia/Shanghai" } });
          const added = book.registerCandidate({
            contentEventId: "ce:T-crash-rewrite", version: "v2", origin: "owner_update", target: "T-crash",
            contentKey: "ck:T-crash:" + now3, classId: "owner_update", factual: false,
            validUntil: now3 + 30 * DAY, requiredGrants: [{ target: "T-crash", purpose: "opening" }],
            routeRef: ROUTE, title: "改写后的标题", body: "改写后的内容",
          });
          assert.equal(added.outcome, "applied", JSON.stringify(added));
        } finally { store.close(); }
      }
      env.model.plan.compareReply = { action: "say", candidateId: "none-eligible", text: "改写后的开场" };
      await host.control("POST", "/run", { id: "lulu-openings" });
      await delay(800);
      assert.equal(env.transport.calls.length, 2, "rewritten candidate after withdrawal sends nothing");
      assert.equal(withDb(info, (db) => Number(db.prepare(
        "SELECT count(*) AS n FROM publication_attempt_context WHERE target = 'T-crash'").get().n)), 1,
      "still exactly one attempt for T-crash (no second placeholder/resubmission)");
      state = await host.readState();
      const stillPending = state.queue.find((row) => row.id === pendingRow.id);
      assert.equal(stillPending.status, "pending", "the old withdrawn row stays frozen pending");

      // ---------------- STEP 4: restore the verified binding/route ----------------
      const now4 = T0 + 3 * DAY;
      await host.control("POST", "/set", { now: now4 });
      await host.patchDelivery({ to: OLD_TARGET, accountId: OLD_ACCOUNT });
      await policyAt(now4);
      await host.control("POST", "/run", { id: "lulu-publication" });
      await host.control("POST", "/run", { id: "lulu-openings" });
      await delay(800);
      assert.equal(env.transport.calls.length, 2,
        "restoring the original binding/route does not revive the revoked authorization; still zero new calls");
      assert.equal(env.transport.calls.filter((call) => call.to === OLD_TARGET).length, 2,
        "old channel cumulative stays exactly the two earlier accepted calls");
      assert.equal(env.transport.calls.filter((call) => call.to === NEW_TARGET).length, 0,
        "new channel cumulative stays zero");
      state = await host.readState();
      assert.equal(state.queue.find((row) => row.id === pendingRow.id).status, "pending",
        "revoked old content is never sent even after restoring the original route");
      assert.equal(state.notices.length, 1, "no transcript backfill for any reconciled attempt");
    } finally {
      await env?.cleanup();
      await rm(barrierDir, { recursive: true, force: true });
    }
  });
