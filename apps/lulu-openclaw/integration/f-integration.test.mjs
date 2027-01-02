// L10-0101-F step 3 adjacent integration E2 (synthetic only): the real plugin
// register entry, real Service, real W02 observation, real W03/W06/W12 books
// and real SQLite run in-process over a temporary store. Only the host model
// is scripted; no real model/API/network/WeChat/personal data is used.
//
// Cases:
//   - P04.a: restart keeps the confirmed/tentative interest, feedback, own
//     idea and controls; an explicit reset keeps only confirmed learning and
//     Lulu growth while holds/skips/cost persist and a pre-reset observation
//     generation cannot learn after the reset (X03 stale epoch/callback).
//   - P12.b/X16: whole-item forget on a shared message root refuses the
//     target immediately, an injected SQLite fault makes the real cleanup
//     surface unavailable/partial, restart resumes cleanup without reviving
//     the forgotten target, and the independent target/interest/host notes
//     survive. Old-backup restore is covered separately as E1.
//
// Opt-in: node --test apps/lulu-openclaw/integration/f-integration.test.mjs
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  T0, seedControlStore, startPluginHost,
} from "./fixture.mjs";
import { ControlBook, InterestBook, LayerStore } from "../core/index.ts";
import { ensureBudget, reserve, settle, start, usage } from "../core/budget/index.ts";

const DAY = 86_400_000;
const LIKE = "我一直喜欢摄影。";
const RUN = "我最近在了解跑步。";
const FEEDBACK = "内容不错，讲得清楚，上午别发，别太频繁，信息准确";
const JIA = "摄影器材周报以后请先说结论。";
const YI = "小说周报的写法我很喜欢。";
const BOTH = JIA + YI;
const FORGET = "忘记关于摄影器材周报的全部记录，包括我给过的表达反馈。";
const HOLD_TEXT = "以后别主动推摄影器材周报了，但这周还发";
const SKIP_TEXT = "这次先别发摄影器材周报";
const STALE_TEXT = "X03 stale observation after reset";

function rawDb(file, fn) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return fn(db);
  } finally { db.close(); }
}

function feedbackRows(db) {
  return db.all("SELECT target_id, axis, state FROM interest_feedback ORDER BY target_id, axis");
}
function currentFeedbackTargets(db) {
  return db.all("SELECT DISTINCT target_id FROM interest_feedback WHERE state = 'current' ORDER BY target_id")
    .map((row) => String(row.target_id));
}
function forgetRuns(db) {
  return db.all("SELECT kind, state FROM w12_cleanup_run WHERE kind = 'forget' ORDER BY requested_at");
}
function interestRows(db) {
  return db.all("SELECT t.label, s.state, s.confirmed FROM interest_state s JOIN interest_topic t ON t.topic_id = s.topic_id "
    + "WHERE s.subject = 'owner' ORDER BY t.label");
}

function layer10(extra = {}) {
  return {
    observation: true, learning: true, research: false, reflection: false, opening: false,
    store: { root: undefined, provision: true }, ...extra,
  };
}

test("E2 P04.a/X03 host: restart and explicit session reset keep only confirmed learning and Lulu growth; holds/skips/cost persist; stale pre-reset observation cannot learn",
  { timeout: 120_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-f-integration-p04a-"));
    let host;
    try {
      const seeded = seedControlStore({
        dir, now: T0, grants: [], watches: [
          { target: "watch_7", purpose: "opening", label: "摄影器材周报" },
          { target: "watch_8", purpose: "opening", label: "小说周报" },
        ],
      });
      const options = {
        dir,
        layer10: {
          observation: true, learning: true, research: false, reflection: false, opening: false,
          store: { root: seeded.layer10Root, provision: true },
        },
        publicSources: [],
        reflection: false, proactive: false,
      };
      host = await startPluginHost(options);
      await host.message(LIKE, [{ interests: [{ label: "摄影", signal: "explicit", quote: LIKE }] }]);
      await host.message(RUN, [{ interests: [{ label: "跑步", signal: "mention", quote: RUN }] }]);
      await host.message(FEEDBACK, [{
        feedback: [
          { target: "watch_7", axis: "content", value: "positive", quote: "内容不错" },
          { target: "watch_7", axis: "style", value: "positive", quote: "讲得清楚" },
          { target: "watch_7", axis: "timing", value: "negative", quote: "上午别发" },
          { target: "watch_7", axis: "frequency", value: "negative", quote: "别太频繁" },
          { target: "watch_7", axis: "accuracy", value: "positive", quote: "信息准确" },
        ],
      }]);
      await host.message(BOTH, [{
        feedback: [
          { target: "watch_7", axis: "style", value: "correction", quote: JIA },
          { target: "watch_8", axis: "style", value: "positive", quote: YI },
        ],
      }]);
      await host.message(HOLD_TEXT, [{
        controls: [
          { kind: "stop", target: "watch_7", purpose: "opening", quote: "以后别主动推摄影器材周报了" },
          { kind: "resume", target: "watch_7", purpose: "opening", quote: "但这周还发" },
        ],
      }]);
      let db = await host.db();
      assert.deepEqual(interestRows(db).map((row) => [row.label, row.confirmed, row.state]),
        [["摄影", 1, "active"], ["跑步", 0, "tentative"]], "explicit interest confirmed, mention tentative");
      assert.equal(db.count("interest_feedback", "WHERE state = 'current'"), 7, "five axes plus two style feedback rows are current");
      const holdsBefore = db.count("hold", "WHERE state = 'active'");
      let skipsBefore = 0;
      assert.ok(holdsBefore >= 1, "conflicting stop/resume produced a protective hold");
      db.close();

      // Add one Lulu own idea and one real W04 cost row to the same store
      // through their real APIs (synthetic fixture data, not a product entry).
      // Main's monotonic budget clock means manual work continues at the host's
      // current logical time rather than rolling back to T0.
      const manualNow = host.now;
      await host.close();
      host = undefined;
      {
        const store = LayerStore.open({
          file: seeded.file, scopeRef: seeded.scopeRef, bindingEpoch: seeded.bindingEpoch,
          create: false, now: () => manualNow, busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          const interests = new InterestBook(store, { now: () => manualNow, timeZone: "Asia/Shanghai" });
          const idea = interests.recordOwnIdea({
            label: "天文", origin: "lulu.curiosity", novelty: 0.9,
            support: ["growth-root"], expiresAt: T0 + 20 * DAY,
          });
          assert.equal(idea.outcome, "applied", JSON.stringify(idea));
          const controls = new ControlBook(store, { now: () => manualNow });
          assert.equal(controls.registerContent({
            target: "watch_7", purpose: "opening", contentKey: "ck:p04a", contentEventId: "ce:p04a",
          }).result, "applied", "one current content instance exists for a real skip_once control");
          const skipped = controls.observe({
            sourceNamespace: "pet", sourceMessageId: "seed-skip:p04a", contentFingerprint: "fp:skip:p04a",
            receivedAt: manualNow, text: SKIP_TEXT, incidentId: "seed-skip:p04a", contentKey: "ck:p04a",
            controls: [{ kind: "skip_once", target: "watch_7", purpose: "opening", quote: SKIP_TEXT }],
            catalog: { targets: [{ id: "watch_7" }, { id: "watch_8" }], globalTargets: ["*"], newSlots: [] },
          });
          assert.equal(skipped.outcome, "applied", JSON.stringify(skipped));
          assert.equal(skipped.results[0].result, "applied", "the real W03 skip_once control records one current-content skip");
          const step = { jobId: "p04a-cost", stepId: "plan", meter: "opening_model" };
          store.transaction((tx) => {
            ensureBudget(tx, { timeZone: "Asia/Shanghai" });
            const reserved = reserve(tx, { ...step, count: 1, kind: "model" });
            assert.equal(reserved.outcome, "applied", JSON.stringify(reserved));
            assert.equal(start(tx, step).outcome, "applied");
            const settled = settle(tx, {
              ...step, outcome: "accepted", provider: "fixture", model: "fixture", costUsd: "0",
            });
            assert.equal(settled.outcome, "applied", JSON.stringify(settled));
            assert.equal(usage(tx).byMeter.opening_model.used, 1);
          });
        } finally { store.close(); }
      }

      // Restart the real host on the same store: valid learning/controls/cost
      // survive the process boundary.
      host = await startPluginHost(options);
      host.setNow(manualNow);
      db = await host.db();
      assert.deepEqual(interestRows(db).map((row) => [row.label, row.confirmed, row.state]),
        [["摄影", 1, "active"], ["跑步", 0, "tentative"]], "restart kept confirmed and tentative interests");
      assert.equal(db.count("interest_feedback", "WHERE state = 'current'"), 7, "restart kept feedback");
      assert.equal(db.count("lulu_idea", "WHERE state = 'active'"), 1, "restart kept Lulu growth");
      assert.equal(db.count("control_grant", "WHERE state = 'active'"), 0, "no positive grant was seeded");
      assert.equal(db.count("control_subscription", "WHERE state = 'active'"), 2, "both watches remain active after restart");
      assert.equal(db.count("hold", "WHERE state = 'active'"), holdsBefore);
      skipsBefore = db.count("control_skip", "WHERE state = 'active'");
      assert.equal(skipsBefore, 1, "the skip-once control persisted through restart");
      assert.equal(db.count("budget_entry", "WHERE job_id = 'p04a-cost' AND state = 'settled'"), 1,
        "real cost row persisted through restart");
      const epochBefore = String(db.row("SELECT session_epoch FROM scope_state WHERE id = 1").session_epoch);
      db.close();

      // Stage an observation generation under the old session but do not let
      // it run; then reset the session. The old batch must not learn anything.
      host.plan.layer10Items = [{
        feedback: [{ target: "watch_8", axis: "style", value: "positive", quote: STALE_TEXT }],
      }];
      const staleCtx = host.admit(STALE_TEXT, "run-stale", "msg-stale");
      host.fire("agent_end", { success: true, messages: [{ role: "assistant", stopReason: "stop" }] }, {
        ...staleCtx, completedTurn: { sessionId: staleCtx.sessionId, entryId: "entry-run-stale" },
      });
      host.advance(2_500);
      // The real host reset hook (registered in index.ts) invokes Service.reset.
      host.fire("before_reset", {}, { sessionKey: host.pluginConfig.sessionKey });
      await host.dueObservationJobs();
      host.plan.layer10Items = undefined;
      db = await host.db();
      const epochAfter = String(db.row("SELECT session_epoch FROM scope_state WHERE id = 1").session_epoch);
      assert.notEqual(epochAfter, epochBefore, "the reset advanced the session generation");
      assert.equal(db.count("interest_feedback", "WHERE state = 'current'"),
        0, "the reset kept no raw feedback; the stale pre-reset batch added none");
      assert.deepEqual(interestRows(db).map((row) => [row.label, row.confirmed, row.state]),
        [["摄影", 1, "active"], ["跑步", 0, "archived"]],
        "reset keeps only the confirmed interest and archives the unconfirmed guess");
      assert.equal(db.count("lulu_idea", "WHERE state = 'active'"), 1, "reset keeps Lulu growth");
      assert.equal(db.count("control_grant", "WHERE state = 'active'"), 0);
      assert.equal(db.count("control_subscription", "WHERE state = 'active'"), 0, "positive watches/subscriptions are stopped");
      assert.equal(db.count("hold", "WHERE state = 'active'"), holdsBefore, "protective holds survive reset");
      assert.equal(db.count("control_skip", "WHERE state = 'active'"), skipsBefore, "skip-once survives reset");
      assert.equal(db.count("budget_entry", "WHERE job_id = 'p04a-cost' AND state = 'settled'"), 1, "cost survives reset");
      const stale = db.row("SELECT status, failure_reason FROM inbound_event ORDER BY input_seq DESC LIMIT 1");
      assert.ok(stale, "the stale inbound event exists");
      assert.equal(String(stale.status), "unverified", "the old-session input is protected, never applied");
      db.close();

      // Whitelist view from the real W06 API: reset mode returns confirmed
      // interests and Lulu growth only; feedback is gone.
      {
        const store = LayerStore.open({
          file: seeded.file, scopeRef: seeded.scopeRef, bindingEpoch: seeded.bindingEpoch,
          create: false, now: () => manualNow, busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          const interests = new InterestBook(store, { now: () => manualNow, timeZone: "Asia/Shanghai" });
          const resetView = interests.readPersonalization({ mode: "reset" });
          assert.deepEqual(resetView.categories, ["confirmed_interests", "lulu_growth"]);
          assert.deepEqual(resetView.interests.map((item) => item.label), ["摄影"]);
          assert.equal(resetView.interests.every((item) => item.confirmed === true), true);
          assert.deepEqual(resetView.luluGrowth.map((item) => item.label), ["天文"]);
          assert.deepEqual(resetView.feedback, [], "reset whitelist has no raw feedback");
          const live = interests.readPersonalization();
          assert.deepEqual(live.feedback, [], "invalidated feedback is not readable after reset");
        } finally { store.close(); }
      }
      t.diagnostic("E2 P04.a/X03: restart kept learning/growth/holds/skips/cost; reset kept only confirmed learning and Lulu growth; stale old-epoch observation never learned");
    } finally {
      try { await host?.close(); } catch { /* closed */ }
      await rm(dir, { recursive: true, force: true });
    }
  });

test("E2 P12.b/X16 host: shared-root whole-item forget refuses immediately; interrupted cleanup is unavailable/partial; restart resumes without reviving; independent target/interest/notes survive",
  { timeout: 120_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-f-integration-p12b-"));
    let host;
    try {
      const seeded = seedControlStore({
        dir, now: T0, grants: [], watches: [
          { target: "watch_7", purpose: "opening", label: "摄影器材周报" },
          { target: "watch_8", purpose: "opening", label: "小说周报" },
        ],
      });
      const options = {
        dir,
        layer10: {
          observation: true, learning: true, research: false, reflection: false, opening: false,
          store: { root: seeded.layer10Root, provision: true },
        },
        publicSources: [],
        reflection: false, proactive: false,
      };
      const note = join(dir, "host-notes.txt");
      await writeFile(note, "HOST-NOTE-SURVIVES-F\n", { mode: 0o600 });
      host = await startPluginHost(options);
      await host.message(LIKE, [{ interests: [{ label: "摄影", signal: "explicit", quote: LIKE }] }]);
      await host.message(BOTH, [{
        feedback: [
          { target: "watch_7", axis: "style", value: "correction", quote: JIA },
          { target: "watch_8", axis: "style", value: "positive", quote: YI },
        ],
      }]);
      let db = await host.db();
      assert.deepEqual(currentFeedbackTargets(db), ["watch_7", "watch_8"]);
      assert.equal(db.all("SELECT count(DISTINCT root_id) AS n FROM interest_feedback")[0].n, 1,
        "both feedback rows share one message root");
      const keepEvidence = db.row(
        "SELECT evidence_id FROM interest_feedback WHERE target_id = 'watch_8' AND state = 'current' LIMIT 1").evidence_id;
      db.close();

      // Inject a real SQLite fault into the physical delete of the forgotten
      // target's feedback row. The immediate refusal has already committed;
      // the cleanup must surface unavailable instead of reporting success.
      rawDb(seeded.file, (raw) => raw.exec(
        "CREATE TRIGGER f_interrupt BEFORE DELETE ON interest_feedback WHEN old.target_id = 'watch_7' "
        + "BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END;"));

      const beforeForget = host.logs.length;
      await host.message(FORGET, [{
        controls: [{ kind: "forget", target: "watch_7", purpose: "all", quote: FORGET }],
      }]);
      const forgetLogs = host.logs.slice(beforeForget);
      assert.ok(forgetLogs.includes("lulu:layer10-cleanup-unavailable"),
        "the interrupted real cleanup was surfaced, not swallowed: " + JSON.stringify(forgetLogs.slice(-20)));
      db = await host.db();
      assert.deepEqual(currentFeedbackTargets(db), ["watch_8"], "甲 feedback is refused immediately; only乙 remains readable");
      assert.equal(db.all("SELECT state FROM interest_feedback WHERE target_id = 'watch_7'")
        .some((row) => row.state === "current"), false, "no current甲 feedback remains while cleanup is interrupted");
      const runsDuring = forgetRuns(db);
      assert.ok(runsDuring.length >= 1, "the applied forget created a real W12 run");
      assert.ok(runsDuring.every((run) => run.state === "clearing" || run.state === "partial"),
        "an interrupted cleanup never reports complete: " + JSON.stringify(runsDuring));
      assert.equal(db.row("SELECT state FROM evidence_use WHERE id = ?", keepEvidence).state, "current",
        "乙's current evidence survives the interrupted cleanup");
      assert.deepEqual(db.all("SELECT label FROM interest_topic WHERE subject = 'owner'").map((row) => row.label), ["摄影"],
        "the independent interest survives");
      assert.equal(await readFile(note, "utf8"), "HOST-NOTE-SURVIVES-F\n", "host notes remain host-controlled");
      db.close();

      // Remove the fault and restart the real host: startup maintenance
      // resumes the restartable forget cleanup; the forgotten target stays
      // refused and independent data remains.
      rawDb(seeded.file, (raw) => raw.exec("DROP TRIGGER f_interrupt"));
      await host.close();
      host = await startPluginHost(options);
      await new Promise((resolve) => setTimeout(resolve, 20));
      db = await host.db();
      assert.deepEqual(currentFeedbackTargets(db), ["watch_8"], "restart never revives the forgotten target");
      assert.equal(db.count("interest_feedback", "WHERE target_id = 'watch_7'"), 0,
        "the resumed cleanup physically removed甲's feedback row");
      const runsAfter = forgetRuns(db);
      assert.ok(runsAfter.length >= 1);
      assert.ok(runsAfter.every((run) => run.state === "partial" || run.state === "cleared" || run.state === "done" || run.state === "complete"),
        "the resumed run completed locally: " + JSON.stringify(runsAfter));
      assert.ok(runsAfter.some((run) => run.state === "partial"),
        "unverified external copies keep the run partial: " + JSON.stringify(runsAfter));
      assert.ok(db.all("SELECT category, state FROM w12_cleanup_copy ORDER BY category")
        .some((row) => row.category === "host_notes" && row.state === "not_managed"),
      "host notes are recorded as not managed, not silently deleted");
      assert.equal(db.row("SELECT state FROM evidence_use WHERE id = ?", keepEvidence).state, "current",
        "乙's evidence remains current after resume");
      assert.deepEqual(db.all("SELECT label FROM interest_topic WHERE subject = 'owner'").map((row) => row.label), ["摄影"]);
      db.close();

      // Periodic cleanup is idempotent: running the real cleanup job again
      // changes nothing and never brings甲 back.
      await host.runJob("lulu-cleanup");
      db = await host.db();
      assert.deepEqual(currentFeedbackTargets(db), ["watch_8"]);
      assert.equal(db.count("interest_feedback", "WHERE target_id = 'watch_7'"), 0);
      assert.ok(forgetRuns(db).every((run) => run.state === "partial"), "periodic cleanup keeps the partial copy state");
      assert.equal(await readFile(note, "utf8"), "HOST-NOTE-SURVIVES-F\n");
      db.close();
      t.diagnostic("E2 P12.b/X16: immediate refusal, injected cleanup fault surfaced, restart resumed cleanup locally partial, independent target/interest/notes preserved, periodic cleanup idempotent");
    } finally {
      try { await host?.close(); } catch { /* closed */ }
      await rm(dir, { recursive: true, force: true });
    }
  });
