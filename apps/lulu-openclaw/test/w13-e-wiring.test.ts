// W13 E host wiring (E1, synthetic only): the public catalog is derived from
// configured publicScope/publicSources and curated W03 targets; two real W03
// delegations get distinct per-question plans; a private or out-of-scope
// dimension fails closed with no plan. No network, model or personal data.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { ControlBook } from "../core/index.ts";
import { fixedClock, newStore } from "../core/test/store-support.ts";
import { sessionKey, type Config } from "../src/config.ts";
import {
  hostCatalogRegistrationPlan, hostPublicResearchCatalog, hostSourceRegistry,
  testApprovedOwnCatalog, testResearchCatalogSeam, testSourceOrderingProfile,
  SYNTHETIC_PUBLIC_UPDATE_CLAIM,
} from "../index.ts";

const FI = Date.parse("2027-02-01T02:00:00Z");
const config: Config = {
  enabled: true, ownerId: "owner-e", deviceId: "device-e", sessionKey,
  publicSources: [
    { topic: "alpha release", query: "alpha release", origin: "https://alpha.example" },
    { topic: "alpha security", query: "alpha security", origin: "https://beta.example" },
  ],
  layer10: { query: { publicScope: ["alpha release", "alpha security"], timeWindows: [] } },
};
const CATALOG = {
  targets: [
    { id: "alpha-release", label: "Alpha Release Notes" },
    { id: "alpha-security", label: "Alpha Security Advisories" },
  ],
  globalTargets: [], newSlots: [],
};

function rig(t: TestContext) {
  const env = newStore(t, { clock: fixedClock(FI) });
  const controls = new ControlBook(env.store, { now: env.now });
  return { ...env, controls };
}

function delegate(controls: ControlBook, target: string, text: string) {
  return controls.observe({
    sourceNamespace: "pet", sourceMessageId: "msg:" + target,
    contentFingerprint: "fp:" + target, receivedAt: FI, text,
    incidentId: "inc:" + target, catalog: CATALOG,
    delegations: [{ target, purpose: "research", quote: text, term: "short" }],
  });
}

test("W13 E host: derived catalog maps each W03 target to its own public terms/origins; two real delegations get distinct plans", (t) => {
  const r = rig(t);
  const textA = "帮我查一下第一个项目的最新公开变化";
  const textB = "帮我查一下第二个项目的最新公开通告";
  assert.equal(delegate(r.controls, "alpha-release", textA).outcome, "applied");
  assert.equal(delegate(r.controls, "alpha-security", textB).outcome, "applied");
  const registry = hostSourceRegistry(config);
  const catalog = hostPublicResearchCatalog(config, registry, r.controls, "alpha-release");
  assert.ok(catalog, "the derived catalog exists");
  const release = catalog.targets.find((target) => target.targetId === "alpha-release");
  const security = catalog.targets.find((target) => target.targetId === "alpha-security");
  assert.ok(release && security);
  assert.deepEqual(release.dimensions[0]!.terms, ["alpha release"]);
  assert.deepEqual(release.dimensions[0]!.origins, ["https://alpha.example"]);
  assert.deepEqual(security.dimensions[0]!.terms, ["alpha security"]);
  assert.deepEqual(security.dimensions[0]!.origins, ["https://beta.example"]);

  const hook = hostCatalogRegistrationPlan(config, registry, r.controls);
  const regA = r.controls.registrations({ targetId: "alpha-release" })[0]!;
  const regB = r.controls.registrations({ targetId: "alpha-security" })[0]!;
  const decA = r.controls.delegationDecisions({ targetId: "alpha-release", purpose: "research" })[0] ?? null;
  const decB = r.controls.delegationDecisions({ targetId: "alpha-security", purpose: "research" })[0] ?? null;
  const planA = hook(regA, decA);
  const planB = hook(regB, decB);
  assert.ok(planA && planB, "both registrations resolve to public plans");
  assert.deepEqual(planA.sourcePlan.terms, ["alpha release"]);
  assert.deepEqual(planB.sourcePlan.terms, ["alpha security"]);
  assert.deepEqual(planA.sourcePlan.origins, ["https://alpha.example"]);
  assert.deepEqual(planB.sourcePlan.origins, ["https://beta.example"]);
  assert.notEqual(planA.planRevision, planB.planRevision);
  assert.equal(JSON.stringify([planA, planB]).includes(textA), false, "no owner text enters a plan");
  assert.equal(JSON.stringify([planA, planB]).includes(textB), false, "no owner text enters a plan");
});

test("W13 E host: unmatched target/scope, a private label or an explicit seam failure yields no plan (fail closed)", (t) => {
  const r = rig(t);
  const text = "帮我查一下第一个项目的最新公开变化";
  assert.equal(delegate(r.controls, "alpha-release", text).outcome, "applied");
  const registry = hostSourceRegistry(config);
  const hook = hostCatalogRegistrationPlan(config, registry, r.controls);
  const registration = r.controls.registrations({ targetId: "alpha-release" })[0]!;
  const decision = r.controls.delegationDecisions({ targetId: "alpha-release", purpose: "research" })[0] ?? null;

  // A configured public scope that does not match the opaque W03 target token
  // keeps D's conservative fallback: the full configured public scope and
  // curated origins, never a different target's scope or owner text.
  const unrelated: Config = {
    ...config, publicSources: [{ topic: "gamma notes", origin: "https://gamma.example" }],
    layer10: { query: { publicScope: ["gamma notes"], timeWindows: [] } },
  };
  const unmatched = hostPublicResearchCatalog(unrelated, hostSourceRegistry(unrelated), r.controls, "alpha-release");
  assert.ok(unmatched);
  assert.deepEqual(unmatched.targets[0]!.dimensions[0]!.terms, ["gamma notes"]);
  assert.deepEqual(unmatched.targets[0]!.dimensions[0]!.origins, ["https://gamma.example"]);
  const fallbackPlan = hostCatalogRegistrationPlan(unrelated, hostSourceRegistry(unrelated), r.controls)(registration, decision);
  assert.ok(fallbackPlan);
  assert.deepEqual(fallbackPlan.sourcePlan.terms, ["gamma notes"]);
  assert.equal(JSON.stringify(fallbackPlan).includes(text), false);

  // A public label that copies the verified owner quote is rejected even when
  // it is configured as a public catalog entry.
  const oldFixture = process.env.LULU_TEST_SOURCE_FIXTURE;
  const oldCatalog = process.env.LULU_TEST_RESEARCH_CATALOG;
  process.env.LULU_TEST_SOURCE_FIXTURE = "1";
  try {
    process.env.LULU_TEST_RESEARCH_CATALOG = JSON.stringify({
      targets: [{
        targetId: "alpha-release", label: text,
        dimensions: [{
          dimensionId: "public", label: text, hypothesis: "public updates",
          claims: [{ claimRef: "c1", text: SYNTHETIC_PUBLIC_UPDATE_CLAIM }],
          terms: ["alpha release"], origins: ["https://alpha.example"], sourceTypes: ["page"],
        }],
      }],
    });
    assert.equal(testResearchCatalogSeam().configured, true);
    assert.equal(hook(registration, decision), null, "private owner text in a public label fails closed");
    process.env.LULU_TEST_RESEARCH_CATALOG = "{not-json";
    assert.equal(testResearchCatalogSeam().targets, null);
    assert.equal(hook(registration, decision), null, "a malformed explicit catalog fails closed");
  } finally {
    if (oldFixture === undefined) delete process.env.LULU_TEST_SOURCE_FIXTURE;
    else process.env.LULU_TEST_SOURCE_FIXTURE = oldFixture;
    if (oldCatalog === undefined) delete process.env.LULU_TEST_RESEARCH_CATALOG;
    else process.env.LULU_TEST_RESEARCH_CATALOG = oldCatalog;
  }
});

test("W13 E host policy defaults: no test env → no explicit catalog, no approved autonomous catalog, no source-ordering profile", () => {
  const old = {
    fixture: process.env.LULU_TEST_SOURCE_FIXTURE,
    catalog: process.env.LULU_TEST_RESEARCH_CATALOG,
    own: process.env.LULU_TEST_AUTONOMOUS_CATALOG,
    profile: process.env.LULU_TEST_SOURCE_ORDERING_EXPERIENCE,
  };
  for (const key of ["LULU_TEST_SOURCE_FIXTURE", "LULU_TEST_RESEARCH_CATALOG",
    "LULU_TEST_AUTONOMOUS_CATALOG", "LULU_TEST_SOURCE_ORDERING_EXPERIENCE"]) delete process.env[key];
  try {
    assert.equal(testResearchCatalogSeam().configured, false);
    assert.equal(testApprovedOwnCatalog(), null);
    assert.equal(testSourceOrderingProfile(), null);
    // Even with the synthetic source fixture on but no explicit approval, the
    // autonomous catalog and experience profile stay closed.
    process.env.LULU_TEST_SOURCE_FIXTURE = "1";
    assert.equal(testApprovedOwnCatalog(), null);
    assert.equal(testSourceOrderingProfile(), null);
  } finally {
    if (old.fixture === undefined) delete process.env.LULU_TEST_SOURCE_FIXTURE; else process.env.LULU_TEST_SOURCE_FIXTURE = old.fixture;
    if (old.catalog === undefined) delete process.env.LULU_TEST_RESEARCH_CATALOG; else process.env.LULU_TEST_RESEARCH_CATALOG = old.catalog;
    if (old.own === undefined) delete process.env.LULU_TEST_AUTONOMOUS_CATALOG; else process.env.LULU_TEST_AUTONOMOUS_CATALOG = old.own;
    if (old.profile === undefined) delete process.env.LULU_TEST_SOURCE_ORDERING_EXPERIENCE; else process.env.LULU_TEST_SOURCE_ORDERING_EXPERIENCE = old.profile;
  }
});
