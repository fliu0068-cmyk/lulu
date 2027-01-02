// W13 wiring: the formal `learning` switch is independent from joint
// observation, and the observation catalog is derived from verified W03
// subscriptions. E1 only: temporary SQLite, fixed clock, scripted model.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { test } from "node:test";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import type { Config, TurnContext } from "../src/config.ts";
import { main, sessionKey } from "../src/config.ts";
import type { Model } from "../src/model.ts";
import { Service, type Port } from "../src/service.ts";
import { OWNER_TABLES } from "../src/migration/tables.ts";
import { LayerStore, ReflectionBook } from "../core/index.ts";

const OWNER = "owner-1";
const DEVICE = "device-1";
const base: Config = {
  enabled: true, ownerId: OWNER, deviceId: DEVICE, sessionKey, proactive: true,
  policy: { social: true, quietStart: 0, quietEnd: 0, idleMs: 0, cooldownMs: 0 },
};

function rig(t: TestContext, layer10: Config["layer10"]) {
  const directory = mkdtempSync(join(tmpdir(), "lulu-w13-"));
  let now = 1_700_000_000_000;
  const jobs = new Map<string, { job: Parameters<PluginServiceSchedulerV1["schedule"]>[0]; dueAt: number }>();
  const returned: string[] = [];
  let handler: Model = async (prompt) => {
    const request = JSON.parse(prompt.split("\n").at(-1)!) as { events: { event: string }[] };
    return {
      format: "observation.v1",
      items: request.events.map((event) => ({
        event: event.event, controls: [], feedback: [], amends: [], unresolved: [],
        interests: [{ label: "天文", signal: "explicit", quote: "我喜欢天文" }],
      })),
    };
  };
  const port: Port = {
    directory, signal: new AbortController().signal, now: () => now,
    log: () => {},
    schedule: (job) => {
      const delay = "delayMs" in job ? job.delayMs : Math.max(0, job.atMs - now);
      jobs.set(job.id, { job, dueAt: now + delay });
    },
    capture: async () => ({ ...main, storePath: "fixture", sessionId: "session", lifecycleRevision: null }),
    session: async () => ({ sessionId: "session", updatedAt: now }),
    post: async () => ({ status: "posted", delivered: false }),
    model: async (prompt, signal) => { returned.push(prompt.split("\n")[0]!); return handler(prompt, signal); },
  };
  const service = new Service({ ...base, layer10 }, port, layer10?.store
    ? { layer10: { root: layer10.store.root, create: layer10.store.provision === true } } : {});
  t.after(() => { service.close(); rmSync(directory, { recursive: true, force: true }); });
  async function runDue() {
    for (let guard = 0; guard < 40; guard++) {
      let next: [string, { job: Parameters<PluginServiceSchedulerV1["schedule"]>[0]; dueAt: number }] | undefined;
      for (const entry of jobs) {
        if (entry[1].dueAt <= now && (!next || entry[1].dueAt < next[1].dueAt)) next = entry;
      }
      if (!next) return;
      jobs.delete(next[0]);
      await next[1].job.run();
    }
    throw Error("runDue did not settle");
  }
  function turn(id: string, text: string, runId: string) {
    const ctx: TurnContext & { runId: string } = {
      ...main, requesterDeviceId: DEVICE, trigger: "user", runId, sessionId: "session",
    };
    service.prepare({ currentUserMessage: text, currentUserMessageId: id }, ctx);
    service.finish({ success: true, messages: [{ role: "user" }, { role: "assistant", stopReason: "stop" }] },
      { ...ctx, completedTurn: { sessionId: "session", entryId: "entry-" + runId } });
  }
  function topics(): number {
    const root = layer10?.store?.root ?? join(directory, "layer10");
    const file = readdirSync(root).find((name) => name.endsWith(".db"));
    assert.ok(file, "layer10 store exists");
    const db = new DatabaseSync(join(root, file), { readOnly: true });
    try {
      const table = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'interest_topic'").get();
      if (!table) return 0;
      return Number((db.prepare("SELECT count(*) AS n FROM interest_topic").get() as { n: number }).n);
    } finally { db.close(); }
  }
  return { service, runDue, turn, topics, returned, advance: (ms: number) => { now += ms; } };
}

test("W13: formal observation with learning off records the response but does not ingest W06 learning", async (t) => {
  const r = rig(t, {
    observation: true, learning: false, store: { root: join(mkdtempSync(join(tmpdir(), "lulu-w13-root-")), "layer10"), provision: true },
  });
  r.turn("m1", "我喜欢天文", "run-1");
  r.advance(5_000);
  await r.runDue();
  assert.equal(r.returned.length, 1, "the layer-10 observation ran");
  assert.equal(r.topics(), 0, "learning=false must not create W06 topics");
  assert.equal(r.service.layer10State()?.counts.applied, 1, "the observation itself was still applied");
  assert.equal(r.service.layer10State()?.counts.observationCalls, 1);
});

test("W13: formal observation with learning on ingests W06 learning in the same B transaction", async (t) => {
  const r = rig(t, {
    observation: true, learning: true, store: { root: join(mkdtempSync(join(tmpdir(), "lulu-w13-root-")), "layer10"), provision: true },
  });
  r.turn("m1", "我喜欢天文", "run-1");
  r.advance(5_000);
  await r.runDue();
  assert.equal(r.returned.length, 1);
  assert.ok(r.topics() >= 1, "learning=true ingests the verified interest");
});

test("W13: the owner export and redacted diagnostics never echo the owner's original text", async (t) => {
  const marker = "LULU-MARKER-" + Math.random().toString(16).slice(2, 10);
  const r = rig(t, {
    observation: true, learning: true,
    store: { root: join(mkdtempSync(join(tmpdir(), "lulu-w13-root-")), "layer10"), provision: true },
  });
  r.turn("m1", "我喜欢天文 " + marker, "run-1");
  r.advance(5_000);
  await r.runDue();
  const bindingEpoch = r.service.layer10State()?.bindingEpoch;
  const owner = r.service.ownerStatus({ ownerVerified: true, bindingEpoch });
  assert.equal(owner.outcome, "applied");
  assert.equal(JSON.stringify(owner).includes(marker), false, "owner export must not echo the raw owner input");
  const diagnostics = r.service.diagnostics();
  assert.ok(diagnostics);
  assert.equal(JSON.stringify(diagnostics).includes(marker), false, "diagnostics must stay redacted");
});

// ---- S7 F6: preview pending residue across layer-10 observation -----------
//
// A small stateful rig over one preview directory. Preview observation uses
// the legacy `{changes}` reply (LULU_OBSERVE); layer-10 uses observation.v1.
type PreviewRowSnapshot = {
  turns: number; pending: number; stopped: number; marks: number; attempts: number;
};

function stateRig(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "lulu-w13-f6-"));
  let now = 1_700_000_000_000;
  let previewChanges: { action: string; topic: string; excerpt: string }[] = [];
  const jobs = new Map<string, { job: Parameters<PluginServiceSchedulerV1["schedule"]>[0]; dueAt: number }>();
  const returned: string[] = [];
  let service: Service | undefined;
  const handler: Model = async (prompt) => {
    if (!prompt.includes("LULU_JOINT_OBSERVE_V1")) return { changes: previewChanges };
    const request = JSON.parse(prompt.split("\n").at(-1)!) as { events: { event: string }[] };
    return {
      format: "observation.v1",
      items: request.events.map((event) => ({
        event: event.event, controls: [], interests: [], feedback: [], amends: [], unresolved: [],
      })),
    };
  };
  function make(layer10: Config["layer10"]) {
    const port: Port = {
      directory, signal: new AbortController().signal, now: () => now,
      log: () => {},
      schedule: (job) => {
        const delay = "delayMs" in job ? job.delayMs : Math.max(0, job.atMs - now);
        jobs.set(job.id, { job, dueAt: now + delay });
      },
      capture: async () => ({ ...main, storePath: "fixture", sessionId: "session", lifecycleRevision: null }),
      session: async () => ({ sessionId: "session", updatedAt: now }),
      post: async () => ({ status: "posted", delivered: false }),
      model: async (prompt, signal) => { returned.push(prompt.split("\n")[0]!); return handler(prompt, signal); },
    };
    service = new Service({ ...base, proactive: true, ...(layer10 ? { layer10 } : {}) }, port,
      layer10?.store ? { layer10: { root: layer10.store.root, create: layer10.store.provision === true } } : {});
    return service;
  }
  function close() { service?.close(); service = undefined; jobs.clear(); }
  async function runDue() {
    for (let guard = 0; guard < 40; guard++) {
      let next: [string, { job: Parameters<PluginServiceSchedulerV1["schedule"]>[0]; dueAt: number }] | undefined;
      for (const entry of jobs) {
        if (entry[1].dueAt <= now && (!next || entry[1].dueAt < next[1].dueAt)) next = entry;
      }
      if (!next) return;
      jobs.delete(next[0]);
      await next[1].job.run();
    }
    throw Error("runDue did not settle");
  }
  function turn(id: string, text: string, runId: string) {
    assert.ok(service);
    const ctx: TurnContext & { runId: string } = {
      ...main, requesterDeviceId: DEVICE, trigger: "user", runId, sessionId: "session",
    };
    service.prepare({ currentUserMessage: text, currentUserMessageId: id }, ctx);
    service.finish({ success: true, messages: [{ role: "user" }, { role: "assistant", stopReason: "stop" }] },
      { ...ctx, completedTurn: { sessionId: "session", entryId: "entry-" + runId } });
  }
  function previewRows(): PreviewRowSnapshot {
    const lulu = join(directory, "lulu");
    const zeros = { turns: 0, pending: 0, stopped: 0, marks: 0, attempts: 0 };
    let names: string[] = [];
    try { names = readdirSync(lulu); } catch { return zeros; }
    const file = names.find((name) => name.endsWith(".db") && !name.startsWith("reminders-"));
    if (!file) return zeros;
    const db = new DatabaseSync(join(lulu, file), { readOnly: true });
    try {
      const has = (table: string) => !!db.prepare(
        "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(table);
      const count = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
      return {
        turns: has("turns") ? count("SELECT count(*) AS n FROM turns") : 0,
        pending: has("turns") ? count("SELECT count(*) AS n FROM turns WHERE pending=1") : 0,
        stopped: has("interests") ? count("SELECT count(*) AS n FROM interests WHERE state='stopped'") : 0,
        marks: has("marks") ? count("SELECT count(*) AS n FROM marks") : 0,
        attempts: has("attempts") ? count("SELECT count(*) AS n FROM attempts") : 0,
      };
    } finally { db.close(); }
  }
  t.after(() => { close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    make, close, runDue, turn, previewRows, returned,
    advance: (ms: number) => { now += ms; },
    setPreviewChanges: (changes: { action: string; topic: string; excerpt: string }[]) => { previewChanges = changes; },
  };
}

const layer10Root = () => join(mkdtempSync(join(tmpdir(), "lulu-w13-f6-root-")), "layer10");

test("S7 F6: preview default (layer-10 off) still admits and consumes a preview turn", async (t) => {
  const r = stateRig(t);
  r.make(undefined);
  r.turn("m1", "我喜欢天文", "run-1");
  assert.deepEqual(r.previewRows(), { turns: 1, pending: 1, stopped: 0, marks: 0, attempts: 0 },
    "preview observe writes the pending turn as before");
  r.advance(5_000);
  await r.runDue();
  assert.deepEqual(r.previewRows(), { turns: 1, pending: 0, stopped: 0, marks: 0, attempts: 0 },
    "the preview observation releases its pending turn");
  assert.ok(r.returned.includes("LULU_OBSERVE"), "preview observation ran");
  assert.equal(r.returned.some((line) => line.startsWith("LULU_JOINT_OBSERVE_V1")), false);
});

test("S7 F6: layer-10 observation is the single writer and adds no preview pending rows", async (t) => {
  const r = stateRig(t);
  r.make({ observation: true, learning: false, store: { root: layer10Root(), provision: true } });
  r.turn("m1", "我喜欢天文", "run-1");
  assert.deepEqual(r.previewRows(), { turns: 0, pending: 0, stopped: 0, marks: 0, attempts: 0 },
    "layer-10 mode must not insert a preview turn/pending row");
  r.advance(5_000);
  await r.runDue();
  assert.equal(r.returned.filter((line) => line === "LULU_OBSERVE").length, 0,
    "preview observation was not called while layer-10 owns the turn");
  assert.equal(r.returned.filter((line) => line.startsWith("LULU_JOINT_OBSERVE_V1")).length, 1,
    "layer-10 observation handled the turn");
  assert.deepEqual(r.previewRows(), { turns: 0, pending: 0, stopped: 0, marks: 0, attempts: 0 },
    "no preview waiter is left behind");
});

test("S7 F6: pre-existing preview pending/stops/marks survive layer-10 takeover and a rollback", async (t) => {
  const r = stateRig(t);
  // Preview mode first: one applied stop (historical protection) and one
  // turn whose observation never resolves (pre-existing pending).
  r.make(undefined);
  r.setPreviewChanges([{ action: "stop", topic: "器材周报", excerpt: "停止关注器材周报" }]);
  r.turn("m1", "停止关注器材周报", "run-1");
  r.advance(5_000);
  await r.runDue();
  const previewObsBefore = r.returned.filter((line) => line === "LULU_OBSERVE").length;
  r.setPreviewChanges([]);
  r.turn("m2", "这条先保留，还没有核对结果", "run-2");
  r.advance(5_000);
  // Deliberately do not run the second preview observation job: it stays pending.
  const before = r.previewRows();
  assert.equal(before.turns, 2);
  assert.equal(before.pending, 1, "one pre-existing preview pending turn");
  assert.ok(before.marks >= 1, "the stop mark is preserved");

  // Layer-10 observation takes over on the same directory/store.
  r.close();
  r.make({ observation: true, learning: true, store: { root: layer10Root(), provision: true } });
  r.turn("m3", "第三句由 layer-10 观察", "run-3");
  r.advance(5_000);
  await r.runDue();
  assert.equal(r.returned.filter((line) => line.startsWith("LULU_JOINT_OBSERVE_V1")).length, 1);
  assert.equal(r.returned.filter((line) => line === "LULU_OBSERVE").length, previewObsBefore,
    "no preview observation ran while layer-10 owned the turn");
  const during = r.previewRows();
  assert.deepEqual(during, before, "layer-10 takeover neither consumed nor cleared historical preview state");

  // Roll back to preview: the old pending row still blocks preview openings
  // (review must not call the decide/verify model) and is not cleared.
  r.close();
  const preview = r.make(undefined);
  assert.deepEqual(r.previewRows(), before, "rollback leaves the historical rows untouched");
  const calls = r.returned.length;
  await preview.review();
  assert.equal(r.returned.length, calls, "pending preview protection blocks review without a model call");
  assert.deepEqual(r.previewRows(), before, "review did not clear the pending row");

  // A new preview-mode turn is still admitted (the preview writer works), and
  // the historical pending row remains; the new turn is independent.
  r.turn("m4", "回退后的新输入", "run-4");
  const after = r.previewRows();
  assert.equal(after.turns, before.turns + 1, "preview mode writes new turns again after rollback");
  assert.equal(after.pending, before.pending + 1, "the new preview turn is pending until its observation applies");
  assert.ok(after.stopped >= before.stopped && after.marks >= before.marks,
    "historical stops/marks are still intact after the rollback turn");
});

test("S7 F6: layer-10-mode inputs leave no orphan pending, so a later preview turn resolves normally", async (t) => {
  const r = stateRig(t);
  r.make({ observation: true, learning: false, store: { root: layer10Root(), provision: true } });
  for (let index = 0; index < 3; index++) {
    r.turn("l" + index, "layer-10 输入 " + index, "lrun-" + index);
    r.advance(5_000);
    await r.runDue();
  }
  assert.deepEqual(r.previewRows(), { turns: 0, pending: 0, stopped: 0, marks: 0, attempts: 0 },
    "three layer-10-mode turns created no preview rows at all");

  r.close();
  r.make(undefined);
  r.setPreviewChanges([]);
  r.turn("p1", "预览恢复后的输入", "prun-1");
  assert.equal(r.previewRows().turns, 1, "only the preview-mode turn is recorded");
  assert.equal(r.previewRows().pending, 1);
  r.advance(5_000);
  await r.runDue();
  assert.deepEqual(r.previewRows(), { turns: 1, pending: 0, stopped: 0, marks: 0, attempts: 0 },
    "the preview observation consumes its own turn; no orphan pending remains");
});


test("W13 migration ownership: W10 opening_invitation_evidence is an owned copied table", () => {
  assert.ok(OWNER_TABLES.w10.includes("opening_invitation_evidence"),
    "W12 full migration and rollback must copy the W10 visibility evidence table");
});

test("W13 W01/W09: formal start drains reflection recompute tasks once; periodic wake drains new ones; W09 leaves foreign/cleanup work",
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "lulu-w13-recompute-"));
    const root = join(directory, "layer10");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const nowRef = { at: 1_700_000_000_000 };
    const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
    const bindingEpoch = "b." + sha([OWNER, DEVICE, null, null, null]);
    const scopeRef = "lulu.scope." + sha([OWNER]);
    const file = join(root, bindingEpoch + ".db");
    const open = (create: boolean) => LayerStore.open({
      file, scopeRef, bindingEpoch, create, now: () => nowRef.at, busyTimeoutMs: 100, timeZone: "Asia/Shanghai",
    });
    const addRoot = (store: LayerStore, rootId: string) => store.transaction((tx) => {
      const recorded = tx.recordContribution({
        rootType: "research_source", rootId, rootVersion: "v1", purpose: "research", subjectId: "Q",
        factId: "fact-" + rootId, occurredAt: nowRef.at, expiresAt: nowRef.at + 60 * 86_400_000,
      });
      assert.equal(recorded.outcome, "applied", JSON.stringify(recorded));
      return recorded.evidence!;
    });
    const experience = {
      goal: "verify the total", baselineAction: "read_once", chosenAction: "read_three",
      actualAction: "read_three", result: { outcome: "improved", verified: true } as const,
      influence: ["tool_preference"] as const,
    };

    // Seed the store BEFORE the service starts: one experience loses support root a.
    const seed = open(true);
    try {
      const a = addRoot(seed, "recompute-a");
      const b = addRoot(seed, "recompute-b");
      const z = addRoot(seed, "recompute-z");
      const seedBook = new ReflectionBook(seed, { now: () => nowRef.at });
      assert.equal(seedBook.declareExperience({
        ...experience, experienceId: "exp-wire", conditions: { domain: "r" },
        supportGroups: [[a.id], [b.id]], stage: "trial",
      }).outcome, "applied");
      assert.equal(seedBook.declareExperience({
        ...experience, experienceId: "exp-wire-keep", conditions: { domain: "r" },
        supportGroups: [[z.id]], stage: "trial",
      }).outcome, "applied");
      // A foreign consumer's recompute task must never be claimed by W09.
      assert.equal(seed.enqueueTask("recompute", "control_target", "topic-x", 0, "control:stop"), 1);
      assert.equal(seed.revoke({ targetType: "evidence_root", targetId: "recompute-a", reason: "owner_withdraw" }).outcome, "applied");
      assert.equal(seed.tasks({
        kind: "recompute", targetType: "derived", targetId: "exp-wire", state: "pending",
      }).length, 1, "revocation enqueued a reflection recompute task");
      assert.equal(new ReflectionBook(seed, { now: () => nowRef.at }).experience("exp-wire"), undefined,
        "the old experience version is unusable before the driver runs");
    } finally { seed.close(); }

    const jobs = new Map<string, { job: Parameters<PluginServiceSchedulerV1["schedule"]>[0]; dueAt: number }>();
    const port: Port = {
      directory, signal: new AbortController().signal, now: () => nowRef.at,
      log: () => {},
      schedule: (job) => {
        const delay = "delayMs" in job ? job.delayMs : Math.max(0, job.atMs - nowRef.at);
        jobs.set(job.id, { job, dueAt: nowRef.at + delay });
      },
      capture: async () => ({ ...main, storePath: "fixture", sessionId: "session", lifecycleRevision: null }),
      session: async () => ({ sessionId: "session", updatedAt: nowRef.at }),
      post: async () => ({ status: "posted", delivered: false }),
      model: async () => ({ changes: [] }),
    };
    const service = new Service({
      ...base, layer10: { observation: true, reflection: true, store: { root, provision: true } },
    }, port, { layer10: { root, create: true } });
    t.after(() => { service.close(); rmSync(directory, { recursive: true, force: true }); });

    async function runDue() {
      for (let guard = 0; guard < 40; guard++) {
        let next: [string, { job: Parameters<PluginServiceSchedulerV1["schedule"]>[0]; dueAt: number }] | undefined;
        for (const entry of jobs) {
          if (entry[1].dueAt <= nowRef.at && (!next || entry[1].dueAt < next[1].dueAt)) next = entry;
        }
        if (!next) return;
        jobs.delete(next[0]);
        await next[1].job.run();
      }
      throw Error("runDue did not settle");
    }

    const inspect = open(false);
    try {
      const doneTasks = inspect.tasks({
        kind: "recompute", targetType: "derived", targetId: "exp-wire", state: "done",
      });
      assert.equal(doneTasks.length, 1, "the start driver settled the revoked experience task done");
      const rebuilt = new ReflectionBook(inspect, { now: () => nowRef.at }).experience("exp-wire");
      assert.ok(rebuilt, "the driver rebuilt the experience from the surviving independent group; note="
        + doneTasks[0]!.note + " stage=" + rebuilt?.stage);
      assert.equal(inspect.tasks({ kind: "recompute", targetType: "control_target", state: "pending" }).length, 1,
        "a foreign recompute task is left pending");
      // A cleanup task created after the W12 startup cleanup must be left for
      // W12 by the W09 driver (it never claims cleanup/foreign work).
      assert.equal(inspect.enqueueTask("cleanup", "evidence_root", "cleanup-wire", 0, "owner_forget"), 1);
      assert.ok(inspect.tasks({ kind: "cleanup", state: "pending" }).length >= 1);

      const repeat = service.recompute();
      assert.ok(repeat);
      assert.equal(repeat.claimed, 0, "a second run is a no-op");
      assert.equal(repeat.noop, true);
      assert.ok(inspect.tasks({ kind: "cleanup", state: "pending" }).length >= 1,
        "the W09 driver left the cleanup task for W12");

      // A revocation after start: the periodic wake must drain it.
      const c = addRoot(inspect, "recompute-c");
      const d = addRoot(inspect, "recompute-d");
      assert.equal(new ReflectionBook(inspect, { now: () => nowRef.at }).declareExperience({
        ...experience, experienceId: "exp-wire-2", conditions: { domain: "r" },
        supportGroups: [[c.id], [d.id]], stage: "trial",
      }).outcome, "applied");
      assert.equal(inspect.revoke({ targetType: "evidence_root", targetId: "recompute-c", reason: "owner_withdraw" }).outcome, "applied");
      assert.equal(inspect.tasks({
        kind: "recompute", targetType: "derived", targetId: "exp-wire-2", state: "pending",
      }).length, 1, "the new revocation created a pending task");
    } finally { inspect.close(); }

    nowRef.at += 31 * 60_000;
    await runDue();

    const after = open(false);
    try {
      assert.equal(after.tasks({
        kind: "recompute", targetType: "derived", targetId: "exp-wire-2", state: "done",
      }).length, 1, "the periodic lulu-recompute wake drained the new task");
      assert.equal(after.tasks({ kind: "recompute", targetType: "control_target", state: "pending" }).length, 1,
        "the periodic wake still left the foreign task untouched");
      // The periodic maintenance includes W12's expiry cleanup, so a pending
      // `cleanup` task is consumed by its owner (W12), while the W09 driver
      // alone (asserted above) leaves it for W12.
      assert.equal(after.tasks({ kind: "cleanup", state: "pending" }).length, 0,
        "the periodic W12 maintenance consumed the cleanup task");
      assert.ok(after.tasks({ kind: "cleanup", state: "done" }).length >= 1,
        "the cleanup task was settled done by W12, not deleted");
      const again = service.recompute();
      assert.ok(again);
      assert.equal(again.claimed, 0);
    } finally { after.close(); }
  });
