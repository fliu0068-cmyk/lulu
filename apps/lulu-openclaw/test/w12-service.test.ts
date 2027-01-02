import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { config } from "../src/config.ts";
import { assertRedacted } from "../src/status/diagnostics.ts";
import { Service, type Port } from "../src/service.ts";
import { privateDir, startAt } from "../core/test/store-support.ts";

const device = "a".repeat(64);

function rig(t: Parameters<typeof privateDir>[0], layer10: Record<string, unknown>, policy: Record<string, unknown> = {}) {
  const directory = privateDir(t, "lulu-w12-service-");
  const file = join(directory, "layer10.db");
  let now = startAt;
  const scheduled: string[] = [];
  const logs: string[] = [];
  const port = {
    directory, signal: new AbortController().signal, now: () => now,
    log: (event: string) => { logs.push(event); },
    schedule: (job: { id: string }) => { scheduled.push(job.id); },
    capture: async () => undefined,
    session: async () => undefined,
    post: async () => ({ status: "skipped" }),
    model: async () => ({}),
  } as unknown as Port;
  const c = config({
    enabled: true, ownerId: "owner-a", deviceId: device, sessionKey: "agent:main:main",
    proactive: false, policy, layer10,
  })!;
  let researchCalls = 0;
  let openingCalls = 0;
  const service = new Service(c, port, {
    layer10: { file, create: true },
    research: {
      scheduler: {
        cycle: async () => { researchCalls++; throw Error("research must be gated"); },
        abort: () => {}, sessionReset: () => {},
      },
    },
    openings: {
      scheduler: {
        cycle: async () => { openingCalls++; throw Error("openings must be gated"); },
        abort: () => {}, sessionReset: () => ({ proposalsWithdrawn: 0 }),
      },
    },
  });
  t.after(() => service.close());
  return { directory, file, service, scheduled, logs, count: () => ({ researchCalls, openingCalls }) };
}

test("W12 service wiring configures W04 budget from parsed layer-10 config and runs startup cleanup", (t) => {
  const { service } = rig(t, {
    observation: true,
    budget: { researchModel: 5, openingModel: 2, plannedModelTotal: 9, externalRead: 1, openingAttempt: 2, observationModel: 4 },
  }, { dailyLimit: 10 });
  const handle = service.layer10State();
  assert.equal(handle?.available, true);
  const facts = service.layer10Facts();
  assert.equal(facts.store?.ok, true);
  assert.equal(service.cleanup()?.state, "complete");
  // Read the copied effective limits from the W01 store.
  // Access the live store through the public owner query/readiness surface.
  const diagnostics = service.diagnostics();
  assert.ok(diagnostics);
  assertRedacted(diagnostics);
  // The budget ledger is configured: an owner query can see the limits.
  const bindingEpoch = service.layer10State()?.bindingEpoch;
  assert.ok(bindingEpoch, "the observer exposes its binding epoch");
  const owner = service.ownerStatus({ ownerVerified: true, bindingEpoch });
  assert.equal(owner.outcome, "applied");
  const research = owner.view?.usage.meters.find((meter) => meter.meter === "research_model");
  assert.equal(research?.limit, 5);
  const planned = owner.view?.usage.meters.find((meter) => meter.meter === "planned_model");
  assert.equal(planned?.limit, 9);
  const external = owner.view?.usage.meters.find((meter) => meter.meter === "external_read");
  assert.equal(external?.limit, 1);
  const observation = owner.view?.usage.meters.find((meter) => meter.meter === "observation_model");
  assert.equal(observation?.limit, 4);
  const attempt = owner.view?.usage.meters.find((meter) => meter.meter === "opening_attempt");
  assert.equal(attempt?.limit, 2, "new opening limit is effective");
  assert.equal(owner.view?.usage.openingAttempts.legacy, 10, "legacy dailyLimit is separately visible");
});

test("W12 service readiness gates capabilities, keeps tests injectable and exposes owner-only redacted status", async (t) => {
  const { service, file } = rig(t, {
    observation: true, learning: true, research: false, opening: false,
    query: { publicScope: ["acoustics"], timeWindows: [{ startHour: 22, endHour: 8 }] },
  });
  const ok = { ok: true };
  const statuses = service.capabilityReadiness({
    host: ok, node: ok, manifest: ok, licenses: ok, lock: ok, model: ok, search: ok, python: ok,
    openingHost: ok, channel: ok, externalDelivery: ok,
  });
  const state = (capability: string) => statuses.find((item) => item.capability === capability);
  assert.equal(state("observation")?.state, "ready");
  assert.equal(state("learning")?.state, "ready");
  assert.equal(state("research")?.state, "disabled");
  assert.equal(state("opening")?.state, "disabled");
  assert.equal(state("reflection")?.state, "disabled");
  assert.equal(state("weixin_delivery")?.state, "disabled");
  // Options injected by tests are not executed for a formally disabled capability.
  assert.equal(await service.research(), undefined);
  assert.equal(await service.openings(), undefined);
  // Owner query returns nothing for an unverified caller and redacted counters otherwise.
  assert.equal(service.ownerStatus({ ownerVerified: false }).view, null);
  const bindingEpoch = service.layer10State()?.bindingEpoch;
  const owner = service.ownerStatus({ ownerVerified: true, bindingEpoch });
  assert.equal(owner.outcome, "applied");
  assert.equal(owner.view?.capabilities.some((item) => item.capability === "observation" && item.state === "ready"), true);
  const diagnostics = service.diagnostics();
  assert.ok(diagnostics?.readOnly);
  assertRedacted(diagnostics, [file, "owner-a", device, "synthetic"]);
  assert.equal(JSON.stringify(diagnostics).includes(file), false, "diagnostics never expose a path");
});

test("W12 review: an evaluated blocked readiness state stops research and opening execution", async (t) => {
  const { service, count } = rig(t, { observation: true, learning: true, research: true, opening: true });
  const ok = { ok: true };
  const statuses = service.capabilityReadiness({
    host: ok, node: ok, manifest: ok, licenses: ok, lock: ok, model: ok, search: ok, python: ok,
    openingHost: ok, channel: ok, externalDelivery: ok,
    cleanup: { ok: false, state: "partial", reason: "cleanup_incomplete" },
  });
  assert.equal(statuses.find((item) => item.capability === "research")?.state, "blocked");
  assert.equal(statuses.find((item) => item.capability === "opening")?.state, "blocked");
  assert.equal(await service.research(), undefined);
  assert.equal(await service.openings(), undefined);
  assert.deepEqual(count(), { researchCalls: 0, openingCalls: 0 });
});

test("W12 review: an unfinished migration blocks optional execution before a host evaluates readiness", async (t) => {
  const { file, service, count } = rig(t, { observation: true, research: true, opening: true });
  const db = new DatabaseSync(file);
  try {
    db.prepare(`INSERT INTO w12_migration
      (migration_id, source_fingerprint, source_version, target_version, phase, plan_json, created_at, updated_at)
      VALUES ('mig-review', 'fingerprint', 'source', 'target', 'cutover', '{}', ?, ?)`).run(startAt, startAt);
  } finally {
    db.close();
  }
  assert.equal(service.layer10Facts().migration?.ok, false);
  assert.equal(await service.research(), undefined);
  assert.equal(await service.openings(), undefined);
  assert.deepEqual(count(), { researchCalls: 0, openingCalls: 0 });
});
