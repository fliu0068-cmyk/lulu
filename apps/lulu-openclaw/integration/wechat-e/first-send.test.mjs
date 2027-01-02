// E2 E: first send through the real Lulu plugin/publication path, the locked
// OpenClaw 2026.12.23 durable queue and the synthetic Weixin channel to a
// loopback fake transport. Gate + barrier let the harness inspect state
// between the durable enqueue and the pre-transport check. Synthetic only.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  bootE, runOpenings, startOpenings, waitFile, touchFile, clearBarrier,
  seedOpening, T0, DAY, OLD_TARGET, OLD_ACCOUNT, ROUTE,
} from "./support.mjs";
import {
  waitUntil, initialPolicy, openLuluDb, NEW_ACCOUNT, CHANNEL, SESSION_KEY,
} from "./host.mjs";
import { createHash } from "node:crypto";

const patchedCli = process.env.LULU_E_PATCHED_CLI;
const skip = patchedCli ? false : "set LULU_E_PATCHED_CLI to the isolated E-patched openclaw.mjs";

test("E2 first send: durable enqueue -> barrier -> guard revalidation -> exactly one fake-transport call",
  { skip, timeout: 240_000 }, async () => {
    const barrierDir = await mkdtemp(join(tmpdir(), "lulu-e-barrier-"));
    let env;
    try {
      env = await bootE({
        cli: patchedCli, gate: true, external: true, barrierDir,
        seed: async (info) => {
          const candidateId = await seedOpening(info, "T-valid-1");
          return { candidateId };
        },
      });
      await env.host.control("POST", "/set", { now: T0 });
      env.model.plan.compareReply = { action: "say", candidateId: env.seeded.candidateId, text: "有效的开场" };
      await clearBarrier(barrierDir);
      const run = startOpenings(env.host);
      await waitFile(join(barrierDir, "entered"));
      // The host durable queue entry exists and no transport call happened yet.
      let state = await env.host.readState();
      assert.equal(state.queue.length, 1, "one durable queue row enqueued before the transport gate");
      assert.equal(env.transport.calls.length, 0, "no channel transport before the Lulu gate ran");
      await touchFile(join(barrierDir, "release"));
      await run;
      await waitUntil(() => env.transport.calls.length === 1, "first transport call");
      state = await env.host.readState();
      assert.equal(env.transport.calls.length, 1, "exactly one channel call");
      assert.equal(env.transport.calls[0].to, OLD_TARGET);
      assert.equal(env.transport.calls[0].accountId, OLD_ACCOUNT);
      assert.equal(env.transport.calls[0].text, "有效的开场");
      assert.equal(state.queue[0].status, "completed");
      assert.match(state.queue[0].id, /^plugin-notice:lulu:lulu-opening:[0-9a-f]{64}$/u);
      assert.equal(state.notices.length, 1, "the native transcript mirror was appended once");

      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(env.host.info.file, { readOnly: true });
      try {
        const row = db.prepare(
          "SELECT c.guard_handoff, c.guard_state, c.delivery_claim_state, c.delivery_claim_id, c.external_decision, m.delivery_requested, m.external_requested FROM publication_attempt_context c JOIN publication_attempt_meta m ON m.attempt_id = c.attempt_id",
        ).get();
        assert.ok(row, "one publication attempt context");
        assert.equal(String(row.guard_handoff), "handed", "guard state persisted across the host call");
        assert.equal(String(row.external_decision), "sync");
        assert.equal(Number(row.delivery_requested), 1);
        assert.equal(Number(row.external_requested), 1);
        assert.equal(String(row.delivery_claim_state), "used", "the pre-delivery claim was finished after the receipt");
        assert.ok(String(row.guard_state).length > 0, "guard state column persisted");
      } finally { db.close(); }
    } finally {
      await env?.cleanup();
      await rm(barrierDir, { recursive: true, force: true });
    }
  });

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

test("E2 first send: withdrawal/rebind/route/expiry/mute/session/pending/auth-loss/unknown between enqueue and transport all block with zero channel calls",
  { skip, timeout: 600_000 }, async () => {
    const barrierDir = await mkdtemp(join(tmpdir(), "lulu-e-barrier-"));
    const targets = [
      "T-withdraw", "T-rebind", "T-route", "T-expiry", "T-mute",
      "T-pending", "T-authloss", "T-unknown",
    ];
    const afterNow = T0 + 8 * DAY;
    const sessionNow = T0 + 9 * DAY;
    let env;
    try {
      env = await bootE({
        cli: patchedCli, gate: true, external: true, barrierDir,
        seed: async (info) => {
          const candidates = {};
          for (const [index, target] of targets.entries()) {
            const now = T0 + index * DAY;
            candidates[target] = await seedOpening(info, target, { now });
          }
          candidates["T-after-blocks"] = await seedOpening(info, "T-after-blocks", { now: afterNow });
          candidates["T-session"] = await seedOpening(info, "T-session", { now: sessionNow });
          return { candidates };
        },
      });
      const host = env.host;
      const info = host.info;
      const policy = (now, patch = {}) => host.control("POST", "/channel-policy", {
        ...initialPolicy(info), observedAt: now, petObservedAt: now, ...patch,
      });
      for (const [index, target] of targets.entries()) {
        const now = T0 + index * DAY;
        await host.control("POST", "/set", { now });
        await policy(now);
        env.model.plan.compareReply = {
          action: "say", candidateId: env.seeded.candidates[target], text: "变更测试 " + target,
        };
        await clearBarrier(barrierDir);
        const before = env.transport.calls.length;
        const run = startOpenings(host);
        await waitFile(join(barrierDir, "entered"));
        // Locate the exact attempt that is waiting at the transport gate.
        const attemptId = withDb(info, (db) => db.prepare(
          "SELECT attempt_id FROM publication_attempt_context WHERE target = ?",
        ).get(target).attempt_id);
        assert.ok(attemptId, "attempt exists before transport: " + target);
        assert.equal(withDb(info, (db) => String(db.prepare(
          "SELECT guard_handoff FROM publication_attempt_context WHERE attempt_id = ?",
        ).get(attemptId).guard_handoff)), "handed", "guard handed before the transport gate");

        let restore = () => {};
        if (target === "T-withdraw") {
          withDb(info, (db) => db.prepare(
            "UPDATE opening_invitation SET response_state = 'withdrawn', ineligible_reason = 'withdrawn' WHERE attempt_id = ?",
          ).run(attemptId));
        } else if (target === "T-rebind") {
          await policy(now, {
            bindingEpoch: info.bindingEpoch + ".r2", accountId: NEW_ACCOUNT,
            channelBindingRef: bindingRef(NEW_ACCOUNT),
          });
        } else if (target === "T-route") {
          await policy(now, { routeRef: "route-weixin-2", routeRevision: "rev-2" });
        } else if (target === "T-expiry") {
          const old = withDb(info, (db) => {
            const row = db.prepare("SELECT expires_at FROM opening_proposal WHERE content_event_id = ?")
              .get("ce:" + target + ":" + now);
            db.prepare("UPDATE opening_proposal SET expires_at = ? WHERE content_event_id = ?")
              .run(now - 1, "ce:" + target + ":" + now);
            return row.expires_at;
          });
          restore = () => withDb(info, (db) => db.prepare(
            "UPDATE opening_proposal SET expires_at = ? WHERE content_event_id = ?",
          ).run(old, "ce:" + target + ":" + now));
        } else if (target === "T-mute") {
          await policy(now, { muted: true });
        } else if (target === "T-pending") {
          withDb(info, (db) => {
            const state = db.prepare("SELECT input_seq, session_epoch FROM scope_state WHERE id = 1").get();
            db.prepare(`INSERT INTO inbound_event
              (id, source_namespace, source_message_id, content_fingerprint, received_at, input_seq,
               session_epoch, status, failure_reason, host_locator, revision, created_at, updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
              "pending-e-" + index, "synthetic", "msg-" + index, "fp-" + index, now, Number(state.input_seq) + 1,
              String(state.session_epoch), "unverified", "synthetic_unverified", null, 1, now, now,
            );
          });
          restore = () => withDb(info, (db) => db.prepare(
            "DELETE FROM inbound_event WHERE id = ?",
          ).run("pending-e-" + index));
        } else if (target === "T-authloss") {
          await policy(now, { permission: "revoked" });
        } else if (target === "T-unknown") {
          await policy(now, { availability: "unknown" });
        }
        await touchFile(join(barrierDir, "release"));
        await run;
        await new Promise((done) => setTimeout(done, 400));
        assert.equal(env.transport.calls.length, before, target + ": zero channel calls after the change");
        const guard = withDb(info, (db) => db.prepare(
          "SELECT guard_handoff, guard_state, guard_record_json FROM publication_attempt_context WHERE attempt_id = ?",
        ).get(attemptId));
        assert.equal(String(guard.guard_handoff), "handed", target + ": guard handed remains frozen");
        const reasons = JSON.parse(String(guard.guard_record_json)).reasons ?? [];
        assert.ok(reasons.length > 0, target + ": guard recorded blocking reasons");
        const expected = {
          "T-withdraw": "content-withdrawn",
          "T-rebind": "binding-changed",
          "T-route": "route-changed",
          "T-expiry": "expired",
          "T-mute": "muted",
          "T-pending": "pending-unverified-input",
          "T-authloss": "authorization-not-permitted",
          "T-unknown": "authorization-not-permitted",
        }[target];
        assert.ok(reasons.includes(expected), target + ": expected guard reason " + expected + " in " + JSON.stringify(reasons));
        await restore();
      }
      // Restore the synthetic policy to valid and prove a later fresh attempt
      // still sends once (the blocked attempts never resend).
      await host.control("POST", "/set", { now: afterNow });
      await policy(afterNow);
      env.model.plan.compareReply = {
        action: "say", candidateId: env.seeded.candidates["T-after-blocks"], text: "阻断后的新开场",
      };
      await clearBarrier(barrierDir);
      const before = env.transport.calls.length;
      const run = startOpenings(host);
      await waitFile(join(barrierDir, "entered"));
      await touchFile(join(barrierDir, "release"));
      await run;
      await waitUntil(() => env.transport.calls.length === before + 1, "fresh attempt after blocks");
      assert.equal(env.transport.calls.length, before + 1, "only the fresh valid attempt was sent");
      assert.equal(env.transport.calls.at(-1).text, "阻断后的新开场");

      // Last: a real host session reset rotates the session generation. The
      // guard's last-moment read sees it and blocks the old queued attempt.
      await host.control("POST", "/set", { now: sessionNow });
      await policy(sessionNow);
      env.model.plan.compareReply = {
        action: "say", candidateId: env.seeded.candidates["T-session"], text: "变更测试 T-session",
      };
      await clearBarrier(barrierDir);
      const beforeSession = env.transport.calls.length;
      const sessionRun = startOpenings(host);
      await waitFile(join(barrierDir, "entered"));
      const sessionAttempt = withDb(info, (db) => db.prepare(
        "SELECT attempt_id FROM publication_attempt_context WHERE target = ?",
      ).get("T-session").attempt_id);
      const reset = await host.rpc("sessions.reset", { key: SESSION_KEY, reason: "new" });
      assert.equal(reset.ok, true, "host session reset succeeded: " + JSON.stringify(reset));
      await touchFile(join(barrierDir, "release"));
      await sessionRun;
      await new Promise((done) => setTimeout(done, 400));
      assert.equal(env.transport.calls.length, beforeSession, "session change: zero channel calls");
      const sessionGuard = JSON.parse(String(withDb(info, (db) => db.prepare(
        "SELECT guard_record_json FROM publication_attempt_context WHERE attempt_id = ?",
      ).get(sessionAttempt)).guard_record_json));
      assert.ok((sessionGuard.reasons ?? []).includes("session-changed"),
        "session change produced the guard reason: " + JSON.stringify(sessionGuard.reasons));
    } finally {
      await env?.cleanup();
      await rm(barrierDir, { recursive: true, force: true });
    }
  });

test("E2 X13/J3 two same-text openings use distinct attempt keys/queue ids and two channel calls; no id is returned by the host",
  { skip, timeout: 300_000 }, async () => {
    const barrierDir = await mkdtemp(join(tmpdir(), "lulu-e-barrier-"));
    let env;
    try {
      env = await bootE({
        cli: patchedCli, gate: true, external: true, barrierDir,
        seed: async (info) => ({
          first: await seedOpening(info, "T-same-1", { now: T0 }),
          second: await seedOpening(info, "T-same-2", { now: T0 }),
        }),
      });
      const host = env.host;
      const info = host.info;
      await host.control("POST", "/set", { now: T0 });
      await host.control("POST", "/channel-policy", {
        ...initialPolicy(info), observedAt: T0, petObservedAt: T0,
      });
      for (const [index, candidateId] of [env.seeded.first, env.seeded.second].entries()) {
        const now = T0 + index * DAY;
        await host.control("POST", "/set", { now });
        await host.control("POST", "/channel-policy", {
          ...initialPolicy(info), observedAt: now, petObservedAt: now,
        });
        env.model.plan.compareReply = { action: "say", candidateId, text: "同一句开场" };
        await clearBarrier(barrierDir);
        const before = env.transport.calls.length;
        const run = startOpenings(host);
        await waitFile(join(barrierDir, "entered"));
        await touchFile(join(barrierDir, "release"));
        await run;
        await waitUntil(() => env.transport.calls.length === before + 1, "same-text call");
      }
      assert.equal(env.transport.calls.length, 2, "two identical texts are two calls");
      assert.equal(env.transport.calls[0].text, "同一句开场");
      assert.equal(env.transport.calls[1].text, "同一句开场");
      assert.equal(env.transport.calls[0].to, OLD_TARGET);
      assert.equal(env.transport.calls[1].to, OLD_TARGET);
      const state = await host.readState();
      assert.equal(state.queue.length, 2);
      assert.notEqual(state.queue[0].id, state.queue[1].id, "distinct queue items for distinct attempt keys");
      assert.equal(state.notices.length, 2, "two transcript mirrors");
      const rows = state.queue.map((row) => row.id).toSorted();
      assert.match(rows[0], /^plugin-notice:lulu:lulu-opening:[0-9a-f]{64}$/u);
      assert.match(rows[1], /^plugin-notice:lulu:lulu-opening:[0-9a-f]{64}$/u);
      assert.notEqual(rows[0], rows[1]);
    } finally {
      await env?.cleanup();
      await rm(barrierDir, { recursive: true, force: true });
    }
  });

test("E2 default production wiring keeps external WeChat delivery closed and publishes only the main-session opening",
  { timeout: 240_000 }, async () => {
    let env;
    try {
      env = await bootE({
        external: false, policy: false,
        seed: async (info) => ({ candidateId: await seedOpening(info, "T-closed", { now: T0, routeRef: null }) }),
      });
      const host = env.host;
      const info = host.info;
      await host.control("POST", "/set", { now: T0 });
      env.model.plan.compareReply = { action: "say", candidateId: env.seeded.candidateId, text: "关闭外发开场" };
      const before = host.log().length;
      await host.control("POST", "/run", { id: "lulu-openings" });
      const segment = host.log().slice(before);
      assert.ok(segment.includes("lulu:openings-say"), segment);
      assert.ok(segment.includes("lulu:publication-published"), segment);
      assert.equal(env.transport.calls.length, 0, "production default never calls the channel");
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(info.file, { readOnly: true });
      try {
        const row = db.prepare(
          "SELECT c.external_decision, c.guard_handoff, m.delivery_requested, m.external_requested FROM publication_attempt_context c JOIN publication_attempt_meta m ON m.attempt_id = c.attempt_id",
        ).get();
        assert.equal(String(row.external_decision), "not_requested");
        assert.equal(row.guard_handoff, null, "no external guard handoff without an external request");
        assert.equal(Number(row.delivery_requested), 0);
        assert.equal(Number(row.external_requested), 0);
      } finally { db.close(); }
    } finally {
      await env?.cleanup();
    }
  });
