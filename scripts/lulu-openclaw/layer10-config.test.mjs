import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildConfig, createProfile } from "./profile.mjs";
import { config, layer10Policy } from "../../apps/lulu-openclaw/src/config.ts";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../../apps/lulu-openclaw/openclaw.plugin.json", import.meta.url)), "utf8"));
const base = {
  deviceId: "a".repeat(64), ownerId: "owner", port: 23855,
  model: { baseUrl: "http://127.0.0.1:23856/v1", id: "fixture" },
};
const pluginConfig = (input) => buildConfig("/tmp/lulu-layer10-config-fixture", input).plugins.entries.lulu.config;
const pluginSchema = () => manifest.configSchema;

test("P10.d generator/manifest/parser/policy agree on dailyLimit 0/2/10 and reject 11/100/negative", () => {
  for (const value of [0, 2, 10]) {
    const cfg = pluginConfig({ ...base, policy: { dailyLimit: value } });
    const parsed = config(cfg);
    assert.ok(parsed, "generated config must parse");
    assert.equal(layer10Policy(parsed).budget.legacyDailyAttempts, value);
  }
  for (const value of [11, 100, -1]) {
    assert.throws(() => buildConfig("/tmp/lulu-layer10-config-fixture", { ...base, policy: { dailyLimit: value } }),
      /Invalid initiative policy|Invalid Lulu configuration|Invalid Lulu layer-10/, `generator must reject dailyLimit ${value}`);
    assert.throws(() => config({ enabled: true, ownerId: "owner", deviceId: base.deviceId, sessionKey: "agent:main:main", policy: { dailyLimit: value } }),
      /Invalid Lulu configuration/, `parser must refuse dailyLimit ${value}`);
    assert.throws(() => layer10Policy({ policy: { dailyLimit: value } }), /Invalid Lulu layer-10/, "policy must reject");
  }
  assert.equal(pluginSchema().properties.policy.properties.dailyLimit.maximum, 10);
  assert.equal(pluginSchema().properties.policy.properties.dailyLimit.minimum, 0);
});

test("P10.d generator/manifest/parser/policy agree on layer10.budget.openingAttempt 0/2/10", () => {
  for (const value of [0, 2, 10]) {
    const cfg = pluginConfig({ ...base, layer10: { opening: true, budget: { openingAttempt: value, plannedModelTotal: 100 } } });
    const parsed = config(cfg);
    assert.ok(parsed);
    const effective = layer10Policy(parsed);
    assert.equal(effective.budget.openingAttempt, value);
    assert.equal(effective.budget.plannedModelTotal, 100);
    assert.equal(effective.capabilities.opening, true);
  }
  for (const value of [11, 100, -1, 3]) {
    assert.throws(() => buildConfig("/tmp/lulu-layer10-config-fixture", { ...base, layer10: { budget: { openingAttempt: value } } }),
      /opening attempts per day|Invalid Lulu layer-10/, `generator must reject openingAttempt ${value}`);
    assert.throws(() => config({ ...pluginConfig({ ...base }), ownerId: "owner", deviceId: base.deviceId, enabled: true, sessionKey: "agent:main:main", layer10: { budget: { openingAttempt: value } } }),
      /Invalid Lulu configuration/, `parser must reject openingAttempt ${value}`);
    assert.throws(() => layer10Policy({ layer10: { budget: { openingAttempt: value } } }), /opening attempts per day/);
  }
  assert.deepEqual(pluginSchema().properties.layer10.properties.budget.properties.openingAttempt.enum, [0, 2, 10]);
  assert.equal(pluginSchema().properties.layer10.properties.budget.properties.plannedModelTotal.maximum, 100);
  assert.equal(pluginSchema().properties.layer10.properties.budget.properties.researchModel.maximum, 60);
  assert.equal(pluginSchema().properties.layer10.properties.budget.properties.openingModel.maximum, 40);
});

test("P10.d generator/manifest/parser: new fields are optional, capabilities default off, wrong major version rejected", () => {
  const cfg = pluginConfig(base);
  assert.equal(cfg.layer10, undefined);
  const parsed = config(cfg);
  assert.ok(parsed);
  const effective = layer10Policy(parsed);
  assert.equal(effective.enabled, false);
  for (const capability of ["observation", "learning", "research", "reflection", "opening", "weixin_delivery"]) {
    assert.equal(effective.capabilities[capability], false);
  }
  // A generated profile with the new config round-trips through the manifest.
  const only = pluginConfig({ ...base, layer10: { observation: true } });
  const onlyParsed = config(only);
  assert.ok(onlyParsed);
  assert.equal(layer10Policy(onlyParsed).capabilities.observation, true);
  assert.equal(layer10Policy(onlyParsed).capabilities.research, false);

  for (const bad of [{ layer10: { version: 2 } }, { layer10: { budget: { version: 2 } } }]) {
    assert.throws(() => buildConfig("/tmp/lulu-layer10-config-fixture", { ...base, ...bad }), /major version|Invalid Lulu layer-10/);
    assert.throws(() => config({ ...pluginConfig(base), ownerId: "owner", deviceId: base.deviceId, enabled: true, sessionKey: "agent:main:main", ...bad }),
      /Invalid Lulu configuration/);
  }
  // Strict older profile keeps its stricter limit even with a wider new field.
  const stricter = config(pluginConfig({ ...base, policy: { dailyLimit: 2 }, layer10: { opening: true, budget: { openingAttempt: 10 } } }));
  assert.ok(stricter);
  assert.equal(layer10Policy(stricter).budget.effectiveOpeningAttempt, 2);
});

test("P10.d generator creates a fresh profile carrying the layer-10 config and rejects invalid values before any directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "lulu-w12-gen-"));
  try {
    const target = join(dir, "profile");
    createProfile(target, {
      ...base,
      layer10: {
        observation: true, opening: true,
        budget: { plannedModelTotal: 100, openingAttempt: 10 },
        query: { publicScope: ["acoustics"], timeWindows: [{ startHour: 22, endHour: 8 }] },
        store: { root: join(dir, "private-store"), provision: false },
      },
    });
    const marker = JSON.parse(readFileSync(join(target, "lulu-profile.json"), "utf8"));
    assert.equal(marker.format, 1);
    assert.equal(marker.input.layer10.observation, true);
    const generated = JSON.parse(readFileSync(join(target, "state/openclaw.json"), "utf8"));
    const parsed = config(generated.plugins.entries.lulu.config);
    assert.ok(parsed);
    const effective = layer10Policy(parsed);
    assert.equal(effective.capabilities.opening, true);
    assert.equal(effective.budget.effectiveOpeningAttempt, 10);
    assert.deepEqual(effective.store.root, join(dir, "private-store"));

    const rejected = join(dir, "rejected");
    assert.throws(() => createProfile(rejected, { ...base, layer10: { budget: { openingAttempt: 100 } } }));
    assert.equal(existsSync(join(rejected, "lulu-profile.json")), false, "no partial profile is created");
    assert.equal(existsSync(rejected), false, "no profile directory is created for an invalid config");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P10.d generator/manifest: observation.v2 restricted tools are declared and allowlisted only with observation", () => {
  const tools = ["lulu_request_delegation", "lulu_answer_clarification", "lulu_owner_status"];
  for (const name of tools) {
    assert.ok(manifest.contracts.tools.includes(name), "manifest declares " + name);
    assert.equal(manifest.toolMetadata[name].optional, true);
  }
  const off = buildConfig("/tmp/lulu-layer10-config-fixture", base);
  assert.deepEqual(off.tools.allow.filter((name) => tools.includes(name)), []);
  assert.deepEqual(off.tools.gatewayPolicy.allow.filter((name) => tools.includes(name)), []);
  const on = buildConfig("/tmp/lulu-layer10-config-fixture", { ...base, layer10: { observation: true } });
  assert.deepEqual(on.tools.allow.filter((name) => tools.includes(name)), tools);
  assert.deepEqual(on.tools.gatewayPolicy.allow.filter((name) => tools.includes(name)), tools);
  // The generated profile still parses; the new switch is the existing
  // observation capability, not a new preview-capability default.
  assert.ok(config(on.plugins.entries.lulu.config));
  assert.equal(layer10Policy(config(on.plugins.entries.lulu.config)).observation.format, "observation.v2");
  // A non-observation layer-10 capability does not get the tools.
  const researchOnly = buildConfig("/tmp/lulu-layer10-config-fixture", {
    ...base, layer10: { research: true },
  });
  assert.deepEqual(researchOnly.tools.allow.filter((name) => tools.includes(name)), []);
});
