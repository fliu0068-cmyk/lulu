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
