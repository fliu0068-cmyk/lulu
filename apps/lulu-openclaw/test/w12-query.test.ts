import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ControlBook, LayerStore } from "../core/index.ts";
import { configureBudget, ensureBudget, reserve } from "../core/budget/index.ts";
import { controlsSchema } from "../core/controls/schema.ts";
import { RESEARCH_SCHEMA } from "../core/research/schema.ts";
import { config } from "../src/config.ts";
import { capabilityReadiness, type ReadinessFacts } from "../src/readiness.ts";
import { ownerQuery } from "../src/status/owner.ts";
import { assertRedacted, redactedDiagnostics } from "../src/status/diagnostics.ts";
import { insertSynthetic } from "./w12-fixtures.ts";
import { privateDir, startAt } from "../core/test/store-support.ts";

const scopeRef = "scope-query";
const bindingEpoch = "binding-query";
const OWNER_SNIPPET = "owner-private-snippet-QUERY";
const MARKER = "QUERY-MARKER-UNIQUE";

function allRows(db: DatabaseSync): string {
  const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[]).map((row) => row.name);
  return tables.map((table) => JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all())).join("\n");
}

function fixture(t: Parameters<typeof privateDir>[0]) {
  const dir = privateDir(t, "lulu-w12-query-");
  const file = join(dir, "query.sqlite");
  const now = startAt;
  const store = LayerStore.open({
    file, scopeRef, bindingEpoch, sessionEpoch: "s1", timeZone: "Asia/Shanghai", create: true, now: () => now,
  });
  // Unknown submit before any pending input exists.
  const attempt = store.claimAttempt({
    attemptId: "att:unknown", contentEventId: "c-unknown", effectiveVersion: "v1", substanceKey: "sub:unknown",
    routeRef: "route:opaque", dayId: "2027-01-04", idempotencyKey: "idem:unknown",
  });
  assert.equal(attempt.outcome, "applied");
  store.recordAttemptReceipt({ attemptId: "att:unknown", state: "handed_off", hostCall: "unknown", channel: "unknown", phone: "unknown" });
  store.transaction((tx) => {
    ensureBudget(tx, { timeZone: "Asia/Shanghai" });
    configureBudget(tx, { limits: { researchModel: 1, openingModel: 0, plannedModel: 100, externalRead: 0 } });
    const used = reserve(tx, { jobId: "job:used", stepId: "plan", meter: "research_model", count: 1, kind: "model" });
    assert.equal(used.outcome, "applied");
    const e1 = tx.recordContribution({
      rootType: "inbound", rootId: "root-A", rootVersion: "1", purpose: "learning", subjectId: "topic-A",
      factId: "fact:A", signal: "explicit", excerpt: OWNER_SNIPPET, occurredAt: now, expiresAt: now + 7 * 86_400_000,
    });
    if (!e1.evidence) throw Error("fixture evidence missing");
    tx.addDerived({ type: "summary.v1", id: "h", payload: { marker: MARKER }, groups: [[{ kind: "evidence", id: e1.evidence.id, revision: e1.evidence.revision }]] });
  });
  store.db.prepare(`INSERT INTO evidence_use(id, root_type, root_id, root_version, purpose, subject_id, fact_id, revision,
    fact_fingerprint, occurred_at, expires_at, session_epoch, state, created_at)
    VALUES ('evidence-expired', 'inbound', 'root-expired', '1', 'learning', 'topic-C', 'fact:C', 1, 'fp-expired', ?, ?, 's1', 'current', ?)`)
    .run(now - 10 * 86_400_000, now - 1, now - 10 * 86_400_000);
  const controls = new ControlBook(store, { now: () => now });
  assert.equal(controls.grant({
    target: "topic-A", purpose: "research", evidence: { eventId: "root-A", quote: "关注" }, ownerText: "关注",
    expiresAt: now + 14 * 86_400_000,
  }).result, "applied");
  assert.equal(controls.grant({
    target: "topic-C", purpose: "research", evidence: { eventId: "root-expired", quote: "关注" }, ownerText: "关注",
    expiresAt: now + 14 * 86_400_000,
  }).result, "applied");
  store.transaction((tx) => {
    tx.db.exec(controlsSchema);
    tx.db.prepare(`INSERT INTO control_restriction(id, incident_id, event_id, input_seq, target_id, purpose, kind, state,
      reason, version, created_at, updated_at, effective_at, expires_at) VALUES
      ('restriction:stop', 'incident:1', 'event:1', 1, 'topic-A', 'opening', 'stop', 'active', 'owner_stop', 1, ?, ?, ?, ?)`)
      .run(now, now, now, now + 3_600_000);
  });
  store.putHold({ incidentId: "incident:hold", targetId: "topic-A", purpose: "opening", reason: "unresolved:direction", expiresAt: now + 3_600_000 });
  // A pending local confirmation and an unverified input.
  const pending = store.registerInbound({ sourceNamespace: "wechat", sourceMessageId: "m-pending", contentFingerprint: "fp-pending", receivedAt: now });
  assert.equal(pending.outcome, "applied");
  const unverified = store.registerInbound({ sourceNamespace: "wechat", sourceMessageId: "m-unverified", contentFingerprint: "fp-unverified", receivedAt: now });
  assert.equal(unverified.outcome, "applied");
  store.setInboundStatus(unverified.event!.id, unverified.event!.revision, "unverified", "original_text_unavailable");
  store.db.exec(RESEARCH_SCHEMA);
  insertSynthetic(store.db, "research_question", {
    question_id: "question:source-failure", subject_id: "subject:1", hypothesis: `${MARKER} hypothesis`, status: "open",
    last_reason: "source_unavailable", last_progress_at: now - 3_600_000, next_due: now + 3_600_000,
    grant_target: "topic-D", grant_revision: "v1", grant_state: "granted", updated_at: now, created_at: now, version: 1,
  });
  const c = config({
    enabled: true, ownerId: "owner", deviceId: "a".repeat(64), sessionKey: "agent:main:main",
    layer10: { observation: true, learning: true, research: true, opening: false },
  })!;
  const facts: ReadinessFacts = {
    now, host: { ok: true }, node: { ok: true }, manifest: { ok: true }, licenses: { ok: true }, lock: { ok: true },
    model: { ok: true }, store: { ok: true }, cleanup: { ok: true, state: "disabled" }, migration: { ok: true, state: "ok" },
    search: { ok: true }, python: { ok: true }, openingHost: { ok: true }, channel: { ok: true },
  };
  const capabilities = capabilityReadiness(c, facts);
  return { dir, store, now, capabilities };
}

test("P12.c owner sees targets, reasons, expiry, evidence retrievability, progress, usage, unknown attempts and next steps with distinct reasons", (t) => {
  const { store, now, capabilities } = fixture(t);
  const before = allRows(store.db);
  const result = ownerQuery({
    store, now, ownerVerified: true, bindingEpoch, currentBindingEpoch: bindingEpoch, capabilities,
  });
  assert.equal(result.outcome, "applied");
  assert.ok(result.view);
  const view = result.view;
  // Targets: reasons, expiry, affected purposes, evidence retrievability and corrections.
  const targetA = view.targets.find((target) => target.target === "topic-A");
  assert.ok(targetA);
  assert.ok(targetA.reasons.includes("held:unresolved:direction"));
  assert.ok(targetA.reasons.includes("restricted:stop:owner_stop"));
  assert.deepEqual(targetA.affectedPurposes, ["opening"]);
  assert.equal(targetA.expiresAt, now + 3_600_000);
  assert.equal(targetA.evidence.state, "retrievable");
  assert.ok(targetA.corrections.includes("answer_clarification"));
  assert.ok(targetA.corrections.includes("forget"));
  const targetC = view.targets.find((target) => target.target === "topic-C");
  assert.equal(targetC?.evidence.state, "expired");
  assert.equal(view.holds.length, 1);
  assert.equal(view.restrictions.length, 1);
  assert.ok(view.grants.some((grant) => grant.target === "topic-A" && grant.purpose === "research"));
  // Research progress and source failure.
  assert.equal(view.research[0]?.questionId, "question:source-failure");
  assert.equal(view.research[0]?.lastReason, "source_unavailable");
  // Usage: exhausted research quota and zero opening quota are visible, with
  // reserved/unknown counts separate from settled ones.
  assert.equal(view.usage.source, "budget_ledger");
  const research = view.usage.meters.find((meter) => meter.meter === "research_model");
  assert.equal(research?.limit, 1);
  assert.equal(research?.used, 1);
  assert.equal(research?.reserved, 1);
  assert.equal(research?.remaining, 0);
  const opening = view.usage.meters.find((meter) => meter.meter === "opening_model");
  assert.equal(opening?.limit, 0);
  assert.equal(opening?.remaining, 0);
  // Recent attempts and the unknown submit layer.
  assert.equal(view.attempts[0]?.attemptId, "att:unknown");
  assert.equal(view.attempts[0]?.unknown, true);
  assert.equal(view.attempts[0]?.hostCall, "unknown");
  assert.deepEqual(view.unknown.attempts, ["att:unknown"]);
  assert.equal(view.unknown.submit, "unknown");
  assert.equal(view.pending.unverified, 1);
  assert.ok(view.pending.inputs >= 2);
  // Distinct reasons and next steps for pending, unverified, held,
  // restricted, quota, source failure, unknown submit and capability state.
  const reasons = new Set(view.nextSteps.map((step) => step.reason));
  for (const reason of [
    "pending_input", "unverified_input", "held:unresolved:direction", "restricted:stop", "attempt_unknown",
    "limit_research_model", "limit_opening_model", "source_failure:source_unavailable",
    "capability_switch_off",
  ]) {
    assert.ok(reasons.has(reason), "missing next step reason " + reason);
  }
  const keys = view.nextSteps.map((step) => `${step.reason}|${step.capability ?? ""}|${step.target ?? ""}`);
  assert.equal(new Set(keys).size, keys.length, "each next step is distinct per reason/capability/target");
  assert.ok(view.nextSteps.some((step) => step.reason === "capability_switch_off" && step.capability === "reflection"));
  assert.ok(view.explanations.includes("conversation_and_reminders_independent"));
  assert.ok(view.explanations.includes("query_has_no_side_effects"));
  // Query is read-only: no row, revision or table changed.
  assert.equal(allRows(store.db), before);
});

test("P12.c non-owner, mismatched binding and old binding receive no content, and the query never mutates or unlocks anything", (t) => {
  const { store, now, capabilities } = fixture(t);
  const before = allRows(store.db);
  const denied = [
    ownerQuery({ store, now, ownerVerified: false, bindingEpoch, capabilities }),
    ownerQuery({ store, now, ownerVerified: true, bindingEpoch: "other-binding", capabilities }),
    ownerQuery({ store, now, ownerVerified: true, bindingEpoch, currentBindingEpoch: "old-binding", capabilities }),
    ownerQuery({ store, now, ownerVerified: true, scopeRef: "other-scope", bindingEpoch, capabilities }),
  ];
  const reasons = denied.map((result) => result.reason);
  assert.deepEqual(reasons, ["owner_unverified", "binding_mismatch", "old_binding", "owner_scope_mismatch"]);
  for (const result of denied) {
    assert.equal(result.outcome, "denied");
    assert.equal(result.view, null);
    const text = JSON.stringify(result);
    assert.equal(text.includes(OWNER_SNIPPET), false);
    assert.equal(text.includes(MARKER), false);
    assert.equal(text.includes("topic-A"), false);
  }
  // A successful query does not unlock, clear, extend, retry or send:
  // grants/restrictions/holds and the budget usage are byte-for-byte unchanged.
  const allowed = ownerQuery({ store, now, ownerVerified: true, bindingEpoch, currentBindingEpoch: bindingEpoch, capabilities });
  assert.equal(allowed.outcome, "applied");
  assert.equal(allRows(store.db), before);
  const after = new ControlBook(store, { now: () => now }).evaluate({ target: "topic-A", purpose: "opening" });
  assert.notEqual(after.allowed, true, "the query did not release the stop or hold");
  // Calling the owner view again still reports the same reasons.
  const again = ownerQuery({ store, now, ownerVerified: true, bindingEpoch, currentBindingEpoch: bindingEpoch, capabilities });
  assert.equal(again.view?.targets.find((target) => target.target === "topic-A")?.evidence.state, "retrievable");
  assert.equal(allRows(store.db), before);
});

test("P12.c redacted diagnostics export only ids, enums, counts and durations", (t) => {
  const { store, capabilities } = fixture(t);
  const diagnostics = redactedDiagnostics(store, capabilities);
  assert.equal(diagnostics.schema, "lulu.w12.diagnostics.v1");
  assert.equal(diagnostics.readOnly, true);
  assert.ok(diagnostics.counts.inbound >= 2);
  assert.equal(diagnostics.counts.holdsActive, 1);
  assert.equal(diagnostics.counts.attempts, 1);
  assert.equal(diagnostics.counts.attemptsUnknown, 1);
  assert.equal(diagnostics.capabilityStates.length, 6);
  const text = JSON.stringify(diagnostics);
  assert.equal(text.includes(OWNER_SNIPPET), false);
  assert.equal(text.includes(MARKER), false);
  assert.equal(text.includes("root-A"), false);
  assert.equal(text.includes("topic-A"), false);
  assert.equal(text.includes("/"), false);
  assertRedacted(diagnostics, [OWNER_SNIPPET, MARKER, "root-A", "topic-A"]);
  // The guard itself refuses arbitrary text or paths.
  assert.throws(() => assertRedacted({ leaked: "/private/path" }), /non-redacted/);
  assert.throws(() => assertRedacted({ leaked: "owner secret sentence" }), /non-redacted/);
  assert.throws(() => assertRedacted({ leaked: MARKER }, [MARKER]), /forbidden/);
});

test("W12 review: owner usage sums reserved units rather than budget-entry rows", (t) => {
  const { store, now, capabilities } = fixture(t);
  store.transaction((tx) => {
    configureBudget(tx, { limits: { externalRead: 12 } });
    const reserved = reserve(tx, { jobId: "job:three-units", stepId: "read", meter: "external_read", count: 3, kind: "source_read" });
    assert.equal(reserved.outcome, "applied");
    assert.equal(reserved.usage?.used, 3);
  });
  const result = ownerQuery({
    store, now, ownerVerified: true, bindingEpoch, currentBindingEpoch: bindingEpoch, capabilities,
  });
  assert.equal(result.outcome, "applied");
  const meter = result.view?.usage.meters.find((entry) => entry.meter === "external_read");
  assert.equal(meter?.used, 3, "used is units, not row count");
  assert.equal(meter?.reserved, 3);
  assert.equal(meter?.remaining, 9, "remaining reflects the three reserved units");
});
