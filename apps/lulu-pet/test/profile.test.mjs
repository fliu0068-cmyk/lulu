import { strict as assert } from "node:assert";
import { chmodSync, linkSync, readFileSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { deviceStorage, isPaired, openProfile, parseRoute } from "../profile.mjs";
import { fixture } from "./fixture.mjs";

test("operator and PDF device have different identities on one fixed, credential-free route", t => {
  const p = fixture(t);
  assert.notEqual(p.operator.deviceId, p.node.deviceId);
  assert.equal(openProfile({ LULU_PET_HOME: p.dir }).operator.deviceId, p.operator.deviceId);
  assert.equal(parseRoute("wss://gateway.example", p.sessionKey).url, "wss://gateway.example/");
  assert.throws(() => openProfile({ LULU_PET_HOME: p.dir, LULU_GATEWAY_URL: "wss://other.example" }));
  assert.throws(() => openProfile({ LULU_PET_HOME: p.dir, LULU_PET_SESSION: "agent:alias:main" }));
  for (const url of ["ws://example.org", "ws://localhost:8080", "https://example.org",
    "wss://example.org/private", "wss://name:pass@example.org", "wss://example.org?token=wrong"]) {
    assert.throws(() => parseRoute(url, p.sessionKey));
  }
  assert.throws(() => parseRoute(p.url, "other"));
  assert.throws(() => parseRoute(p.url, "agent:main:main\n"));
});

test("the local token store is role-bound, private and conditionally replaced", t => {
  const p = fixture(t);
  const store = deviceStorage(p, "operator");
  const target = { role: "operator", deviceId: p.operator.deviceId };
  const add = { ...target, token: "fixture-a", scopes: ["operator.read"], expectedToken: null };
  assert.equal(isPaired(p, "operator"), false);
  store.storeDeviceAuthToken(add);
  assert.equal(isPaired(p, "operator"), true);
  assert.equal(isPaired(p, "node"), false);
  assert.throws(() => store.loadDeviceAuthToken({ role: "node", deviceId: p.node.deviceId }));
  assert.throws(() => store.storeDeviceAuthToken({ ...add, token: "fixture-b" }));
  assert.throws(() => store.clearDeviceAuthToken({ ...target, expectedToken: "different" }));
  assert.throws(() => store.clearDeviceAuthToken({ ...target, signal: AbortSignal.abort() }));
  assert.equal(store.loadDeviceAuthToken(target).token, "fixture-a");
  store.storeDeviceAuthToken({ ...add, expectedToken: "fixture-a", token: "fixture-b" });
  assert.equal(store.loadDeviceAuthToken(target).token, "fixture-b");
  store.clearDeviceAuthToken({ ...target, expectedToken: "fixture-b" });
  assert.equal(isPaired(p, "operator"), false);
  assert(!readFileSync(join(p.dir, "profile.json"), "utf8").includes("fixture-a"));
  chmodSync(join(p.dir, "operator.json"), 0o644);
  assert.throws(() => isPaired(p, "operator"));
});

test("a shared, linked or replaced profile cannot silently enroll a fresh key", t => {
  const p = fixture(t);
  const reread = () => openProfile({ LULU_PET_HOME: p.dir }, true);
  const path = join(p.dir, "profile.json");
  chmodSync(p.dir, 0o755);
  assert.throws(reread);
  chmodSync(p.dir, 0o700);
  const alias = join(p.dir, "shared");
  linkSync(path, alias);
  assert.throws(reread);
  renameSync(path, join(p.dir, "original"));
  assert.throws(reread, /empty directory/);
  symlinkSync(alias, path);
  assert.throws(reread);
});
