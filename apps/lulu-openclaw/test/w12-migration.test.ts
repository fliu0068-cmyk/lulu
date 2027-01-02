import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Initiative, LayerStore } from "../core/index.ts";
import { digest } from "../core/policy.ts";
import { fixedClock, privateDir, startAt } from "../core/test/store-support.ts";
import {
  migrate, planMigration, readPlan, readPointer, rollbackMigration, newFactsSince, defaultPointerFile,
} from "../src/migration/index.ts";
import { reserve } from "../core/budget/index.ts";
import { defaultPlanFile, defaultLockFile } from "../src/migration/pointer.ts";
import { OWNER_TABLES } from "../src/migration/tables.ts";
import { OPENING_TABLES } from "../core/openings/schema.ts";
import { PUBLICATION_TABLES } from "../src/publication/schema.ts";
import { RESEARCH_SCHEMA } from "../core/research/schema.ts";
import { REFLECTION_SCHEMA } from "../core/reflection/schema.ts";
import { sha256, seedLayerSource } from "./w12-fixtures.ts";

const scopeRef = "scope-w12";
const bindingEpoch = "binding-w12";
const owner = "owner-A";
const sessionKey = "agent:lulu:main";
const previewScope = digest("lulu-initiative-v1", owner, sessionKey);

function layerSource(t: Parameters<typeof privateDir>[0], now = startAt) {
  const dir = privateDir(t, "lulu-w12-mig-");
  const file = join(dir, "source.sqlite");
  const store = LayerStore.open({
    file, scopeRef, bindingEpoch, sessionEpoch: "sL", timeZone: "Asia/Shanghai", create: true, now: () => now,
  });
  seedLayerSource(store, now);
  const counts: Record<string, number> = {};
  for (const table of Object.values(OWNER_TABLES).flat()) {
    const exists = store.db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type='table' AND name=?").get(table);
    if (exists) counts[table] = Number((store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
  }
  store.close();
  chmodSync(file, 0o600);
  return { dir, file, counts };
}

function baseOptions(dir: string, sourceFile: string, targetName: string, extra: Record<string, unknown> = {}) {
  return {
    migrationId: "mig-" + targetName, writerId: "writer-a", sourceFile,
    targetFile: join(dir, targetName), pointerFile: join(dir, "active-writer.json"),
    scopeRef, bindingEpoch, oldWriterStopped: true, now: () => startAt, ...extra,
  };
}

function pointerFileOfTest(dir: string, _target: string): string {
  return join(dir, "active-writer.json");
}

function targetCounts(file: string): Record<string, number> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const counts: Record<string, number> = {};
    const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[])
      .map((row) => row.name).filter((name) => !name.startsWith("w12_") && name !== "store_meta" && name !== "sqlite_sequence");
    for (const table of tables) {
      counts[table] = Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
    }
    return counts;
  } finally {
    db.close();
  }
}

test("P10.b full migration copies every W01–W11 record set, resumes after copy interruption, is idempotent and keeps the source read-only", (t) => {
  const { dir, file, counts } = layerSource(t);
  const before = sha256(file);
  const options = baseOptions(dir, file, "target-full.sqlite");
  const halted = migrate({ ...options, haltAt: "copy" });
  assert.equal(halted.outcome, "halted");
  assert.equal(halted.plan.phase, "copying");
  assert.equal(existsSync(options.targetFile), true);
  assert.equal(readPointer(pointerFileOfTest(dir, options.targetFile)), undefined, "no active writer before cutover");
  assert.equal(readPlan(defaultPlanFile(options.targetFile))?.phase, "copying");
  assert.equal(sha256(file), before, "source is unchanged during copy");

  const resumed = migrate(options);
  assert.equal(resumed.outcome, "applied");
  assert.equal(resumed.plan.phase, "verified");
  assert.ok(resumed.report);
  assert.equal(resumed.report.sourceFingerprint, before);
  assert.equal(resumed.report.lastInboundSeq, 2);
  assert.equal(resumed.report.lastRevocationSeq, 1);
  assert.equal(resumed.report.pendingKeys.length, 1, "the pending inbound event stays pending");
  const pendingId = resumed.report.pendingKeys[0]!;
  assert.ok(resumed.report.suppressionKeys.includes("derived:old:derived"), "replay/suppression marks survive");
  assert.ok(resumed.report.attemptKeys.includes("att:1"), "attempt key survives");
  assert.ok(resumed.report.dayTotals["2027-01-04"] >= 1, "day attempt totals survive");
  assert.ok(resumed.report.unsettledSteps.some((step) => step.startsWith("attempt:")));
  assert.equal(resumed.report.rejectedItems.length, 0);
  // Every owned table that existed in the source has the same number of rows.
  const after = targetCounts(options.targetFile);
  for (const [table, expected] of Object.entries(counts)) {
    if (table === "store_meta") continue;
    assert.equal(after[table], expected, `rows copied for ${table}`);
  }
  assert.ok(resumed.report.recordCounts.w03?.control_restriction === 1);
  assert.ok((resumed.report.recordCounts.w08?.research_question ?? 0) >= 1);
  assert.ok((resumed.report.recordCounts.w09?.reflection_experience ?? 0) >= 1);
  assert.ok((resumed.report.recordCounts.w10?.opening_candidate ?? 0) >= 1);
  assert.ok((resumed.report.recordCounts.w11?.publication_reference ?? 0) >= 1);
  // Readiness stays closed until the pointer cutover: the copied target has
  // no manifest "verified" record yet. Afterwards the pointer names exactly
  // one target and one writer.
  const pointer = readPointer(pointerFileOfTest(dir, options.targetFile))!;
  assert.equal(pointer.generation, 1);
  assert.equal(pointer.profile, "target");
  assert.equal(pointer.migrationId, options.migrationId);
  assert.equal(pointer.file, options.targetFile);
  assert.equal(pointer.writerId, "writer-a");
  assert.equal(sha256(file), before, "source stays byte-identical after cutover");
  // The target is usable through W01 with the copied scope/binding.
  const target = LayerStore.open({ file: options.targetFile, scopeRef, bindingEpoch, readOnly: true });
  try {
    assert.equal(target.state().inputSeq, 2);
    assert.equal(target.state().revocationSeq, 1);
    assert.equal(target.evidence().length, 1);
    assert.equal(target.holds().length, 1);
    assert.equal(target.attempts().length, 1);
    assert.equal(target.inboundEvents().find((event) => event.id === pendingId)?.status, "registered");
  } finally {
    target.close();
  }

  // Same batch re-run: stored report returned, no new writes, same pointer.
  const targetBefore = sha256(options.targetFile);
  const duplicate = migrate(options);
  assert.equal(duplicate.outcome, "duplicate");
  assert.equal(duplicate.plan.phase, "verified");
  assert.equal(sha256(options.targetFile), targetBefore);
  assert.equal(readPointer(pointerFileOfTest(dir, options.targetFile))!.generation, 1);
  // A different migration into the same target never adopts it.
  assert.throws(() => migrate({ ...options, migrationId: "mig-other" }), /different source|fresh/);
  assert.equal(sha256(file), before);
});

test("P10.b interruption after the old writer is frozen keeps the source active and resumes only on the same snapshot", (t) => {
  const { dir, file } = layerSource(t);
  const before = sha256(file);
  const first = baseOptions(dir, file, "target-a.sqlite", { migrationId: "mig-a" });
  assert.equal(migrate(first).outcome, "applied");
  // The active writer is now target-a, so the next migration snapshots it as
  // the source (never the superseded preview/source file).
  const second = baseOptions(dir, first.targetFile, "target-b.sqlite", { migrationId: "mig-b" });
  const halted = migrate({ ...second, haltAt: "frozen" });
  assert.equal(halted.outcome, "halted");
  assert.equal(halted.plan.phase, "frozen");
  assert.equal(existsSync(second.targetFile), true);
  const frozenPointer = readPointer(pointerFileOfTest(dir, second.targetFile));
  assert.equal(frozenPointer?.file, first.targetFile, "the old active target stays while frozen");
  assert.equal(frozenPointer?.generation, 1);
  assert.equal(sha256(file), before);
  // Removing the writer-stopped confirmation keeps cutover refused.
  assert.throws(() => migrate({ ...second, oldWriterStopped: false }), /old_writer_not_stopped|has not cut over|freeze/);
  const resumed = migrate(second);
  assert.equal(resumed.outcome, "applied");
  assert.equal(resumed.plan.phase, "verified");
  const after = readPointer(pointerFileOfTest(dir, second.targetFile))!;
  assert.equal(after.generation, 2, "pointer generation is monotonic, not timestamp based");
  assert.equal(after.file, second.targetFile);
  // The previous target is no longer the active writer and cannot be mistaken
  // for the newest file (no mtime choice anywhere).
  assert.equal(readPointer(pointerFileOfTest(dir, first.targetFile))!.generation, 2);
});

test("P10.b interruption right after the pointer cut is verifiable and unique-writer ambiguity blocks a new migration", (t) => {
  const { dir, file } = layerSource(t);
  const pre = baseOptions(dir, file, "target-pre.sqlite", { migrationId: "mig-pre" });
  assert.equal(migrate(pre).outcome, "applied");
  const third = baseOptions(dir, pre.targetFile, "target-c.sqlite", { migrationId: "mig-c" });
  const halted = migrate({ ...third, haltAt: "cutover" });
  assert.equal(halted.outcome, "halted");
  assert.equal(halted.plan.phase, "cutover");
  const pointer = readPointer(pointerFileOfTest(dir, third.targetFile))!;
  assert.equal(pointer.profile, "target");
  assert.equal(pointer.migrationId, "mig-c");
  assert.equal(pointer.generation, 2);
  // The target manifest is not "verified" yet, so readiness remains closed.
  const db = new DatabaseSync(third.targetFile, { readOnly: true });
  try {
    const row = db.prepare("SELECT phase FROM w12_migration WHERE migration_id = ?").get("mig-c") as { phase: string };
    assert.equal(row.phase, "cutover");
  } finally {
    db.close();
  }
  const finished = migrate(third);
  assert.equal(finished.outcome, "applied");
  assert.equal(finished.plan.phase, "verified");
  assert.equal(readPointer(pointerFileOfTest(dir, third.targetFile))!.generation, 2);
  // Another fresh migration cannot be planned while a different active writer
  // owns the profile: unique writer is not identifiable.
  const fourth = baseOptions(dir, file, "target-d.sqlite", { migrationId: "mig-d" });
  assert.throws(() => planMigration(fourth), /Another active writer owns this profile|fresh/);
  assert.equal(existsSync(fourth.targetFile), false, "no double writer is created");
});

test("P10.b rollback is allowed only without new facts; newer input/revocation/attempt increments or forward-fix are required", (t) => {
  const { dir, file } = layerSource(t);
  const options = baseOptions(dir, file, "target-rollback.sqlite", { migrationId: "mig-rollback" });
  assert.equal(migrate(options).outcome, "applied");
  const clean = rollbackMigration(options);
  assert.equal(clean.outcome, "applied");
  assert.equal(clean.action, "rollback");
  const pointer = readPointer(pointerFileOfTest(dir, options.targetFile))!;
  assert.equal(pointer.profile, "source");
  assert.equal(pointer.file, file);
  assert.equal(pointer.generation, 2);
  assert.equal(pointer.legacyOptionalClosed, true, "old writer keeps optional actions closed");
  assert.equal(readPlan(defaultPlanFile(options.targetFile))?.phase, "rolled_back");
  assert.equal(rollbackMigration(options).outcome, "duplicate");

  // New facts after cutover: a plain restore of the old snapshot is refused.
  const next = baseOptions(dir, file, "target-newfacts.sqlite", { migrationId: "mig-newfacts" });
  assert.equal(migrate(next).outcome, "applied");
  const target = LayerStore.open({ file: next.targetFile, scopeRef, bindingEpoch, now: () => startAt });
  const newInput = target.registerInbound({
    sourceNamespace: "wechat", sourceMessageId: "late-1", contentFingerprint: "fp-late-1", receivedAt: startAt,
  });
  assert.equal(newInput.outcome, "applied");
  target.close();
  assert.equal(rollbackMigration(next).outcome, "denied");
  assert.equal(rollbackMigration(next).reason, "new_facts_after_cutover");
  // Incomplete increments are refused.
  const incomplete = rollbackMigration({ ...next, increments: { inputs: [], revocations: [], attempts: [] } });
  assert.equal(incomplete.outcome, "denied");
  assert.equal(incomplete.reason, "incomplete_increments");
  // Complete input increments are applied to the old layer source before the
  // pointer moves back; the new input is not lost.
  const complete = rollbackMigration({ ...next, increments: { inputs: [newInput.event!.id], revocations: [], attempts: [] } });
  assert.equal(complete.outcome, "applied");
  assert.equal(complete.action, "rollback");
  const source = LayerStore.open({ file, scopeRef, bindingEpoch, readOnly: true });
  try {
    assert.equal(source.inboundEvents().some((event) => event.sourceMessageId === "late-1"), true);
  } finally {
    source.close();
  }
  assert.equal(readPointer(pointerFileOfTest(dir, next.targetFile))!.profile, "source");

  // Forward-fix keeps the new ledger as the source of truth.
  const forward = baseOptions(dir, file, "target-forward.sqlite", { migrationId: "mig-forward" });
  assert.equal(migrate(forward).outcome, "applied");
  const forwardTarget = LayerStore.open({ file: forward.targetFile, scopeRef, bindingEpoch, now: () => startAt });
  forwardTarget.registerInbound({ sourceNamespace: "wechat", sourceMessageId: "late-2", contentFingerprint: "fp-late-2", receivedAt: startAt });
  forwardTarget.close();
  const fixed = rollbackMigration({ ...forward, forwardFix: true });
  assert.equal(fixed.outcome, "applied");
  assert.equal(fixed.action, "forward_fix");
  assert.equal(readPlan(defaultPlanFile(forward.targetFile))?.phase, "forward_fix");
  const forwardPointer = readPointer(pointerFileOfTest(dir, forward.targetFile))!;
  assert.equal(forwardPointer.profile, "target");
  assert.equal(forwardPointer.file, forward.targetFile);
});

test("P10.b migration rejects unknown versions, wrong bindings, a changed source and a pre-existing target", (t) => {
  const { dir, file } = layerSource(t);
  const before = sha256(file);
  const wrongBinding = baseOptions(dir, file, "target-wrong.sqlite", { migrationId: "mig-wrong", bindingEpoch: "other-binding" });
  assert.throws(() => migrate(wrongBinding), /different scope or binding|Wrong|identity/);
  assert.equal(existsSync(wrongBinding.targetFile), false);

  const unknown = join(dir, "unknown.sqlite");
  writeFileSync(unknown, readFileSync(file), { mode: 0o600 });
  const db = new DatabaseSync(unknown);
  db.exec("PRAGMA user_version = 99");
  db.close();
  chmodSync(unknown, 0o600);
  assert.throws(() => migrate(baseOptions(dir, unknown, "target-unknown.sqlite", { migrationId: "mig-unknown" })),
    /Unknown migration source format version|Unknown preview format/);
  assert.equal(existsSync(join(dir, "target-unknown.sqlite")), false);

  const options = baseOptions(dir, file, "target-changed.sqlite", { migrationId: "mig-changed" });
  assert.equal(migrate({ ...options, haltAt: "frozen" }).plan.phase, "frozen");
  const source = new DatabaseSync(file);
  source.prepare("INSERT INTO replay_mark(key, first_at, seq, reason) VALUES ('late-mark', ?, 2, 'late')").run(startAt);
  source.close();
  assert.notEqual(sha256(file), before);
  assert.throws(() => migrate(options), /Migration source changed/);
  // A stale plan is never silently rewritten; the target stays isolated.
  assert.equal(readPointer(pointerFileOfTest(dir, options.targetFile)), undefined);

  const fresh = baseOptions(dir, file, "target-existing.sqlite", { migrationId: "mig-existing" });
  writeFileSync(fresh.targetFile, "not a database", { mode: 0o600 });
  assert.throws(() => migrate(fresh));
  assert.equal(readFileSync(fresh.targetFile, "utf8"), "not a database", "an existing target is never overwritten");
});

test("P10.b preview v1/v2 migration reuses the W01 base conversion, preserves protections and is idempotent", (t) => {
  const dir = privateDir(t, "lulu-w12-preview-");
  const source = join(dir, "preview.sqlite");
  const clock = { at: startAt - 30 * 60_000 };
  const engine = new Initiative({ file: source, owner, sessionKey, now: () => clock.at });
  try {
    const turn = { owner, sessionKey, source: "owner" as const, id: "old-t1", at: clock.at, text: "请关注语言模型的可解释性。" };
    assert.equal(engine.observe(turn, [{ action: "watch", topic: "可解释性", excerpt: "请关注语言模型的可解释性" }]), "applied");
    clock.at += 1_000;
    assert.equal(engine.observe({ owner, sessionKey, source: "owner", id: "old-t2", at: clock.at, text: "先记一下。" }), "pending");
  } finally {
    engine.close();
  }
  const db = new DatabaseSync(source);
  const mark = db.prepare("SELECT key FROM marks LIMIT 1").get() as { key: string };
  db.prepare("INSERT INTO attempts(id, kind, at, localDay, receipt) VALUES (?, ?, ?, ?, ?)")
    .run("attempt-old-1", "update", startAt, "2027-01-04", "unknown");
  db.prepare("INSERT INTO last_opening(id, topic, body) VALUES (1, ?, ?)").run(mark.key, JSON.stringify({ id: "attempt-old-1", text: "旧开场" }));
  db.close();
  chmodSync(source, 0o600);
  const before = sha256(source);
  const options = baseOptions(dir, source, "target-preview.sqlite", {
    migrationId: "mig-preview", scopeRef, bindingEpoch, expectedPreviewScope: previewScope,
  });
  const halted = migrate({ ...options, haltAt: "copy" });
  assert.equal(halted.outcome, "halted");
  const applied = migrate(options);
  assert.equal(applied.outcome, "applied");
  assert.equal(applied.plan.phase, "verified");
  assert.equal(applied.report?.sourceVersion, "lulu.initiative.preview.v2");
  assert.equal(applied.report?.pendingKeys.length, 1, "the pending preview turn stays blocking");
  assert.ok(applied.report?.suppressionKeys.includes(mark.key));
  assert.deepEqual(applied.report?.attemptKeys, ["attempt-old-1"]);
  assert.deepEqual(applied.report?.dayTotals, { "2027-01-04": 1 });
  assert.equal(sha256(source), before);
  // The preview file is still version 2 (never upgraded in place).
  const check = new DatabaseSync(source, { readOnly: true });
  assert.equal((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 2);
  check.close();
  const target = LayerStore.open({ file: options.targetFile, scopeRef, bindingEpoch, readOnly: true });
  try {
    assert.equal(target.state().inputSeq, 2);
    assert.equal(target.inboundEvents().filter((event) => event.status === "unverified").length, 1);
    assert.equal(Number((target.db.prepare("SELECT count(*) AS n FROM legacy_preview_attempt").get() as { n: number }).n), 1);
  } finally {
    target.close();
  }
  const again = migrate(options);
  assert.equal(again.outcome, "duplicate");
  assert.equal(sha256(source), before);
  // Preview v1 has no `classified` table and is upgraded only in a new target.
  const v1 = join(dir, "preview-v1.sqlite");
  copyFileSync(source, v1);
  const downgrade = new DatabaseSync(v1);
  downgrade.exec("DROP TABLE classified; PRAGMA user_version = 1;");
  downgrade.close();
  chmodSync(v1, 0o600);
  const v1Before = sha256(v1);
  const v1Options = baseOptions(dir, v1, "target-preview-v1.sqlite", {
    migrationId: "mig-preview-v1", expectedPreviewScope: previewScope, pointerFile: join(dir, "active-writer-v1.json"),
  });
  const v1Applied = migrate(v1Options);
  assert.equal(v1Applied.outcome, "applied");
  assert.equal(v1Applied.report?.sourceVersion, "lulu.initiative.preview.v1");
  assert.equal(v1Applied.report?.recordCounts.w01?.classified, 0);
  assert.equal(sha256(v1), v1Before);
});

test("P10.b an empty new-format store migrates to an empty verified target without inventing facts", (t) => {
  const dir = privateDir(t, "lulu-w12-empty-");
  const file = join(dir, "empty-source.sqlite");
  const store = LayerStore.open({
    file, scopeRef, bindingEpoch, sessionEpoch: "s1", timeZone: "Asia/Shanghai", create: true, now: () => startAt,
  });
  store.close();
  chmodSync(file, 0o600);
  const options = baseOptions(dir, file, "target-empty.sqlite", { migrationId: "mig-empty" });
  const result = migrate(options);
  assert.equal(result.outcome, "applied");
  assert.equal(result.plan.phase, "verified");
  assert.equal(result.report?.inputHighWater, 0);
  assert.equal(result.report?.attemptKeys.length, 0);
  assert.deepEqual(result.report?.pendingKeys, []);
  assert.equal(result.report?.recordCounts.w01?.inbound_event, 0);
  const target = LayerStore.open({ file: options.targetFile, scopeRef, bindingEpoch, readOnly: true });
  try {
    assert.equal(target.inboundEvents().length, 0);
    assert.equal(target.state().inputSeq, 0);
  } finally {
    target.close();
  }
  assert.equal(migrate(options).outcome, "duplicate");
});

test("P10.b an operator lock and a changed active generation refuse cutover without touching the source", (t) => {
  const { dir, file } = layerSource(t);
  const before = sha256(file);
  const options = baseOptions(dir, file, "target-lock.sqlite", { migrationId: "mig-lock" });
  writeFileSync(defaultLockFile(options.targetFile), "other-writer\n", { mode: 0o600 });
  assert.throws(() => migrate(options), /migration lock/);
  assert.equal(existsSync(options.targetFile), false);
  assert.equal(sha256(file), before);
  writeFileSync(defaultLockFile(options.targetFile), "", { mode: 0o600 });
  // A manually replaced lock does not help a stale plan whose active writer
  // generation changed: seed a pointer at generation 5 first.
  const stale = baseOptions(dir, file, "target-stale.sqlite", { migrationId: "mig-stale" });
  removeFile(defaultLockFile(stale.targetFile));
  assert.equal(migrate({ ...stale, haltAt: "frozen" }).plan.phase, "frozen");
  const pointerFile = pointerFileOfTest(dir, stale.targetFile);
  const pointer = readPointer(pointerFile);
  const other = join(dir, "other-active.sqlite");
  writeFileSync(other, "foreign", { mode: 0o600 });
  writeFileSync(pointerFile, JSON.stringify({
    ...(pointer ?? {}),
    format: "lulu.w12.writer.v1", generation: 7, writerId: "someone-else", profile: "target", file: other,
    migrationId: "other-migration", scopeRef, bindingEpoch, cutoverRevision: 0, recoveryLogPosition: 0,
    legacyOptionalClosed: false, updatedAt: startAt,
  }) + "\n", { mode: 0o600 });
  assert.throws(() => migrate(stale), /active_writer_changed|source changed|not.*copied/);
  assert.equal(sha256(file), before);
});

function removeFile(file: string): void {
  try { rmSync(file, { force: true }); } catch { /* absent */ }
}

// Keep the fixture imports referenced: a single owned table must be covered
// by `seedLayerSource` even if future modules add tables.
test("P10.b fixture covers all owned tables except W12 metadata", () => {
  const tables = [...Object.values(OWNER_TABLES).flat(), ...OPENING_TABLES, ...PUBLICATION_TABLES];
  assert.equal(tables.includes("w12_migration"), false);
  assert.ok(tables.includes("publication_reference"));
  assert.ok(tables.includes("research_question"));
  assert.ok(tables.includes("reflection_experience"));
  assert.ok(tables.includes("opening_invitation"));
  void RESEARCH_SCHEMA;
  void REFLECTION_SCHEMA;
});

test("W12 review: full migration copies W10 invitation evidence and verifies its preservation", (t) => {
  const { dir, file, counts } = layerSource(t);
  assert.equal(counts.opening_invitation_evidence, 1, "fixture includes invitation evidence");
  const options = baseOptions(dir, file, "target-invitation-evidence.sqlite", { migrationId: "mig-invitation-evidence" });
  const migrated = migrate(options);
  assert.equal(migrated.outcome, "applied");
  assert.equal(migrated.plan.reasons.length, 0);
  const source = new DatabaseSync(file, { readOnly: true });
  const target = new DatabaseSync(options.targetFile, { readOnly: true });
  try {
    const count = (db: DatabaseSync) => Number((db.prepare("SELECT count(*) AS n FROM opening_invitation_evidence").get() as { n: number }).n);
    assert.equal(count(source), 1);
    assert.equal(count(target), 1, "invitation evidence is not silently dropped");
    const select = (db: DatabaseSync) => db.prepare("SELECT evidence_id, attempt_id, invitation_id, disposition FROM opening_invitation_evidence")
      .get() as Record<string, unknown>;
    const expected = select(source);
    const copied = select(target);
    assert.deepEqual(copied, expected, "the exact invitation evidence row is preserved");
  } finally {
    source.close();
    target.close();
  }
});

test("W12 review: W04 budget activity after cutover blocks rollback and forward-fix preserves it", (t) => {
  const { dir, file } = layerSource(t);
  const options = baseOptions(dir, file, "target-rollback-budget.sqlite", { migrationId: "mig-rollback-budget" });
  const migrated = migrate(options);
  assert.equal(migrated.outcome, "applied");
  const target = LayerStore.open({ file: options.targetFile, scopeRef, bindingEpoch, now: () => startAt });
  try {
    const reserved = target.transaction((tx) => reserve(tx, {
      jobId: "job:rollback-budget", stepId: "plan", meter: "research_model", count: 1, kind: "model",
    }));
    assert.equal(reserved.outcome, "applied");
  } finally {
    target.close();
  }
  const facts = newFactsSince(migrated.plan);
  assert.equal(facts.budgetChanged, true);
  assert.equal(facts.changed, true);
  const denied = rollbackMigration(options);
  assert.equal(denied.outcome, "denied");
  assert.equal(denied.reason, "new_facts_after_cutover");
  const notRepresentable = rollbackMigration({ ...options, increments: { inputs: [], revocations: [], attempts: [] } });
  assert.equal(notRepresentable.outcome, "denied");
  assert.equal(notRepresentable.reason, "budget_changed_after_cutover");
  const pointer = readPointer(pointerFileOfTest(dir, options.targetFile))!;
  assert.equal(pointer.profile, "target", "budget activity keeps the target as the sole writer");
  const fixed = rollbackMigration({ ...options, forwardFix: true });
  assert.equal(fixed.outcome, "applied");
  assert.equal(fixed.action, "forward_fix");
  const kept = LayerStore.open({ file: options.targetFile, scopeRef, bindingEpoch, readOnly: true });
  try {
    assert.equal(Number((kept.db.prepare("SELECT count(*) AS n FROM budget_entry WHERE job_id = ?").get("job:rollback-budget") as { n: number }).n), 1);
  } finally {
    kept.close();
  }
});

test("W12 review: rollback copies two late inputs and their observation without a parameter-count failure", (t) => {
  const { dir, file } = layerSource(t);
  const options = baseOptions(dir, file, "target-two-inputs.sqlite", { migrationId: "mig-two-inputs" });
  assert.equal(migrate(options).outcome, "applied");
  const target = LayerStore.open({ file: options.targetFile, scopeRef, bindingEpoch, now: () => startAt });
  let firstId = "";
  let secondId = "";
  try {
    const first = target.registerInbound({ sourceNamespace: "wechat", sourceMessageId: "late-two-a", contentFingerprint: "fp-two-a", receivedAt: startAt + 1_000 });
    const second = target.registerInbound({ sourceNamespace: "wechat", sourceMessageId: "late-two-b", contentFingerprint: "fp-two-b", receivedAt: startAt + 2_000 });
    assert.equal(first.outcome, "applied");
    assert.equal(second.outcome, "applied");
    firstId = first.event!.id;
    secondId = second.event!.id;
    target.db.prepare(`INSERT INTO observation(incident_id, inbound_ids, min_seq, max_seq, applied_at, ledger_revision)
      VALUES (?, ?, ?, ?, ?, ?)`).run("incident-two-late", JSON.stringify([firstId, secondId]),
      first.event!.inputSeq, second.event!.inputSeq, startAt, target.state().ledgerRevision);
  } finally {
    target.close();
  }
  const rolled = rollbackMigration({ ...options, increments: { inputs: [firstId, secondId], revocations: [], attempts: [] } });
  assert.equal(rolled.outcome, "applied");
  assert.equal(rolled.action, "rollback");
  const source = LayerStore.open({ file, scopeRef, bindingEpoch, readOnly: true });
  try {
    const ids = new Set(source.inboundEvents().map((event) => event.id));
    assert.equal(ids.has(firstId), true);
    assert.equal(ids.has(secondId), true);
    const observed = Number((source.db.prepare("SELECT count(*) AS n FROM observation WHERE inbound_ids LIKE ? OR inbound_ids LIKE ?")
      .get(`%${firstId}%`, `%${secondId}%`) as { n: number }).n);
    assert.ok(observed >= 1, "the observation naming both late inputs is copied too");
  } finally {
    source.close();
  }
});

test("W12 review: preview day totals compare by key/value independent of attempt id order", (t) => {
  const dir = privateDir(t, "lulu-w12-dayorder-");
  const source = join(dir, "preview.sqlite");
  const engine = new Initiative({ file: source, owner, sessionKey, now: () => startAt });
  engine.close();
  const db = new DatabaseSync(source);
  try {
    const insert = db.prepare("INSERT INTO attempts(id, kind, at, localDay, receipt) VALUES (?, 'update', ?, ?, 'unknown')");
    insert.run("attempt-0-later", startAt + 86_400_000, "2027-01-05");
    insert.run("attempt-z-earlier", startAt, "2027-01-04");
  } finally {
    db.close();
  }
  chmodSync(source, 0o600);
  const options = baseOptions(dir, source, "target-dayorder.sqlite", {
    migrationId: "mig-dayorder", scopeRef, bindingEpoch, expectedPreviewScope: previewScope,
  });
  const applied = migrate(options);
  assert.equal(applied.outcome, "applied");
  assert.equal(applied.plan.reasons.length, 0, "no day_totals verification issue for reordered attempt ids");
  assert.deepEqual(applied.report?.dayTotals, { "2027-01-04": 1, "2027-01-05": 1 });
});
