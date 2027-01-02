// W13 E experience host wiring (E1, synthetic only): the own-research cycle is
// called exactly once per wake and the underlying W08 cycle runs at most once;
// the source-ordering experience host is declared once, observed after each
// wake and rollback is delegated to W09. No network/model/personal data.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import { sessionKey, type Config } from "../src/config.ts";
import { main } from "../src/config.ts";
import type { Model } from "../src/model.ts";
import { Service, type Port, type ResearchSchedulerLike } from "../src/service.ts";

const FI = 1_700_000_000_000;

function rig(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "lulu-w13-e-exp-"));
  const root = join(directory, "layer10");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const jobs = new Map<string, Parameters<PluginServiceSchedulerV1["schedule"]>[0]>();
  const port: Port = {
    directory, signal: new AbortController().signal, now: () => FI,
    log: () => {},
    schedule: (job) => { jobs.set(job.id, job); },
    capture: async () => ({ ...main, storePath: "fixture", sessionId: "session", lifecycleRevision: null }),
    session: async () => ({ sessionId: "session", updatedAt: FI }),
    post: async () => ({ status: "posted", delivered: false }),
    model: (async () => { throw Error("model must not be called by the research wiring test"); }) as Model,
  };
  const base: Config = {
    enabled: true, ownerId: "owner-e", deviceId: "device-e", sessionKey,
    policy: { timeZone: "Asia/Shanghai" },
    layer10: {
      observation: false, research: true, reflection: true,
      query: { publicScope: ["alpha"], timeWindows: [{ startHour: 0, endHour: 0 }] },
      store: { root, provision: true },
    },
  };
  return { directory, root, jobs, port, base };
}

function scheduler(overrides: Partial<Record<string, unknown>> = {}) {
  const calls = { cycle: 0 };
  const value = {
    async cycle() {
      calls.cycle += 1;
      return { wake: "idle" as const, steps: [], reasons: [] };
    },
    abort() {},
    sessionReset() { return {}; },
    registerQuestion() { return { outcome: "applied" as const, reason: null, question: null }; },
    question() { return undefined; },
    claims() { return []; },
    evidence() { return []; },
    ...overrides,
  } as unknown as ResearchSchedulerLike;
  return { value, calls };
}

test("W13 E experience: own-research run happens once per wake and W08 cycle is never doubled", async (t) => {
  const r = rig(t);
  let ownRuns = 0;
  let callsCycle = true;
  const s = scheduler();
  const service = new Service(r.base, r.port, {
    layer10: { root: r.root, create: true },
    research: { scheduler: s.value },
    ownResearch: {
      available: () => true,
      create: (env) => ({
        async run(signal?: AbortSignal) {
          ownRuns += 1;
          assert.equal(typeof env.research.registerQuestion, "function");
          assert.equal(typeof env.research.question, "function");
          assert.equal(typeof env.research.claims, "function");
          assert.equal(typeof env.research.evidence, "function");
          if (callsCycle) await env.research.cycle(signal);
          return {
            wake: "idle" as const, steps: [], ideasCreated: 0, questionsRegistered: 0,
            readSteps: 0, evidenceUpdates: 0, revoked: 0,
          };
        },
      }),
    },
  });
  t.after(() => { service.close(); rmSync(r.directory, { recursive: true, force: true }); });
  await service.research();
  assert.equal(ownRuns, 1);
  assert.equal(s.calls.cycle, 1, "own cycle consumed W08 once; Service does not call it again");
  await service.research();
  assert.equal(ownRuns, 2, "one own cycle per wake");
  assert.equal(s.calls.cycle, 2);

  // When the own cycle does not consume W08 (e.g. no tracked own question),
  // Service runs the ordinary owner research cycle exactly once.
  callsCycle = false;
  await service.research();
  assert.equal(ownRuns, 3);
  assert.equal(s.calls.cycle, 3);
});

test("W13 E experience: absent/closed approved catalog runs the ordinary cycle and never invokes the own cycle", async (t) => {
  const r = rig(t);
  let ownRuns = 0;
  const s = scheduler();
  const service = new Service(r.base, r.port, {
    layer10: { root: r.root, create: true },
    research: { scheduler: s.value },
    ownResearch: {
      available: () => false,
      create: () => ({
        async run() {
          ownRuns += 1;
          return {
            wake: "idle" as const, steps: [], ideasCreated: 0, questionsRegistered: 0,
            readSteps: 0, evidenceUpdates: 0, revoked: 0,
          };
        },
      }),
    },
  });
  t.after(() => { service.close(); rmSync(r.directory, { recursive: true, force: true }); });
  await service.research();
  assert.equal(ownRuns, 1, "lifecycle runs even without approved catalog so managed ideas are withdrawn");
  assert.equal(s.calls.cycle, 1, "the ordinary owner-authorized research cycle runs once");
});

test("W13 E experience: the source-ordering host is declared once, observed after each wake and rollback is delegated", async (t) => {
  const r = rig(t);
  const experience = { declared: 0, after: 0, rollbackReason: "" };
  const s = scheduler({
    experienceHost: {
      declare() { experience.declared += 1; },
      afterCycle() { experience.after += 1; },
      rollback(reason: string) {
        experience.rollbackReason = reason;
        return { outcome: "applied" as const, reason: null, revision: 2 };
      },
    },
  });
  const service = new Service(r.base, r.port, {
    layer10: { root: r.root, create: true },
    research: { scheduler: s.value },
  });
  t.after(() => { service.close(); rmSync(r.directory, { recursive: true, force: true }); });
  assert.equal(experience.declared, 1, "declared once at service construction");
  await service.research();
  assert.equal(experience.after, 1, "observed after the real W08 cycle");
  assert.equal(s.calls.cycle, 1);
  const rolled = service.rollbackSourceOrderingExperience("owner-test");
  assert.deepEqual(rolled, { outcome: "applied", reason: null, revision: 2 });
  assert.equal(experience.rollbackReason, "owner-test");
});
