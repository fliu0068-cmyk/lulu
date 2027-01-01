// L10-0101-F step 3 / W13 E1 complement (synthetic only): temporary SQLite,
// fixed clock, no host/model/network/WeChat/personal data. The real host has
// no restore/backup entry, so the J2/P10.c/P12.b "old backup restored with
// missing/complete increments after a whole-item shared-root forget" variant
// is proven here with the real W06/W01/W04/W12 APIs. This is E1, NOT E2.
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ControlBook, InterestBook, LayerStore } from "../core/index.ts";
import { ensureBudget, reserve, settle, start, usage } from "../core/budget/index.ts";
import {
  journalBudgetUsage, latestIncrementSeq, markBackupCheckpoint, requestForget,
  restoreBackup, runCleanup, runExpiryCleanup,
} from "../src/migration/index.ts";

const HOUR = 3_600_000;
const DAY = 86_400_000;
const T0 = Date.parse("2027-01-04T02:00:00Z"); // day1 10:00 Asia/Shanghai
const DAY1 = "2027-01-04";
const DAY2 = "2027-01-05";
const LIKE = "我一直喜欢摄影。";
const RUN = "我最近在了解跑步。";
const JIA = "摄影器材周报以后请先说结论。";
const YI = "小说周报的写法我很喜欢。";
const BOTH = JIA + YI;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const scopeRef = "scope-f-journeys";
const bindingEpoch = "binding-f-journeys";

function count(db: DatabaseSync, table: string, where = "1 = 1", params: (string | number)[] = []): number {
  const exists = db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type='table' AND name=?").get(table);
  if (!exists) return 0;
  return Number((db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get(...params) as { n: number }).n);
}

function observe(store: LayerStore, book: InterestBook, at: number, input: {
  id: string; text: string; interests?: readonly Record<string, unknown>[]; feedback?: readonly Record<string, unknown>[];
}) {
  const registered = store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: input.id,
    contentFingerprint: sha(input.text), receivedAt: at,
  });
  assert.ok(registered.event, "inbound event registered");
  let event = registered.event;
  if (event.status === "registered") {
    const ready = store.setInboundStatus(event.id, event.revision, "ready");
    assert.ok(ready.event, "inbound event ready");
    event = ready.event;
  }
  let result: ReturnType<InterestBook["ingest"]> | undefined;
  const committed = store.commitObservation({
    incidentId: "incident." + input.id, inboundIds: [event.id],
    apply: (tx) => {
      result = book.ingest(tx, {
        incidentId: "incident." + input.id, eventId: event.id, text: input.text,
        interests: (input.interests ?? []) as never,
        feedback: (input.feedback ?? []) as never,
      });
    },
  });
  assert.equal(committed.outcome, "applied");
  return { eventId: event.id, result: result! };
}

test("E1 J2/P10.c/P12.b: whole-item shared-root forget refuses immediately; interrupted cleanup stays partial; old backup with missing/complete increments cannot revive the forgotten target or reverse day-2 usage",
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lulu-f-journeys-e1-"));
    t.after(() => { rmSync(dir, { recursive: true, force: true }); });
    const file = join(dir, "live.sqlite");
    const journal = join(dir, "increments.sqlite");
    const backup = join(dir, "backup.sqlite");
    const clock = { at: T0 };
    const store = LayerStore.open({
      file, scopeRef, bindingEpoch, sessionEpoch: "s1", timeZone: "Asia/Shanghai", create: true, now: () => clock.at,
    });
    t.after(() => { try { store.close(); } catch { /* closed */ } });
    const book = new InterestBook(store, { now: () => clock.at, timeZone: "Asia/Shanghai" });
    const controls = new ControlBook(store, { now: () => clock.at });

    const like = observe(store, book, clock.at, {
      id: "f-like", text: LIKE,
      interests: [{ label: "摄影", signal: "explicit", quote: LIKE }],
    });
    assert.equal(like.result.interests[0]?.outcome, "applied");
    const run = observe(store, book, clock.at, {
      id: "f-run", text: RUN,
      interests: [{ label: "跑步", signal: "mention", quote: RUN }],
    });
    assert.equal(run.result.interests[0]?.outcome, "applied");
    const both = observe(store, book, clock.at, {
      id: "f-both", text: BOTH,
      feedback: [
        { target: "watch_7", axis: "style", value: "correction", quote: JIA },
        { target: "watch_8", axis: "style", value: "positive", quote: YI },
      ],
    });
    assert.equal(both.result.feedback[0]?.outcome, "applied");
    assert.equal(both.result.feedback[1]?.outcome, "applied");
    assert.deepEqual(book.feedbackSummary().map((row) => row.targetId).sort(), ["watch_7", "watch_8"]);
    const jiaEvidenceId = both.result.feedback[0]!.evidenceId!;
    const yiEvidenceId = both.result.feedback[1]!.evidenceId!;
    assert.ok(jiaEvidenceId && yiEvidenceId);
    const jiaRevision = Number((store.db.prepare("SELECT revision FROM evidence_use WHERE id = ?").get(jiaEvidenceId) as { revision: number }).revision);
    store.transaction((tx) => {
      const added = tx.addDerived({
        type: "summary.v1", id: "f-h", payload: { marker: "F-E1-H-DERIVED" },
        groups: [[{ kind: "evidence", id: jiaEvidenceId, revision: jiaRevision }]],
      });
      assert.equal(added.outcome, "applied", JSON.stringify(added));
      const z = tx.recordContribution({
        rootType: "inbound", rootId: "f-z-root", rootVersion: "1", purpose: "learning",
        subjectId: "owner", factId: "f-z", signal: "explicit", excerpt: "F-E1-Z", occurredAt: T0, expiresAt: T0 + 30 * DAY,
      });
      assert.equal(z.outcome, "applied");
      assert.ok(z.evidence);
      const zDerived = tx.addDerived({
        type: "summary.v1", id: "f-z", payload: { marker: "F-E1-Z-DERIVED" },
        groups: [[{ kind: "evidence", id: z.evidence.id, revision: z.evidence.revision }]],
      });
      assert.equal(zDerived.outcome, "applied", JSON.stringify(zDerived));
    });
    assert.equal(store.currentDerived("f-h")?.id, "f-h");
    const growth = book.recordOwnIdea({
      label: "天文", origin: "lulu.curiosity", novelty: 0.9,
      support: ["growth-root"], expiresAt: T0 + 30 * DAY,
    });
    assert.equal(growth.outcome, "applied");
    assert.equal(controls.grant({
      target: "watch_7", purpose: "opening",
      evidence: { eventId: "root-f-both", quote: "关注 watch_7" }, ownerText: "关注 watch_7",
      expiresAt: T0 + 30 * DAY,
    }).result, "applied");
    store.transaction((tx) => { ensureBudget(tx, { timeZone: "Asia/Shanghai" }); });

    // Old snapshot: shared feedback root (甲/乙), interests, own idea, grant,
    // derived h/z, before the forgotten target and before day-1's last read.
    clock.at = T0 + 14 * HOUR - 1_000; // day 1 23:59:59
    assert.equal(markBackupCheckpoint(store, journal, clock.at), 0);
    copyFileSync(file, backup);
    chmodSync(backup, 0o600);

    // Last external read of day 1 reserved at 23:59:59 and settled after
    // midnight: settlement stays on day 1; day 2 is untouched.
    const readStep = { jobId: "job:f-last-read", stepId: "read", meter: "external_read" as const };
    store.transaction((tx) => {
      const reserved = reserve(tx, { ...readStep, count: 1, kind: "read" });
      assert.equal(reserved.outcome, "applied");
      assert.equal(start(tx, readStep).outcome, "applied");
    });
    clock.at = T0 + 14 * HOUR + 60_000; // day 2 00:01
    store.transaction((tx) => {
      const settled = settle(tx, { ...readStep, outcome: "accepted", provider: "fixture", model: "fixture", costUsd: "0" });
      assert.equal(settled.outcome, "applied");
      assert.equal(settled.entry?.dayId, DAY1, "in-flight read settles back to day 1 only");
    });
    const day2Step = { jobId: "job:f-day2", stepId: "plan", meter: "opening_model" as const };
    store.transaction((tx) => {
      const reserved = reserve(tx, { ...day2Step, count: 1, kind: "model" });
      assert.equal(reserved.outcome, "applied");
      assert.equal(usage(tx).dayId, DAY2);
      assert.equal(usage(tx).byMeter.external_read.used, 0, "day 2 external_read this step used zero");
    });
    assert.notEqual(journalBudgetUsage(store, DAY2, journal, clock.at), null, "day-2 usage is journaled");

    // Whole-item forget of 甲 (all purposes) after the snapshot: immediate
    // refusal, shared root not wholesale-deleted, independent 乙/interest/
    // Lulu growth/z survive, one restartable W12 run and one deletion increment.
    const forget = requestForget({
      store, now: clock.at + 1_000, targetId: "watch_7", purpose: "all", journalFile: journal,
    });
    assert.equal(forget.state, "clearing");
    assert.deepEqual(book.feedbackSummary().map((row) => row.targetId), ["watch_8"], "甲 is refused immediately,乙 remains");
    assert.deepEqual(book.readPersonalization().feedback.map((row) => row.targetId), ["watch_8"]);
    assert.ok(book.readPersonalization().interests.some((item) => item.label === "摄影"), "independent confirmed interest survives");
    assert.deepEqual(book.readPersonalization().luluGrowth.map((item) => item.label), ["天文"], "Lulu growth survives");
    assert.equal(store.currentDerived("f-h"), undefined, "derived h is unreadable immediately");
    assert.equal(store.currentDerived("f-z")?.id, "f-z", "unrelated derived z stays readable");
    assert.equal(Number((store.db.prepare("SELECT count(*) AS n FROM evidence_use WHERE id = ? AND state = 'current'").get(yiEvidenceId) as { n: number }).n), 1,
      "乙's evidence in the shared root stays current");
    assert.equal(count(store.db, "control_grant", "target_id = ?", ["watch_7"]), 0, "the grant is gone immediately");
    assert.equal(count(store.db, "w12_cleanup_run", "kind = 'forget'"), 1);
    const lastSeq = latestIncrementSeq(journal);
    assert.ok(lastSeq >= 2, "day-2 usage + deletion increments exist: " + lastSeq);

    // Interrupt the physical cleanup: the trigger aborts the delete. Revoked
    // content must stay refused; 乙/interest/z survive; the run cannot claim
    // complete while external copies are unverified.
    store.db.exec("CREATE TRIGGER f_e1_interrupt BEFORE DELETE ON interest_feedback "
      + "WHEN old.target_id = 'watch_7' BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END;");
    assert.throws(() => runExpiryCleanup(store, { now: () => clock.at }), /simulated interruption/u);
    assert.equal(count(store.db, "interest_feedback", "target_id = 'watch_7' AND state = 'current'"), 0,
      "rolled-back cleanup did not make 甲 readable again");
    assert.equal(store.currentDerived("f-h"), undefined, "h stays unreadable while cleanup is interrupted");
    assert.equal(store.currentDerived("f-z")?.id, "f-z", "z survives the interrupted cleanup");
    store.db.exec("DROP TRIGGER f_e1_interrupt");
    const resumed = runExpiryCleanup(store, { now: () => clock.at });
    assert.ok(resumed.deleted >= 1, "the resumed cleanup deleted revoked rows");
    assert.equal(count(store.db, "interest_feedback", "target_id = 'watch_7'"), 0, "甲's W06 row is physically cleaned");
    assert.equal(count(store.db, "derived_object", "id = 'f-h' AND state = 'current'"), 0);
    assert.equal(store.currentDerived("f-z")?.id, "f-z");
    const cleanup = runCleanup(store, { now: () => clock.at });
    assert.equal(cleanup.state, "partial", "unverified external copies keep the run partial");
    assert.equal(count(store.db, "w12_cleanup_copy", "category = 'host_notes' AND state = 'not_managed'"), 1,
      "host notes/chat stay not managed");

    // Old backup restored with MISSING increments: not usable/online, isolated
    // capabilities, conversation/reminders still available; the available
    // deletion prevents the forgotten target from reviving.
    const missingFile = join(dir, "restored-missing.sqlite");
    const missing = restoreBackup({
      backupFile: backup, targetFile: missingFile, scopeRef, bindingEpoch, journalFile: journal,
      requiredSeq: lastSeq + 1, now: () => clock.at,
    });
    assert.equal(missing.state, "partial", JSON.stringify(missing));
    assert.equal(missing.reason, "increments_missing");
    assert.equal(missing.usable, false);
    assert.equal(missing.isolated, true);
    assert.equal(missing.conversation, "available");
    assert.equal(missing.reminders, "available");
    for (const capability of ["opening", "research", "observation"]) {
      assert.equal(missing.isolatedCapabilities.includes(capability), true, capability + " isolated");
    }
    {
      const db = new DatabaseSync(missingFile, { readOnly: true });
      try {
        assert.equal(count(db, "interest_feedback", "target_id = 'watch_7' AND state = 'current'"), 0,
          "missing-increment restore does not revive 甲 feedback");
        assert.equal(count(db, "derived_object", "id = 'f-h' AND state = 'current'"), 0, "h does not revive");
        assert.equal(count(db, "control_grant", "target_id = ?", ["watch_7"]), 0, "the grant does not revive");
        assert.ok(count(db, "interest_feedback", "target_id = 'watch_8' AND state = 'current'") >= 1,
          "乙's independent feedback is restored current");
        assert.equal(count(db, "derived_object", "id = 'f-z' AND state = 'current'"), 1, "unrelated z is restored");
      } finally { db.close(); }
    }

    // Old backup restored with COMPLETE increments: locally usable/isolated
    // only after the newer deletion and day-2 usage are applied; the forgotten
    // target/h do not revive, 乙/interest/growth/z stay, day-2 usage is kept,
    // and the live store is never replaced.
    const completeFile = join(dir, "restored-complete.sqlite");
    const complete = restoreBackup({
      backupFile: backup, targetFile: completeFile, scopeRef, bindingEpoch, journalFile: journal,
      requiredSeq: lastSeq, now: () => clock.at,
    });
    assert.equal(complete.state, "complete", JSON.stringify(complete));
    assert.equal(complete.usable, true);
    assert.equal(complete.isolated, true);
    assert.equal(complete.increments, lastSeq);
    assert.equal(complete.conversation, "available");
    assert.equal(complete.reminders, "available");
    {
      const db = new DatabaseSync(completeFile, { readOnly: true });
      try {
        assert.equal(count(db, "interest_feedback", "target_id = 'watch_7' AND state = 'current'"), 0,
          "甲 feedback does not revive in the complete restore");
        assert.equal(count(db, "interest_feedback", "target_id = 'watch_8' AND state = 'current'"), 1,
          "乙's shared-root feedback remains current");
        assert.equal(count(db, "derived_object", "id = 'f-h' AND state = 'current'"), 0, "h does not revive");
        assert.equal(count(db, "control_grant", "target_id = ?", ["watch_7"]), 0, "the grant does not revive");
        assert.equal(count(db, "derived_object", "id = 'f-z' AND state = 'current'"), 1, "z remains");
        assert.ok(count(db, "interest_topic", "label = '摄影'") >= 1, "the independent confirmed interest is restored");
        assert.equal(count(db, "lulu_idea", "state = 'active' AND label = '天文'"), 1, "Lulu growth is restored");
        assert.equal(count(db, "budget_entry", "job_id = ?", ["job:f-day2"]), 1, "day-2 usage is preserved");
        assert.equal(count(db, "budget_day", "day_id = ?", [DAY2]), 1, "the day-2 quota day is preserved");
        assert.equal(count(db, "budget_entry", "job_id = ?", ["job:f-last-read"]), 0,
          "the day-1 in-flight read (not in the snapshot, not journaled as usage) is not invented");
      } finally { db.close(); }
    }
    // The live store was never replaced by any restore.
    assert.equal(count(store.db, "interest_feedback", "target_id = 'watch_7'"), 0);
    assert.equal(count(store.db, "interest_feedback", "target_id = 'watch_8' AND state = 'current'"), 1);
    assert.equal(store.currentDerived("f-z")?.id, "f-z");
    assert.equal(store.currentDerived("f-h"), undefined);
  });
