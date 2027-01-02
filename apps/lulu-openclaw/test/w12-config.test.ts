import assert from "node:assert/strict";
import test from "node:test";
import {
  config, layer10BudgetLimits, layer10Capabilities, layer10Policy, layer10RetentionDefaults,
  type Config,
} from "../src/config.ts";
import {
  CapabilityBoard, capabilityReadiness, hostVersionCheck, nodeVersionSupported, type ReadinessFacts,
  type ReadinessCheck,
} from "../src/readiness.ts";

const device = "a".repeat(64);
function base(extra: Record<string, unknown> = {}) {
  return { enabled: true, ownerId: "owner-a", sessionKey: "agent:main:main", deviceId: device, ...extra };
}
const ok: ReadinessCheck = { ok: true };
function facts(extra: Partial<ReadinessFacts> = {}): ReadinessFacts {
  return {
    now: 1_000, host: ok, node: ok, manifest: ok, licenses: ok, lock: ok, model: ok,
    store: { ok: true, provisioned: true }, cleanup: { ok: true, state: "complete" },
    migration: { ok: true, state: "ok" }, search: ok, python: ok, openingHost: ok,
    channel: ok, externalDelivery: ok,
    ...extra,
  };
}
function readiness(c: Config, extra: Partial<ReadinessFacts> = {}) {
  return capabilityReadiness(c, facts(extra));
}
function one(c: Config, capability: string, extra: Partial<ReadinessFacts> = {}) {
  return readiness(c, extra).find((item) => item.capability === capability)!;
}

test("P10.d config: six capability switches default off and preview defaults stay strict", () => {
  const c = config(base())!;
  const effective = layer10Policy(c);
  assert.equal(effective.enabled, false);
  for (const capability of layer10Capabilities) assert.equal(effective.capabilities[capability], false);
  assert.equal(effective.budget.plannedModelTotal, 100);
  assert.equal(effective.budget.researchModel, 60);
  assert.equal(effective.budget.openingModel, 40);
  assert.equal(effective.budget.externalRead, 12);
  assert.equal(effective.budget.observationModel, null);
  // Without any new opening value, the preview default of two attempts remains.
  assert.equal(effective.budget.legacyDailyAttempts, 2);
  assert.equal(effective.budget.effectiveOpeningAttempt, 2);
  assert.deepEqual(effective.retention, layer10RetentionDefaults);
  assert.deepEqual(effective.query, { publicScope: [], timeWindows: [] });
  assert.equal(effective.store.provision, false);
});

test("P10.d config: the six capability switches are independent and default off", () => {
  for (const capability of layer10Capabilities) {
    const c = config(base({ layer10: { [capability]: true } }))!;
    const effective = layer10Policy(c);
    assert.equal(effective.enabled, true);
    for (const other of layer10Capabilities) assert.equal(effective.capabilities[other], other === capability);
  }
  // Missing new fields inside a new config object stay safe defaults.
  const c = config(base({ layer10: { observation: true } }))!;
  const effective = layer10Policy(c);
  assert.equal(effective.capabilities.learning, false);
  assert.equal(effective.budget.plannedModelTotal, 100);
  assert.equal(effective.budget.effectiveOpeningAttempt, 2);
});

test("P10.d config: dailyLimit 0/2/10 are accepted, 11/100/negative are rejected without truncation", () => {
  for (const value of [0, 2, 10]) {
    const c = config(base({ policy: { dailyLimit: value } }))!;
    const effective = layer10Policy(c);
    assert.equal(effective.budget.legacyDailyAttempts, value);
    assert.equal(effective.budget.effectiveOpeningAttempt, value);
    assert.ok(layer10Policy(c).revision >= 0);
  }
  for (const value of [11, 100, -1, -100]) {
    assert.throws(() => config(base({ policy: { dailyLimit: value } })), /Invalid Lulu configuration/);
    assert.throws(() => layer10Policy({ policy: { dailyLimit: value } } as never), /Invalid Lulu layer-10/);
  }
  // Old, stricter non-round values remain valid and are never widened.
  for (const value of [1, 3, 5, 7]) {
    const effective = layer10Policy(config(base({ policy: { dailyLimit: value } }))!);
    assert.equal(effective.budget.legacyDailyAttempts, value);
    assert.equal(effective.budget.effectiveOpeningAttempt, value);
  }
});

test("P10.d config: new openingAttempt accepts 0/2/10 only and keeps planned total 100 independent", () => {
  for (const value of [0, 2, 10]) {
    const effective = layer10Policy(config(base({ layer10: { opening: true, budget: { openingAttempt: value } } }))!);
    assert.equal(effective.budget.openingAttempt, value);
    assert.equal(effective.budget.plannedModelTotal, 100);
    assert.equal(effective.budget.legacyDailyAttempts, null);
    assert.equal(effective.budget.effectiveOpeningAttempt, value);
  }
  for (const value of [11, 100, -1, 3, 5]) {
    assert.throws(() => config(base({ layer10: { budget: { openingAttempt: value } } })), /Invalid Lulu configuration/);
    assert.throws(() => layer10Policy({ layer10: { budget: { openingAttempt: value } } } as never), /opening attempts per day|Invalid Lulu layer-10/);
  }
  // Both numbers are represented at once; neither substitutes the other.
  const both = layer10Policy(config(base({
    layer10: { opening: true, budget: { plannedModelTotal: 100, openingAttempt: 10, researchModel: 60, openingModel: 40 } },
  }))!);
  assert.deepEqual(layer10BudgetLimits(both), {
    researchModel: 60, openingModel: 40, plannedModel: 100, externalRead: 12, openingAttempt: 10,
    observationModel: null, legacyDailyAttempts: null,
  });
  assert.equal(both.budget.plannedModelTotal, 100);
  assert.equal(both.budget.effectiveOpeningAttempt, 10);
});

test("P10.d config: an older stricter policy.dailyLimit wins over a larger new openingAttempt", () => {
  const older = layer10Policy(config(base({ policy: { dailyLimit: 2 }, layer10: { opening: true, budget: { openingAttempt: 10 } } }))!);
  assert.equal(older.budget.legacyDailyAttempts, 2);
  assert.equal(older.budget.openingAttempt, 10);
  assert.equal(older.budget.effectiveOpeningAttempt, 2);
  const newer = layer10Policy(config(base({ policy: { dailyLimit: 10 }, layer10: { opening: true, budget: { openingAttempt: 2 } } }))!);
  assert.equal(newer.budget.legacyDailyAttempts, 10);
  assert.equal(newer.budget.effectiveOpeningAttempt, 2);
  const off = layer10Policy(config(base({ policy: { dailyLimit: 10 }, layer10: { opening: true, budget: { openingAttempt: 0 } } }))!);
  assert.equal(off.budget.effectiveOpeningAttempt, 0);
});

test("P10.d config: wrong major versions, out-of-range budgets and bad values are rejected", () => {
  const cases: Record<string, unknown>[] = [
    { layer10: { version: 2 } },
    { layer10: { budget: { version: 2 } } },
    { layer10: { budget: { plannedModelTotal: 101 } } },
    { layer10: { budget: { plannedModelTotal: -1 } } },
    { layer10: { budget: { researchModel: 61 } } },
    { layer10: { budget: { openingModel: 41 } } },
    { layer10: { budget: { externalRead: 13 } } },
    { layer10: { budget: { observationModel: -1 } } },
    { layer10: { retention: { interestExcerptDays: 8 } } },
    { layer10: { retention: { feedbackDays: 31 } } },
    { layer10: { retention: { researchExcerptDays: -1 } } },
    { layer10: { store: { root: "relative/path" } } },
    { layer10: { store: { root: "/private/store", provision: "yes" } } },
    { layer10: { observation: "yes" } },
    { layer10: { unknown: true } },
    { layer10: { query: { publicScope: ["bad\nterm"] } } },
    { layer10: { query: { publicScope: ["duplicate", "duplicate"] } } },
    { layer10: { query: { publicScope: ["1234567"] } } },
    { layer10: { query: { timeWindows: [{ startHour: 24, endHour: 8 }] } } },
    { layer10: { query: { timeWindows: [{ startHour: -1, endHour: 8 }] } } },
    { layer10: { query: { timeWindows: [{ startHour: 1 }] } } },
  ];
  for (const extra of cases) {
    assert.throws(() => config(base(extra)), `expected rejection: ${JSON.stringify(extra)}`);
  }
  // No truncation: an invalid budget aborts the whole configuration.
  assert.throws(() => layer10Policy({ layer10: { observation: true, budget: { plannedModelTotal: 101 } } } as never));
});

test("P10.d config: query scope, read windows, store root and observation cap are representable", () => {
  const c = config(base({
    layer10: {
      observation: true, learning: true, research: true, reflection: true, opening: true, weixin_delivery: false,
      budget: { observationModel: 50 },
      query: { publicScope: ["acoustics", "language models"], timeWindows: [{ startHour: 22, endHour: 8 }, { startHour: 0, endHour: 0 }] },
      retention: { interestExcerptDays: 3, researchExcerptDays: 7, draftDays: 1, suggestionDays: 2, feedbackDays: 5 },
      store: { root: "/private/lulu-store", provision: true },
    },
  }))!;
  const effective = layer10Policy(c);
  assert.equal(effective.capabilities.weixin_delivery, false);
  assert.equal(effective.budget.observationModel, 50);
  assert.deepEqual(effective.query.publicScope, ["acoustics", "language models"]);
  assert.deepEqual(effective.query.timeWindows, [{ startHour: 22, endHour: 8 }, { startHour: 0, endHour: 0 }]);
  assert.equal(effective.retention.interestExcerptDays, 3);
  assert.deepEqual(effective.store, { root: "/private/lulu-store", provision: true });
  // The revision is a stable non-negative integer and changes with the config.
  assert.equal(effective.revision, layer10Policy(c).revision);
  assert.notEqual(effective.revision, layer10Policy(config(base())!).revision);
});

test("P10.d readiness: all capabilities are disabled by default and keep reasons separate", () => {
  const c = config(base())!;
  for (const item of readiness(c)) {
    assert.equal(item.state, "disabled");
    assert.equal(item.reason, "capability_switch_off");
    assert.equal(item.nextCondition, null);
    assert.equal(item.revision, layer10Policy(c).revision);
  }
});

test("P10.d readiness: local learning, research, reflection and opening report blocked/degraded/ready independently", () => {
  const c = config(base({
    layer10: {
      observation: true, learning: true, research: true, reflection: true, opening: true,
      query: { publicScope: ["acoustics"], timeWindows: [{ startHour: 22, endHour: 8 }] },
    },
  }))!;
  assert.equal(one(c, "observation").state, "ready");
  assert.equal(one(c, "learning").state, "ready");
  assert.equal(one(c, "research").state, "ready");
  assert.equal(one(c, "reflection").state, "ready");
  assert.equal(one(c, "opening").state, "ready");

  // Learning depends on the observation switch; turning research off does not
  // grant it anything.
  const noObservation = config(base({ layer10: { learning: true } }))!;
  assert.equal(one(noObservation, "learning").state, "blocked");
  assert.equal(one(noObservation, "learning").reason, "requires_observation");

  const noSearch = readiness(c, { search: { ok: false, reason: "search_unavailable" } });
  assert.equal(noSearch.find((item) => item.capability === "research")!.state, "blocked");
  const scopeMissing = config(base({
    layer10: { research: true, query: { timeWindows: [{ startHour: 22, endHour: 8 }] } },
  }))!;
  assert.equal(one(scopeMissing, "research").reason, "public_query_scope_unset");
  const windowMissing = config(base({
    layer10: { research: true, query: { publicScope: ["acoustics"] } },
  }))!;
  assert.equal(one(windowMissing, "research").reason, "read_window_unset");

  const noPython = readiness(c, { python: { ok: false, reason: "python_unavailable" } });
  assert.equal(noPython.find((item) => item.capability === "research")!.state, "degraded");
  assert.equal(noPython.find((item) => item.capability === "research")!.nextCondition, "verify_python_manifest");
  assert.equal(noPython.find((item) => item.capability === "reflection")!.state, "degraded");
  assert.equal(noPython.find((item) => item.capability === "observation")!.state, "ready");
  assert.equal(noPython.find((item) => item.capability === "learning")!.state, "ready");

  const noOpeningHost = readiness(c, { openingHost: { ok: false, reason: "opening_host_unavailable" } });
  assert.equal(noOpeningHost.find((item) => item.capability === "opening")!.state, "blocked");
  assert.equal(noOpeningHost.find((item) => item.capability === "opening")!.nextCondition, "configure_opening_timing_and_prompt");
});

test("P10.d readiness: host, node, manifest, licenses, lock, store, cleanup and migration gate every capability", () => {
  const c = config(base({ layer10: { observation: true, opening: true } }))!;
  const cases: [Partial<ReadinessFacts>, string][] = [
    [{ host: { ok: false, reason: "host_version_mismatch" } }, "host_version_mismatch"],
    [{ node: { ok: false, reason: "node_version_unsupported" } }, "node_version_unsupported"],
    [{ manifest: { ok: false, reason: "manifest_unverified" } }, "manifest_unverified"],
    [{ licenses: { ok: false, reason: "licenses_unverified" } }, "licenses_unverified"],
    [{ lock: { ok: false, reason: "writer_unclear" } }, "writer_unclear"],
    [{ model: { ok: false, reason: "model_unavailable" } }, "model_unavailable"],
    [{ store: { ok: false, reason: "store_unavailable" } }, "store_unavailable"],
    [{ cleanup: { ok: false, state: "clearing", reason: "cleanup_incomplete" } }, "cleanup_incomplete"],
    [{ cleanup: { ok: false, state: "partial", reason: "cleanup_incomplete" } }, "cleanup_incomplete"],
    [{ migration: { ok: false, state: "pending", reason: "migration_incomplete" } }, "migration_incomplete"],
  ];
  for (const [extra, reason] of cases) {
    for (const capability of ["observation", "opening"]) {
      const item = one(c, capability, extra);
      assert.equal(item.state, "blocked", `${capability} with ${reason}`);
      assert.equal(item.reason, reason);
      assert.ok(item.nextCondition);
    }
  }
  assert.equal(hostVersionCheck("2026.12.23", "2026.12.23").ok, true);
  assert.equal(hostVersionCheck("2026.12.24", "2026.12.23").ok, false);
  assert.equal(nodeVersionSupported("24.16.0"), true);
  assert.equal(nodeVersionSupported("24.15.9"), false);
  assert.equal(nodeVersionSupported("25.0.0"), false);
  assert.equal(nodeVersionSupported("26.1.0"), true);
});

test("P10.d readiness: weixin delivery is closed by default and needs a separately verified host queue", () => {
  const closed = config(base({ layer10: { weixin_delivery: true } }))!;
  assert.equal(one(closed, "weixin_delivery").state, "blocked");
  assert.equal(one(closed, "weixin_delivery").reason, "channel_not_bound");

  const configured = config(base({
    proactive: true, deliver: true, weixin: { channel: "openclaw-weixin", accountId: "bot", senderId: "owner@im.wechat" },
    layer10: { weixin_delivery: true },
  }))!;
  assert.equal(one(configured, "weixin_delivery", { externalDelivery: undefined }).state, "blocked");
  assert.equal(one(configured, "weixin_delivery", { externalDelivery: undefined }).reason, "external_delivery_unverified");
  const approved = one(configured, "weixin_delivery", {});
  assert.equal(approved.state, "ready");
  assert.equal(approved.reason, null);
});

test("P10.d readiness: since is stable while state is unchanged and revision follows config", () => {
  const c = config(base({ layer10: { observation: true } }))!;
  const board = new CapabilityBoard();
  const first = board.evaluate(c, facts({ now: 1_000 })).find((item) => item.capability === "observation")!;
  assert.equal(first.state, "ready");
  assert.equal(first.since, 1_000);
  const second = board.evaluate(c, facts({ now: 2_000 })).find((item) => item.capability === "observation")!;
  assert.equal(second.since, 1_000);
  const blocked = board.evaluate(c, facts({ now: 3_000, store: { ok: false, reason: "store_unavailable" } }))
    .find((item) => item.capability === "observation")!;
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.since, 3_000);
  assert.equal(blocked.revision, first.revision);
  assert.equal(board.ready("observation"), false);
  const other = config(base({ layer10: { observation: true, research: true } }))!;
  const changed = board.evaluate(other, facts({ now: 4_000 })).find((item) => item.capability === "observation")!;
  assert.notEqual(changed.revision, first.revision);
  // The preview service readiness marker and per-capability readiness are
  // separate: no capability state is stored in the launch marker.
  assert.equal(board.status().length, 6);
});

test("P10.d config/readiness: observation.v2 and its restricted host tools are declared only when enabled", () => {
  const off = layer10Policy(config(base())!);
  assert.equal(off.observation.format, "observation.v2");
  assert.deepEqual(off.observation.hostTools, []);
  const on = config(base({ layer10: { observation: true } }))!;
  const effective = layer10Policy(on);
  assert.equal(effective.observation.format, "observation.v2");
  assert.deepEqual(effective.observation.hostTools, [
    "lulu_request_delegation", "lulu_answer_clarification", "lulu_owner_status",
  ]);
  // A host that cannot register/allowlist the tools or speak the same
  // protocol blocks observation readiness; unrelated capabilities are not
  // silently switched on by the probe.
  const noTools = one(on, "observation", { tools: { ok: false, reason: "host_tools_unavailable" } });
  assert.equal(noTools.state, "blocked");
  assert.equal(noTools.reason, "host_tools_unavailable");
  assert.equal(noTools.nextCondition, "register_observation_v2_tools");
  const noProtocol = one(on, "observation", {
    observationProtocol: { ok: false, reason: "observation_protocol_unavailable" },
  });
  assert.equal(noProtocol.state, "blocked");
  assert.equal(noProtocol.nextCondition, "verify_observation_v2_protocol");
  assert.equal(one(on, "research").state, "disabled");
  // The facts are optional probes; existing callers with no probe facts keep
  // their previous readiness result.
  assert.equal(one(on, "observation").state, "ready");
});
