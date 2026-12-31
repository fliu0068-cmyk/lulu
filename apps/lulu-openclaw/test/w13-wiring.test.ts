// W13 wiring: the formal `learning` switch is independent from joint
// observation, and the observation catalog is derived from verified W03
// subscriptions. E1 only: temporary SQLite, fixed clock, scripted model.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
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
