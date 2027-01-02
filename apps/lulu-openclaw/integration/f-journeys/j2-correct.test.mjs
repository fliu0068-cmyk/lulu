// L10-0101-F step 3 / J2 trusted-correction E2 (synthetic only): the real
// plugin register entry, real Service, real W02 observation.v2, real W03
// correction/grant/registration, real W06/W08 books and real SQLite run
// in-process over one temporary store. The owner first delegates research on
// alpha-release, then naturally corrects it to beta-release. The old grant,
// subscription, registration, current evidence and derived question must not
// be reused. The corrected target is re-authorized at W03 and continues with
// its own registration/question; current-main repairs the correction decision
// so a fresh question, document and evidence are produced while the old
// target's current evidence/findings are invalidated. An unrelated evidence
// root and a host note survive. No real model/API/network/WeChat/personal data
// is used.
//
// Opt-in: node --test apps/lulu-openclaw/integration/f-journeys/j2-correct.test.mjs
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  T0, seedControlStore, startPluginHost,
} from "../fixture.mjs";
import { SYNTHETIC_PUBLIC_UPDATE_CLAIM } from "../../index.ts";

const DAY = 86_400_000;
const MINUTE = 60_000;
const ORIGINS = ["https://alpha.example", "https://beta.example"];
const URLS = {
  alpha: ORIGINS[0] + "/updates/alpha",
  beta: ORIGINS[1] + "/updates/alpha",
};
const NEVER_CLAIM = "Project Alpha uses a new signer";
const CATALOG = {
  targets: ["alpha-release", "beta-release"].map((targetId) => ({
    targetId, label: targetId === "alpha-release" ? "Alpha Release" : "Beta Release",
    dimensions: [{
      dimensionId: "public-updates", label: targetId,
      hypothesis: "The public target has verifiable public updates",
      claims: [
        { claimRef: "c1", text: SYNTHETIC_PUBLIC_UPDATE_CLAIM },
        { claimRef: "c2", text: NEVER_CLAIM },
      ],
      terms: ["acoustics"], origins: ORIGINS, sourceTypes: ["page"],
    }],
  })),
};

test("E2 J2 correction: a natural trusted correction revokes the old target's grant/registration/current evidence; the corrected target continues with a fresh question and evidence; independent z/note survive",
  { timeout: 180_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-f-j2-correct-"));
    let host;
    try {
      const seeded = seedControlStore({
        dir, now: T0, grants: [], watches: [
          { target: "alpha-release", purpose: "research", label: "Alpha Release" },
          { target: "beta-release", purpose: "research", label: "Beta Release" },
        ],
      });
      const options = {
        dir,
        layer10: {
          observation: true, learning: false, research: true, reflection: false, opening: false,
          query: { publicScope: ["acoustics"], timeWindows: [{ startHour: 0, endHour: 0 }] },
          budget: { openingAttempt: 0, openingModel: 0, plannedModelTotal: 100, researchModel: 60, externalRead: 12 },
          store: { root: seeded.layer10Root, provision: true },
        },
        publicSources: [
          { topic: "acoustics-alpha", query: "acoustics", origin: ORIGINS[0] },
          { topic: "acoustics-beta", query: "acoustics", origin: ORIGINS[1] },
        ],
        env: {
          LULU_TEST_SOURCE_FIXTURE: "1",
          LULU_TEST_CLAIM_EXTRACTOR: "1",
          LULU_TEST_RESEARCH_CATALOG: JSON.stringify(CATALOG),
        },
        reflection: false, proactive: false,
      };
      const note = join(dir, "host-notes.txt");
      await writeFile(note, "J2-CORRECT-HOST-NOTE\n", { mode: 0o600 });
      host = await startPluginHost(options);

      // Unrelated independent evidence root z (same W01 store, different
      // target/purpose). It must remain readable across the correction.
      {
        const { LayerStore } = await import("../../core/index.ts");
        const store = LayerStore.open({
          file: seeded.file, scopeRef: seeded.scopeRef, bindingEpoch: seeded.bindingEpoch,
          create: false, now: () => T0, busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          store.transaction((tx) => {
            const z = tx.recordContribution({
              rootType: "inbound", rootId: "j2-correct-z-root", rootVersion: "1", purpose: "learning",
              subjectId: "owner", factId: "j2-correct-z", signal: "explicit", excerpt: "J2-CORRECT-Z",
              occurredAt: T0, expiresAt: T0 + 30 * DAY,
            });
            assert.equal(z.outcome, "applied", JSON.stringify(z));
          });
        } finally { store.close(); }
      }

      // Real owner delegation on alpha-release -> real W03 grant/subscription/
      // registration -> real W08 search/read evidence for the old target.
      const ask = "帮我查公开项目甲的官方更新，持续两周";
      const ctx = host.admit(ask, "run-correct-1", "msg-correct-1");
      const delegated = await host.delegate(ctx, {
        target: "alpha-release", purpose: "research", quote: ask, term: "short",
      });
      assert.equal(delegated.outcome, "applied", JSON.stringify(delegated));
      let db = await host.db();
      async function researchUntil(predicate, description) {
        for (let attempt = 0; attempt < 12; attempt += 1) {
          await host.runResearch();
          if (predicate()) return;
          host.advance(31 * MINUTE);
        }
        assert.ok(predicate(), description + "\nregistrations="
          + JSON.stringify(db.all("SELECT target_id, state, reason, question_id FROM control_registration"))
          + "\nquestions=" + JSON.stringify(db.all("SELECT question_id, grant_target, status FROM research_question"))
          + "\nlogs=" + JSON.stringify(db.all("SELECT action, target_id, result, reason FROM control_log ORDER BY id DESC LIMIT 8")));
      }
      await researchUntil(() => db.count("research_evidence_link",
        "WHERE question_id = (SELECT question_id FROM control_registration WHERE target_id = 'alpha-release') "
        + "AND state = 'current' AND verdict = 'supports'") >= 1,
      "old target has at least one current supporting evidence link");
      const oldQuestion = String(db.row(
        "SELECT question_id FROM control_registration WHERE target_id = 'alpha-release'").question_id);
      const oldDocument = db.row(
        "SELECT canonical_url, version, record_json FROM research_document WHERE question_id = ? AND state = 'current' LIMIT 1", oldQuestion);
      assert.ok(oldDocument, "old target has a current verified source document");
      assert.equal(JSON.parse(oldDocument.record_json).completeness, "complete");
      const oldEvidence = db.all(
        "SELECT canonical_url, evidence_id FROM research_evidence_link WHERE question_id = ? AND state = 'current' AND evidence_id IS NOT NULL", oldQuestion);
      assert.ok(oldEvidence.length >= 1);
      assert.equal(String(db.row("SELECT state FROM control_grant WHERE target_id = 'alpha-release' AND purpose = 'research'").state), "active");
      assert.equal(String(db.row("SELECT state FROM control_subscription WHERE target_id = 'alpha-release' AND purpose = 'research'").state), "active");
      const oldRegistration = String(db.row("SELECT state FROM control_registration WHERE target_id = 'alpha-release'").state);
      assert.ok(["pending", "registered"].includes(oldRegistration));
      db.close();

      // Natural trusted correction through the real observation path: the
      // owner says the intended object is beta-release, previous alpha-release.
      const correctText = "不是公开项目甲，改查公开项目乙的公开更新";
      const correctQuote = "改查公开项目乙的公开更新";
      await host.message(correctText, [{
        controls: [{
          kind: "correct", target: "beta-release", previous: "alpha-release",
          purpose: "research", quote: correctQuote,
        }],
      }]);
      db = await host.db();
      const log = db.row("SELECT action, result, target_id, source_target FROM control_log ORDER BY id DESC LIMIT 1");
      assert.equal(String(log.action), "correct");
      assert.equal(String(log.result), "applied");
      assert.equal(String(log.target_id), "beta-release");
      assert.equal(String(db.row("SELECT state, revoked_reason FROM control_grant WHERE target_id = 'alpha-release' AND purpose = 'research'").state), "revoked");
      assert.equal(String(db.row("SELECT revoked_reason FROM control_grant WHERE target_id = 'alpha-release' AND purpose = 'research'").revoked_reason), "corrected");
      assert.equal(String(db.row("SELECT state FROM control_subscription WHERE target_id = 'alpha-release' AND purpose = 'research'").state), "superseded");
      assert.equal(String(db.row("SELECT state FROM control_grant WHERE target_id = 'beta-release' AND purpose = 'research'").state), "active",
        "the corrected target is re-authorized from the still-valid old grant");
      assert.equal(String(db.row("SELECT state FROM control_subscription WHERE target_id = 'beta-release' AND purpose = 'research'").state), "active");
      assert.equal(db.count("control_registration", "WHERE target_id = 'beta-release'"), 1,
        "the corrected target gets its own registration");
      const oldRegistrationAfter = String(db.row("SELECT state, reason FROM control_registration WHERE target_id = 'alpha-release'").state);
      assert.notEqual(oldRegistrationAfter, "registered", "the old registration is blocked/withdrawn, never reused");
      assert.ok(db.all("SELECT target_id, root_id FROM control_evidence_link WHERE target_id = 'alpha-release'").length >= 1,
        "the old target's owner evidence association is still recorded for revocation");
      db.close();
      db = await host.db();

      // The next real research wakes must invalidate the old target's current
      // evidence and must never reuse its question/document for beta-release.
      // Current main fixes the earlier locked-base decision_missing gap, so
      // the corrected target's registration is consumable and its planned
      // research continues with a fresh question, document and evidence.
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await host.runResearch();
        host.advance(31 * MINUTE);
      }
      db.close();
      // Reopen a fresh reader so every assertion sees the latest commit.
      const latest = await host.db();
      assert.equal(latest.count("research_evidence_link",
        "WHERE question_id = ? AND state = 'current' AND verdict = 'supports' AND independent = 1", oldQuestion), 0,
      "the old target has no current independent supporting evidence after the correction wake");
      assert.ok(latest.all("SELECT state FROM research_evidence_link WHERE question_id = ?", oldQuestion)
        .every((row) => row.state !== "current"), "old target evidence links are no longer current");
      const oldFinding = latest.row(
        "SELECT summary FROM research_finding WHERE question_id = ? AND state = 'current'", oldQuestion);
      assert.ok(!oldFinding || !String(oldFinding.summary).includes("c1 support:"),
        "the old target retains no affirmative current finding");
      assert.equal(String(latest.row("SELECT state FROM control_grant WHERE target_id = 'alpha-release' AND purpose = 'research'").state), "revoked");
      const betaRegistration = latest.row("SELECT state, reason, question_id FROM control_registration WHERE target_id = 'beta-release'");
      assert.equal(String(betaRegistration.state), "registered",
        "the corrected target registration is consumable on current main: " + JSON.stringify(betaRegistration));
      assert.equal(betaRegistration.reason, null);
      const betaQuestion = String(betaRegistration.question_id);
      assert.ok(betaQuestion && betaQuestion !== oldQuestion,
        "the corrected target continues with its own fresh question, never the old target's question");
      assert.equal(latest.count("research_question", "WHERE grant_target = 'beta-release' AND question_id = ?", betaQuestion), 1);
      assert.equal(latest.count("research_evidence_link", "WHERE question_id = ? AND state = 'current' AND canonical_url IN (?, ?)",
        oldQuestion, URLS.alpha, URLS.beta), 0, "the old target's question retains no current evidence");
      assert.ok(latest.count("research_evidence_link",
        "WHERE question_id = ? AND state = 'current' AND verdict = 'supports' AND independent = 1", betaQuestion) >= 1,
        "the corrected target has fresh current supporting evidence for its new question");
      assert.ok(latest.count("research_document", "WHERE question_id = ? AND state = 'current'", betaQuestion) >= 1,
        "the corrected target has its own current document");
      const betaFinding = latest.row("SELECT summary FROM research_finding WHERE question_id = ? AND state = 'current'", betaQuestion);
      assert.ok(betaFinding && String(betaFinding.summary).includes("c1 support:"),
        "the corrected target's finding is current and derived from its own fresh evidence");
      // Independent z evidence and the host note survive the correction.
      assert.equal(latest.count("evidence_use", "WHERE root_id = 'j2-correct-z-root' AND state = 'current'"), 1,
        "unrelated independent evidence z stays current");
      assert.equal(await readFile(note, "utf8"), "J2-CORRECT-HOST-NOTE\n");
      latest.close();
      t.diagnostic("E2 J2 correction: natural W03 correct revoked old grant/subscription/registration and old current evidence; beta-release continues with a fresh registered question/document/evidence; z/note survived");
    } finally {
      try { await host?.close(); } catch { /* closed */ }
      await rm(dir, { recursive: true, force: true });
    }
  });
