// W13 E research host seams (E1, synthetic only): explicit public dimensions
// select only through a verified public source alias; ambiguous dimensions fail
// closed; the test-only claim extractor seam is inert when not injected.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { ControlBook } from "../core/index.ts";
import { fixedClock, newStore } from "../core/test/store-support.ts";
import { sessionKey, type Config } from "../src/config.ts";
import {
  hostCatalogRegistrationPlan, hostSourceRegistry, syntheticClaimExtractor, syntheticFullTextRead,
  SYNTHETIC_EXTRA_UPDATE_CLAIM, SYNTHETIC_PUBLIC_UPDATE_CLAIM,
} from "../index.ts";
import { SOURCE_PARSER_VERSION, type HostSourceMetadata } from "../src/sources/index.ts";

const FI = Date.parse("2027-02-01T02:00:00Z");
const config: Config = {
  enabled: true, ownerId: "owner-e", deviceId: "device-e", sessionKey,
  publicSources: [
    { topic: "alpha release", query: "alpha release", origin: "https://alpha.example" },
    { topic: "alpha security", query: "alpha security", origin: "https://beta.example" },
  ],
  layer10: { query: { publicScope: ["alpha release", "alpha security"], timeWindows: [] } },
};
const EXPLICIT = {
  targets: [
    {
      targetId: "project-alpha", label: "Project Alpha",
      dimensions: [
        {
          dimensionId: "release", label: "Project Alpha release notes",
          hypothesis: "Alpha release notes are public",
          claims: [{ claimRef: "c1", text: SYNTHETIC_PUBLIC_UPDATE_CLAIM }],
          terms: ["alpha release"], origins: ["https://alpha.example"], sourceTypes: ["page"],
          selectors: ["release notes"],
        },
        {
          dimensionId: "security", label: "Project Alpha advisories",
          hypothesis: "Alpha advisories are public",
          claims: [{ claimRef: "c1", text: SYNTHETIC_EXTRA_UPDATE_CLAIM }],
          terms: ["alpha security"], origins: ["https://beta.example"], sourceTypes: ["page"],
          selectors: ["security advisories"],
        },
      ],
    },
    {
      targetId: "project-beta", label: "Project Beta",
      dimensions: [
        {
          dimensionId: "release", label: "Project Beta release notes",
          hypothesis: "Beta release notes are public",
          claims: [{ claimRef: "c1", text: SYNTHETIC_PUBLIC_UPDATE_CLAIM }],
          terms: ["alpha release"], origins: ["https://alpha.example"], sourceTypes: ["page"],
          selectors: ["release notes"],
        },
        {
          dimensionId: "security", label: "Project Beta advisories",
          hypothesis: "Beta advisories are public",
          claims: [{ claimRef: "c1", text: SYNTHETIC_EXTRA_UPDATE_CLAIM }],
          terms: ["alpha security"], origins: ["https://beta.example"], sourceTypes: ["page"],
          selectors: ["security advisories"],
        },
      ],
    },
  ],
};
const CATALOG = {
  targets: [{ id: "project-alpha", label: "Project Alpha" }, { id: "project-beta", label: "Project Beta" }],
  globalTargets: [], newSlots: [],
};

function rig(t: TestContext) {
  const env = newStore(t, { clock: fixedClock(FI) });
  return { ...env, controls: new ControlBook(env.store, { now: env.now }) };
}

test("W13 E research: multi-dimension target selects only by verified public alias; no alias is ambiguous and yields no plan", (t) => {
  const r = rig(t);
  const text = "帮我查一下 security advisories 的最新公开变化";
  assert.equal(r.controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m1", contentFingerprint: "fp1",
    receivedAt: FI, text, incidentId: "i1", catalog: CATALOG,
    delegations: [{
      target: "project-alpha", purpose: "research", quote: text, term: "short",
      source_quote: "security advisories",
    }],
  }).outcome, "applied");
  const textB = "帮我查一下另一个项目的最新公开变化";
  assert.equal(r.controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m2", contentFingerprint: "fp2",
    receivedAt: FI, text: textB, incidentId: "i2", catalog: CATALOG,
    delegations: [{ target: "project-beta", purpose: "research", quote: textB, term: "short" }],
  }).outcome, "applied");

  const oldFixture = process.env.LULU_TEST_SOURCE_FIXTURE;
  const oldCatalog = process.env.LULU_TEST_RESEARCH_CATALOG;
  process.env.LULU_TEST_SOURCE_FIXTURE = "1";
  process.env.LULU_TEST_RESEARCH_CATALOG = JSON.stringify(EXPLICIT);
  try {
    const registry = hostSourceRegistry(config);
    const hook = hostCatalogRegistrationPlan(config, registry, r.controls);
    const regA = r.controls.registrations({ targetId: "project-alpha" })[0]!;
    const decA = r.controls.delegationDecisions({ targetId: "project-alpha", purpose: "research" })[0] ?? null;
    const planA = hook(regA, decA);
    assert.ok(planA, "the selected public dimension resolves");
    assert.deepEqual(planA.sourcePlan.terms, ["alpha security"]);
    assert.deepEqual(planA.sourcePlan.origins, ["https://beta.example"]);
    assert.equal(planA.sourcePlan.domain, undefined);
    assert.equal(JSON.stringify(planA).includes("security advisories"), false, "the owner source alias is selection-only");
    assert.equal(JSON.stringify(planA).includes(text), false, "no owner quote enters the plan");

    const regB = r.controls.registrations({ targetId: "project-beta" })[0]!;
    const decB = r.controls.delegationDecisions({ targetId: "project-beta", purpose: "research" })[0] ?? null;
    assert.equal(hook(regB, decB), null, "ambiguous dimensions fail closed");
  } finally {
    if (oldFixture === undefined) delete process.env.LULU_TEST_SOURCE_FIXTURE; else process.env.LULU_TEST_SOURCE_FIXTURE = oldFixture;
    if (oldCatalog === undefined) delete process.env.LULU_TEST_RESEARCH_CATALOG; else process.env.LULU_TEST_RESEARCH_CATALOG = oldCatalog;
  }
});

test("W13 E research: the synthetic claim extractor seam is deterministic and a read without it yields no claims", async () => {
  const metadata = (url: string): HostSourceMetadata => ({
    publisher: new URL(url).hostname, role: "publisher", lineage: "original",
    originFamily: new URL(url).origin, sourceType: "page", identityVerified: true,
  });
  const signal = new AbortController().signal;
  const without = syntheticFullTextRead(metadata);
  const plain = await without("https://alpha.example/updates/alpha", signal);
  assert.ok(plain);
  assert.equal(plain.claims, undefined, "no extractor injected → no claims");

  const positive = syntheticClaimExtractor({
    url: "https://alpha.example/updates/alpha", contentType: "html",
    text: "public body " + SYNTHETIC_PUBLIC_UPDATE_CLAIM,
  });
  assert.deepEqual(positive.map((claim) => claim.text), [SYNTHETIC_PUBLIC_UPDATE_CLAIM]);
  const extra = syntheticClaimExtractor({
    url: "https://support.example/updates/extra", contentType: "html",
    text: "public body " + SYNTHETIC_EXTRA_UPDATE_CLAIM,
  });
  assert.deepEqual(extra.map((claim) => claim.text), [SYNTHETIC_EXTRA_UPDATE_CLAIM]);
  const refute = syntheticClaimExtractor({
    url: "https://refute.example/updates/alpha", contentType: "html",
    text: "public body refutes: " + SYNTHETIC_PUBLIC_UPDATE_CLAIM,
  });
  assert.deepEqual(refute.map((claim) => claim.text), ["refutes: " + SYNTHETIC_PUBLIC_UPDATE_CLAIM]);
  assert.deepEqual(syntheticClaimExtractor({ url: "https://alpha.example/x", contentType: "html", text: "unrelated" }), []);

  const withExtractor = syntheticFullTextRead(metadata, syntheticClaimExtractor);
  const extracted = await withExtractor("https://alpha.example/updates/alpha", signal);
  assert.ok(extracted?.claims && extracted.claims.length >= 1, "the injected test extractor returns claims only from complete bodies");
  assert.ok(SOURCE_PARSER_VERSION.length > 0);
});
