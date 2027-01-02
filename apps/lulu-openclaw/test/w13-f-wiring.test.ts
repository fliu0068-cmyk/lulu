// L10-0101-F host wiring (E1, synthetic only): the operator-curated source
// registry is the only identity default; missing identity metadata never
// becomes a verified qualification, and a domain-like provenance string cannot
// make an unknown publisher an independent family. No network/model/data.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { sessionKey, type Config } from "../src/config.ts";
import {
  isIndependentSource, isSourceIdentityQualified, normalizeSourceArticle, sourceQualificationChanges,
  SOURCE_PARSER_VERSION,
} from "../src/sources/index.ts";
import { hostSourceRegistry } from "../index.ts";

const FI = Date.parse("2027-02-01T02:00:00Z");
const config: Config = {
  enabled: true, ownerId: "owner-f", deviceId: "device-f", sessionKey,
  publicSources: [
    { topic: "alpha release", query: "alpha release", origin: "https://alpha.example" },
    { topic: "alpha release mirror", query: "alpha release", origin: "https://alpha2.example" },
    { topic: "alpha duplicate", query: "alpha", origin: "https://alpha.example" },
  ],
  layer10: { query: { publicScope: ["alpha release"], timeWindows: [] } },
};
const HTML = '<!doctype html><html><head><title>Public update</title></head><body><article>'
  + '<p>The public project update is confirmed by the official notice.</p>'
  + '<p>Second complete synthetic paragraph.</p></article></body></html>';

function record(overrides: Record<string, unknown> = {}) {
  return normalizeSourceArticle({
    canonicalUrl: "https://alpha.example/updates/alpha", sourceId: "pub-source-alpha",
    publisher: "alpha.example", role: "publisher", roleScope: [], originFamily: "https://alpha.example",
    lineage: "original", sourceType: "page", html: HTML,
    claims: [{ id: "c1", text: "The public project update is confirmed by the official notice.",
      quote: "The public project update is confirmed by the official notice." }],
    ...overrides,
  } as never, { fetchedAt: FI, parserVersion: SOURCE_PARSER_VERSION });
}

test("W13 F host: the curated source registry identifies only configured origins and derives conservative defaults", () => {
  const registry = hostSourceRegistry(config);
  assert.deepEqual(registry.origins, ["https://alpha.example", "https://alpha2.example"],
    "duplicate configured origins collapse into one entry");
  assert.equal(registry.sourceIds.length, 2);
  const alpha = registry.metadata("https://alpha.example/updates/alpha");
  assert.ok(alpha);
  assert.equal(alpha.sourceId, "pub-" + createHash("sha256").update("https://alpha.example").digest("hex").slice(0, 16));
  assert.equal(alpha.publisher, "alpha.example");
  assert.equal(alpha.role, "publisher");
  assert.equal(alpha.originFamily, "https://alpha.example");
  assert.equal(alpha.sourceType, "page");
  assert.equal(alpha.identityVerified, true);
  assert.equal(alpha.roleScope, undefined, "a publisher role does not invent an official duty scope");
  assert.equal(alpha.lineage, undefined, "the host registry leaves the existing lineage default unchanged");
  assert.equal(registry.metadata("https://unknown.example/updates/alpha"), null,
    "an unconfigured origin is not identified or admitted");
  assert.equal(registry.metadata("not a url"), null);
  assert.equal(registry.identify({ canonicalUrl: "https://alpha2.example/x", origin: "https://alpha2.example" })?.publisher,
    "alpha2.example");
});

test("W13 F qualification defaults: missing identity is not verified, unknown provenance is not independent, body version alone is not qualification", () => {
  const good = record();
  assert.equal(isSourceIdentityQualified(good), true);
  assert.equal(isIndependentSource(good), true);

  const missing = record({
    publisher: undefined, role: undefined, roleScope: undefined, originFamily: undefined, lineage: undefined,
  });
  assert.equal(missing.publisher, "pub-source-alpha", "missing publisher falls back to the source id only");
  assert.equal(missing.role, "unknown");
  assert.equal(missing.originFamily, null);
  assert.equal(missing.lineage, "unknown");
  assert.equal(isSourceIdentityQualified(missing), false, "missing identity is never assumed verified");
  assert.equal(isIndependentSource(missing), false, "missing identity adds no independent family");
  assert.equal(missing.version, good.version, "the substantive body version is unchanged by missing metadata");
  assert.deepEqual(sourceQualificationChanges(good, missing).sort(),
    ["lineage", "originFamily", "publisher", "role"].sort());
  assert.deepEqual(sourceQualificationChanges(good, record({ publisher: "Beta News" })), ["publisher"]);
  assert.deepEqual(sourceQualificationChanges(good, record({ role: "official", roleScope: ["alpha.example"] })),
    ["role", "roleScope"]);

  const unknownPublisher = record({
    publisher: "unknown", role: "unknown", originFamily: "alpha.example.org", lineage: "original",
  });
  assert.equal(isSourceIdentityQualified(unknownPublisher), false);
  assert.equal(isIndependentSource(unknownPublisher), false,
    "an unknown publisher with a domain-like family is still not an independent family");

  const officialOutOfScope = record({ role: "official", roleScope: ["project-alpha-unrelated"] });
  assert.equal(isSourceIdentityQualified(officialOutOfScope), true,
    "the record is a known official; whether its duty applies is decided per question domain");
});
