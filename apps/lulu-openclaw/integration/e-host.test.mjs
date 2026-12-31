// E batch host wiring E2 (synthetic only). The real plugin register entry,
// real Service, real tools and real W03/W06/W08/W09 books run in-process over
// a temporary SQLite store and a controllable clock. Only the host model,
// search/full-text source and explicit test seams are synthetic; no real
// model/API/network/WeChat/phone/personal data is used.
//
// Opt-in: node --test apps/lulu-openclaw/integration/e-host.test.mjs
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { T0, seedControlStore, startPluginHost } from "./fixture.mjs";
import { syntheticSearchAudit } from "../index.ts";

test("E-host seam defaults are inert: no catalog/profile seam, no fabricated grants/questions/experiences", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lulu-e-host-"));
  let host;
  try {
    host = await startPluginHost({
      dir,
      layer10: { query: { publicScope: ["alpha release"], timeWindows: [{ startHour: 0, endHour: 0 }] } },
      publicSources: [{ topic: "alpha release", query: "alpha release", origin: "https://alpha.example" }],
    });
    const db = await host.db();
    assert.equal(db.count("control_grant"), 0);
    assert.equal(db.count("control_decision"), 0);
    assert.equal(db.count("research_question"), 0);
    assert.equal(db.count("lulu_idea"), 0);
    assert.equal(db.count("reflection_experience"), 0);
    assert.equal(host.logs.some((line) => line.includes("own-research")), false);
    // A default research wake stays idle and performs no source search.
    syntheticSearchAudit.length = 0;
    await host.runResearch();
    assert.equal(syntheticSearchAudit.length, 0, "no query without an approved catalog or owner grant");
    db.close();
  } finally {
    try { await host?.close(); } catch { /* closed */ }
    await rm(dir, { recursive: true, force: true });
  }
});

test("E-host explicit catalog fails closed: invalid/unmatched target creates no question, no claims, no I/O", { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "lulu-e-host-closed-"));
  let host;
  try {
    seedControlStore({
      dir, now: T0, grants: [],
      watches: [{ target: "alpha-release", purpose: "opening", label: "Alpha Release Notes" }],
    });
    syntheticSearchAudit.length = 0;
    host = await startPluginHost({
      dir,
      layer10: { query: { publicScope: ["alpha release"], timeWindows: [{ startHour: 0, endHour: 0 }] } },
      publicSources: [{ topic: "alpha release", query: "alpha release", origin: "https://alpha.example" }],
      env: {
        LULU_TEST_SOURCE_FIXTURE: "1",
        LULU_TEST_CLAIM_EXTRACTOR: "1",
        // The catalog has a different target id than the W03 delegation, so
        // resolving the registration must fail closed with no plan.
        LULU_TEST_RESEARCH_CATALOG: JSON.stringify({
          targets: [{
            targetId: "some-other-target", label: "Some Other Target",
            dimensions: [{
              dimensionId: "public", label: "Some Other Target",
              hypothesis: "The other public target has updates",
              claims: [{ claimRef: "c1", text: "The public project update is confirmed by the official notice." }],
              terms: ["alpha release"], origins: ["https://alpha.example"], sourceTypes: ["page"],
            }],
          }],
        }),
      },
    });
    const text = "帮我查一下这个项目的最新公开变化";
    const ctx = host.admit(text, "run-closed", "msg-closed");
    const delegation = await host.delegate(ctx, {
      target: "alpha-release", purpose: "research", quote: text, term: "short",
    });
    assert.equal(delegation.outcome, "applied", JSON.stringify(delegation));
    const db = await host.db();
    await host.runResearch();
    host.advance(31 * 60_000);
    await host.runResearch();
    const registration = db.row("SELECT state, reason, question_id FROM control_registration WHERE target_id = 'alpha-release'");
    assert.ok(registration, "W03 registration exists");
    assert.equal(registration.state, "pending", "W08 does not fabricate a question for an unavailable plan");
    assert.equal(registration.question_id, null);
    assert.equal(db.count("research_question"), 0, "no question is fabricated");
    assert.equal(db.count("research_round"), 0);
    assert.equal(db.count("research_document"), 0);
    assert.equal(db.count("research_evidence_link"), 0);
    assert.equal(db.count("research_finding"), 0);
    assert.equal(syntheticSearchAudit.length, 0, "no search I/O on a fail-closed plan");
    db.close();
  } finally {
    try { await host?.close(); } catch { /* closed */ }
    await rm(dir, { recursive: true, force: true });
  }
});
