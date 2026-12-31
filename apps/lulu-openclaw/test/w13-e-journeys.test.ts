// L10-0101-E step 4 / W13: minimal isolated SQLite test for the J2 parts the
// real host has no entry/seam for (backup restore with missing/complete
// increments, old-snapshot replay, interrupted cleanup, cross-midnight
// settlement). Temporary SQLite only; fixed clock; no host, model, network or
// personal data. This is E1, NOT the real-host E2 (see
// integration/e-journeys/j2.test.mjs for the E2 parts actually available).
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ControlBook, LayerStore } from "../core/index.ts";
import { ensureBudget, reserve, start, settle, usage } from "../core/budget/index.ts";
import {
  journalBudgetUsage, latestIncrementSeq, markBackupCheckpoint, requestForget, restoreBackup,
  runCleanup, runExpiryCleanup,
} from "../src/migration/index.ts";

const HOUR = 3_600_000;
const DAY = 86_400_000;
// Day 1 10:00 Asia/Shanghai. Day-1 local midnight is T0 + 14h.
const T0 = Date.parse("2027-01-04T02:00:00Z");
const DAY1 = "2027-01-04";
const DAY2 = "2027-01-05";
const MARK = "J2-E1-SECRET-MARKER";
const scopeRef = "scope-e-journeys";
const bindingEpoch = "binding-e-journeys";

function allText(db: DatabaseSync): string {
  const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[])
    .map((row) => row.name).filter((name) => !name.startsWith("sqlite_"));
  let text = "";
  for (const table of tables) {
    for (const row of db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]) text += JSON.stringify(row);
  }
  return text;
}

function count(db: DatabaseSync, table: string, where = "1 = 1", params: (string | number)[] = []): number {
  const exists = db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type='table' AND name=?").get(table);
  if (!exists) return 0;
  return Number((db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get(...params) as { n: number }).n);
}

test("E1 J2 minimal: cross-midnight settlement stays on day 1; interrupted cleanup + late replay + old-backup restore cannot resurrect Q/h or reverse day-2 usage",
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), "lulu-j2-e1-"));
    t.after(() => { rmSync(dir, { recursive: true, force: true }); });
    const file = join(dir, "live.sqlite");
    const journal = join(dir, "increments.sqlite");
    const backup = join(dir, "backup.sqlite");
    const clock = { at: T0 };
    const store = LayerStore.open({
      file, scopeRef, bindingEpoch, sessionEpoch: "s1", timeZone: "Asia/Shanghai", create: true, now: () => clock.at,
    });
    t.after(() => { try { store.close(); } catch { /* closed */ } });

    // Q (research evidence root) with derived h; unrelated z and its derived.
    store.transaction((tx) => {
      const q = tx.recordContribution({
        rootType: "inbound", rootId: "root-Q", rootVersion: "1", purpose: "research", subjectId: "owner",
        factId: "fact:q", signal: "explicit", excerpt: `${MARK}-Q`, occurredAt: T0, expiresAt: T0 + 7 * DAY,
      });
      const z = tx.recordContribution({
        rootType: "inbound", rootId: "root-z", rootVersion: "1", purpose: "learning", subjectId: "owner",
        factId: "fact:z", signal: "explicit", excerpt: `${MARK}-Z`, occurredAt: T0, expiresAt: T0 + 7 * DAY,
      });
      if (!q.evidence || !z.evidence) throw Error("fixture evidence missing");
      tx.addDerived({
        type: "summary.v1", id: "h", payload: { marker: `${MARK}-H`, rootId: "root-Q" },
        groups: [[{ kind: "evidence", id: q.evidence.id, revision: q.evidence.revision }]],
      });
      tx.addDerived({
        type: "summary.v1", id: "z", payload: { marker: "J2-E1-Z-DERIVED" },
        groups: [[{ kind: "evidence", id: z.evidence.id, revision: z.evidence.revision }]],
      });
    });
    const controls = new ControlBook(store, { now: () => clock.at });
    assert.equal(controls.grant({
      target: "Q", purpose: "opening", evidence: { eventId: "root-Q", quote: "关注Q" }, ownerText: "关注Q",
      expiresAt: T0 + 14 * DAY,
    }).result, "applied");
    store.transaction((tx) => { ensureBudget(tx, { timeZone: "Asia/Shanghai" }); });

    // Old snapshot: Q/h/z + grant exist, no newer facts, day-1 read not yet made.
    clock.at = T0 + 14 * HOUR - 1_000; // day 1 23:59:59
    assert.equal(markBackupCheckpoint(store, journal, clock.at), 0);
    copyFileSync(file, backup);
    chmodSync(backup, 0o600);

    // Last external read of day 1: reserve/start at 23:59:59, settle after
    // midnight. The entry keeps its original quota day and day 2 stays 0.
    const readStep = { jobId: "job:q-last-read", stepId: "read", meter: "external_read" as const };
    let readDay = "";
    store.transaction((tx) => {
      const reserved = reserve(tx, { ...readStep, count: 1, kind: "read" });
      assert.equal(reserved.outcome, "applied", JSON.stringify(reserved));
      readDay = reserved.entry?.dayId ?? "";
      assert.equal(start(tx, readStep).outcome, "applied");
    });
    assert.equal(readDay, DAY1, "the last read is reserved on day 1");
    clock.at = T0 + 14 * HOUR + 60_000; // day 2 00:01
    store.transaction((tx) => {
      const settled = settle(tx, {
        ...readStep, outcome: "accepted", provider: "fixture", model: "fixture", costUsd: "0",
      });
      assert.equal(settled.outcome, "applied", JSON.stringify(settled));
      assert.equal(settled.entry?.dayId, DAY1, "the in-flight read settles back to day 1 only");
    });
    store.transaction((tx) => {
      const u = usage(tx);
      assert.equal(u.dayId, DAY2);
      assert.equal(u.byMeter.external_read.used, 0, "day 2 this step used zero external reads");
      assert.equal(u.byMeter.opening_attempt.used, 0, "day 2 this step used zero opening attempts");
    });
    // New day-2 usage that a restore must not reverse.
    const nextStep = { jobId: "job:next-day", stepId: "plan", meter: "opening_model" as const };
    let day2Id = "";
    store.transaction((tx) => {
      const reserved = reserve(tx, { ...nextStep, count: 1, kind: "model" });
      assert.equal(reserved.outcome, "applied", JSON.stringify(reserved));
      day2Id = reserved.entry?.dayId ?? "";
    });
    assert.equal(day2Id, DAY2, "the next-day usage opens the day-2 quota");
    assert.notEqual(journalBudgetUsage(store, DAY2, journal, clock.at), null, "day-2 usage is journaled");

    // Owner forget of Q (and the grant) after the snapshot: Q/h unreadable at
    // once, z independent, replay marks recorded.
    const forget = requestForget({
      store, now: clock.at + 1_000, targetId: "Q", evidenceRoots: ["root-Q"], journalFile: journal,
    });
    assert.equal(forget.state, "clearing");
    assert.equal(store.currentDerived("h"), undefined, "h is unreadable before cleanup");
    assert.equal(store.currentDerived("z")?.id, "z", "unrelated z stays readable");
    assert.equal(count(store.db, "control_grant", "target_id = ?", ["Q"]), 0, "the grant is gone immediately");

    // Interrupt the physical cleanup: the trigger aborts the DELETE. Revoked
    // content must stay invalid/readable only by nothing; z survives.
    store.db.exec(`CREATE TRIGGER j2_e1_interrupt BEFORE DELETE ON evidence_use
      WHEN old.root_id = 'root-Q' BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END;`);
    assert.throws(() => runExpiryCleanup(store, { now: () => clock.at }), /simulated interruption/u);
    const afterCrash = store.db.prepare("SELECT state FROM evidence_use WHERE root_id = 'root-Q'").all() as { state: string }[];
    assert.equal(afterCrash.some((row) => row.state === "current"), false, "rolled-back cleanup did not revive Q");
    assert.equal(store.currentDerived("h"), undefined, "h stays unreadable after the interrupted cleanup");
    assert.equal(store.currentDerived("z")?.id, "z", "unrelated z survives the interrupted cleanup");

    // Remove the fault; the resumed cleanup finishes and removes Q/h.
    store.db.exec("DROP TRIGGER j2_e1_interrupt");
    const resumed = runExpiryCleanup(store, { now: () => clock.at });
    assert.ok(resumed.deleted >= 1, "the resumed cleanup deleted the revoked rows");
    assert.equal(count(store.db, "evidence_use", "root_id = ?", ["root-Q"]), 0);
    assert.equal(count(store.db, "derived_object", "id = 'h' AND state = 'current'"), 0);
    assert.equal(store.currentDerived("z")?.id, "z", "z remains after cleanup completes");
    runCleanup(store, { now: () => clock.at });

    // Old backup restored with MISSING increments: the available deletion is
    // applied (so Q/h cannot revive) but the copy stays isolated and is not
    // usable; conversation and reminders remain available.
    const lastSeq = latestIncrementSeq(journal);
    assert.ok(lastSeq >= 2, "forget + usage increments exist: " + lastSeq);
    const missingFile = join(dir, "restored-missing.sqlite");
    const missing = restoreBackup({
      backupFile: backup, targetFile: missingFile, scopeRef, bindingEpoch, journalFile: journal,
      requiredSeq: lastSeq + 1, now: () => clock.at,
    });
    assert.equal(missing.state, "partial", JSON.stringify(missing));
    assert.equal(missing.reason, "increments_missing");
    assert.equal(missing.usable, false, "missing increments cannot come online");
    assert.equal(missing.isolated, true);
    assert.equal(missing.conversation, "available");
    assert.equal(missing.reminders, "available");
    for (const capability of ["opening", "research", "observation"]) {
      assert.equal(missing.isolatedCapabilities.includes(capability), true, capability + " is isolated");
    }
    {
      const db = new DatabaseSync(missingFile, { readOnly: true });
      try {
        assert.equal(count(db, "evidence_use", "root_id = 'root-Q' AND state = 'current'"), 0,
          "the available deletion increment prevents Q revival");
        assert.equal(count(db, "derived_object", "id = 'h' AND state = 'current'"), 0, "h does not revive");
        assert.equal(count(db, "control_grant", "target_id = ?", ["Q"]), 0, "the grant does not revive");
        assert.equal(count(db, "derived_object", "id = 'z' AND state = 'current'"), 1, "unrelated z is restored");
      } finally { db.close(); }
    }

    // Old backup restored with COMPLETE increments: usable only after the
    // newer deletion and day-2 usage are applied; Q/h stay unreadable, z
    // remains, and day-2 usage is not reversed.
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
        assert.equal(count(db, "evidence_use", "root_id = 'root-Q' AND state = 'current'"), 0, "Q is not revived");
        assert.equal(count(db, "derived_object", "id = 'h' AND state = 'current'"), 0, "h is not revived");
        assert.equal(count(db, "control_grant", "target_id = ?", ["Q"]), 0, "the grant is not revived");
        assert.equal(count(db, "derived_object", "id = 'z' AND state = 'current'"), 1, "z remains");
        assert.equal(count(db, "budget_entry", "job_id = ?", ["job:next-day"]), 1, "day-2 usage is preserved");
        assert.equal(count(db, "budget_day", "day_id = ?", [DAY2]), 1, "the day-2 quota day is preserved");
        const restoredUsage = db.prepare("SELECT day_id FROM budget_entry WHERE job_id = ?").get("job:q-last-read") as
          { day_id: string } | undefined;
        assert.equal(restoredUsage, undefined,
          "the day-1 in-flight read (not in the snapshot, not journaled as usage) is not invented on restore");
        assert.equal(allText(db).includes(`${MARK}-Q`), false, "forgotten Q content is not revived");
        assert.equal(allText(db).includes(`${MARK}-H`), false, "forgotten h content is not revived");
        assert.equal(count(db, "replay_mark", "key LIKE 'evidence_root:root-Q%'"), 1, "the no-content replay mark remains");
      } finally { db.close(); }
    }
    // The live store was never replaced by any restore.
    assert.equal(count(store.db, "evidence_use", "root_id = 'root-Q'"), 0);
    assert.equal(store.currentDerived("z")?.id, "z");
  });
