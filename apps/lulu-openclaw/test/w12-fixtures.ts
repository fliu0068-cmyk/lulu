import { createHash } from "node:crypto";
import { chmodSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { LayerStore, ControlBook } from "../core/index.ts";
import { ensureBudget, configureBudget, reserve } from "../core/budget/index.ts";
import { controlsSchema } from "../core/controls/schema.ts";
import { interestsSchema } from "../core/interests/schema.ts";
import { RESEARCH_SCHEMA, researchTableNames } from "../core/research/schema.ts";
import { REFLECTION_SCHEMA, reflectionTableNames } from "../core/reflection/schema.ts";
import { OPENINGS_SCHEMA, OPENING_TABLES } from "../core/openings/schema.ts";
import { ensurePublicationSchema, PUBLICATION_TABLES } from "../src/publication/schema.ts";
import { OWNER_TABLES } from "../src/migration/tables.ts";

type Row = Record<string, unknown>;
const DAY = 86_400_000;

function columns(db: DatabaseSync, table: string) {
  return db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Row[];
}

function arrayJson(column: string): string {
  return /groups|members|actions|versions|terms|origins|targets|source_ids|claims|excluded|claim_ids|budget_refs|items|candidates|depends|support|ranking|dropped_roots|valid_groups/u.test(column)
    ? "[]" : "{}";
}

/** Fill every NOT NULL column of a schema that has no CHECK constraints with a
 * harmless synthetic value. Used for the W08–W11 tables in migration fixtures. */
function genericRow(db: DatabaseSync, table: string, overrides: Row = {}): Row {
  const row: Row = {};
  const info = columns(db, table);
  const pkCount = info.filter((column) => Number(column.pk) > 0).length;
  for (const column of info) {
    const name = String(column.name);
    if (Object.hasOwn(overrides, name)) {
      row[name] = overrides[name];
      continue;
    }
    const notNull = Number(column.notnull) === 1;
    const hasDefault = column.dflt_value !== null && column.dflt_value !== undefined;
    const pk = Number(column.pk) > 0;
    if (!notNull || hasDefault) continue;
    const type = String(column.type ?? "").toUpperCase();
    if (pk && type.includes("INT") && pkCount === 1) continue;
    if (name.endsWith("_json") || name === "support") row[name] = arrayJson(name);
    else if (type.includes("INT") || type.includes("REAL")) {
      row[name] = /at$|_at$|due|expires|until|started|finished|observed|closed/u.test(name) ? 1_768_000_000_000 : 0;
    } else if (name === "id" || name.endsWith("_id") || pk) row[name] = `${table}:1`;
    else row[name] = "synthetic";
  }
  return row;
}

function insert(db: DatabaseSync, table: string, row: Row): void {
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`)
    .run(...keys.map((key) => (row[key] ?? null) as string | number | null));
}

/** Write one synthetic row into every lazily owned W08–W11 table. */
function seedOptionalModules(store: LayerStore, now: number): void {
  const db = store.db;
  db.exec(RESEARCH_SCHEMA);
  for (const table of researchTableNames()) insert(db, table, genericRow(db, table));
  db.exec(REFLECTION_SCHEMA);
  for (const table of reflectionTableNames()) insert(db, table, genericRow(db, table));
  db.exec(OPENINGS_SCHEMA);
  for (const table of OPENING_TABLES) {
    if (table === "opening_meta") {
      insert(db, table, { id: 1, rule_version: "c10@1.0", schema_version: 1, revision: 1, created_at: now, updated_at: now });
    } else if (table === "opening_invitation") {
      insert(db, table, { invitation_id: "inv:1", attempt_id: "att:1", class_id: "class", origin: "owner_update", content_key: "content", invited_at: now, response_state: "pending", created_at: now, updated_at: now });
    } else {
      insert(db, table, genericRow(db, table));
    }
  }
  ensurePublicationSchema(db);
  for (const table of PUBLICATION_TABLES) {
    if (table === "publication_meta") {
      insert(db, table, { id: 1, schema_version: 1, rule_version: "c11@1.0", updated_at: now });
    } else if (table === "publication_attempt_meta") {
      insert(db, table, { attempt_id: "att:1", proposal_id: "proposal:1", delivery_requested: 0, external_requested: 0, created_at: now, updated_at: now });
    } else if (table === "publication_receipt") {
      insert(db, table, { attempt_id: "att:1", layer: "host_call", value: "pending", source: "test", trusted: 1, at: now });
    } else if (table === "publication_reference") {
      insert(db, table, { reference_id: "ref:1", attempt_id: "att:1", content_event_id: "c1", effective_version: "v1", platform_message_id: "pm1", channel: "openclaw-weixin", account_id: "bot", provenance: "host", trusted: 1, created_at: now, expires_at: now + 7 * DAY });
    } else {
      insert(db, table, genericRow(db, table));
    }
  }
}

/** Build a synthetic layer-10 source containing records from W01–W11. */
export function seedLayerSource(store: LayerStore, now: number): void {
  const db = store.db;
  // W01: one attempt (claimed before any pending input), an observed owner
  // input, then a pending second input.
  const attempt = store.claimAttempt({
    attemptId: "att:1", contentEventId: "c1", effectiveVersion: "v1", substanceKey: "substance:1",
    routeRef: "route:1", dayId: "2027-01-04", idempotencyKey: "idem:1",
  });
  if (attempt.outcome !== "applied") throw Error("fixture attempt was not claimed: " + attempt.reason);
  const told = { sourceNamespace: "wechat", sourceMessageId: "m1", contentFingerprint: "fp-m1", receivedAt: now };
  const admitted = store.registerInbound(told);
  if (!admitted.event) throw Error("fixture inbound was not admitted");
  const event = admitted.event;
  store.commitObservation({
    incidentId: "incident:1", inboundIds: [event.id],
    apply: (tx) => {
      const contribution = tx.recordContribution({
        rootType: "inbound", rootId: event.id, rootVersion: "1", purpose: "learning",
        subjectId: "topic-A", factId: "fact:1", signal: "explicit", excerpt: "关注声学", occurredAt: now,
        expiresAt: now + 7 * DAY,
      });
      const evidence = contribution?.evidence;
      tx.putHold({ incidentId: "incident:1", targetId: "topic-A", purpose: "opening", reason: "verified_control:pause", expiresAt: now + 3_600_000 });
      if (evidence) {
        tx.addDerived({
          type: "test.summary", id: "h1", payload: { text: "synthetic summary" },
          groups: [[{ kind: "evidence", id: evidence.id, revision: evidence.revision }]],
        });
      }
    },
  });
  store.registerInbound({ sourceNamespace: "wechat", sourceMessageId: "m2", contentFingerprint: "fp-m2", receivedAt: now });
  // A conflict and a revocation walk the same W01 tables.
  store.registerInbound({ sourceNamespace: "wechat", sourceMessageId: "m1", contentFingerprint: "different", receivedAt: now });
  store.revoke({ targetType: "derived", targetId: "old:derived", reason: "owner_correction" });
  store.claimJob({ jobId: "job:1", stepId: "observe", kind: "observation", leaseMs: 30_000, inputVersions: { input: 1 } });
  insert(db, "legacy_preview_profile", { id: 1, scope: "legacy-scope", persona: "{}", revision: 1, socialDue: 0 });
  insert(db, "legacy_preview_interest", { key: "legacy-interest", kind: "watch", state: "active", dueAt: now, until: now + DAY, body: "{}" });
  insert(db, "legacy_preview_mark", { key: "legacy-mark", at: now, seq: 1, erased: 0 });
  insert(db, "legacy_preview_attempt", { id: "legacy-attempt", kind: "update", at: now, localDay: "2027-01-04", receipt: "unknown" });
  insert(db, "legacy_preview_last_opening", { id: 1, topic: "legacy-topic", body: "{}" });
  insert(db, "legacy_preview_classified", { seq: 1, body: "{}" });

  // W03: grant via its API plus synthetic rows for the remaining controls.
  const controls = new ControlBook(store, { now: () => now });
  controls.grant({
    target: "topic-A", purpose: "research", evidence: { eventId: event.id, quote: "关注声学" },
    ownerText: "关注声学", expiresAt: now + 14 * DAY,
  });
  db.exec(controlsSchema);
  insert(db, "control_restriction", {
    id: "restriction:1", incident_id: "incident:1", event_id: event.id, input_seq: 1, target_id: "topic-A",
    purpose: "opening", kind: "pause", state: "active", reason: "owner_pause", version: 1,
    created_at: now, updated_at: now, effective_at: now, expires_at: now + DAY,
  });
  insert(db, "control_subscription", {
    id: "subscription:1", target_id: "topic-A", purpose: "opening", kind: "watch", state: "active", version: 1,
    created_at: now, updated_at: now, due_at: now + DAY, expires_at: now + 14 * DAY,
  });
  insert(db, "control_skip", { id: "skip:1", target_id: "topic-A", purpose: "opening", content_key: "content:1", state: "active", created_at: now, updated_at: now });
  insert(db, "control_content", { id: "content:1", target_id: "topic-A", purpose: "opening", content_key: "content:1", state: "current", content_event_id: "c1", effective_version: "v1", version: 1, created_at: now, updated_at: now });
  insert(db, "control_target_map", { from_target: "old-topic", to_target: "topic-A", kind: "replace", state: "active", created_at: now, updated_at: now });
  insert(db, "control_applied_event", { event_id: event.id, input_seq: 1, incident_id: "incident:1", applied_at: now });
  insert(db, "control_question", {
    id: "question:1", incident_id: "incident:1", event_id: event.id, target_id: "topic-A", purpose: "opening",
    reason: "ambiguous", action: "clarify", yes_meaning: "apply", no_meaning: "keep", question_version: 1, state: "asked",
    created_at: now, updated_at: now, asked_at: now, claimed_at: now, expires_at: now + DAY,
  });
  insert(db, "control_replay", { key: "control-replay:1", first_at: now, seq: 1, reason: "owner_forget" });
  insert(db, "control_pending_result", { event_id: "pending:1", incident_id: "incident:1", input_seq: 2, payload: "{}", state: "pending", created_at: now, updated_at: now });

  // W04: budget meta/day/entry via the API and a carry row.
  store.transaction((tx) => {
    ensureBudget(tx, { timeZone: "Asia/Shanghai" });
    configureBudget(tx, { limits: { openingAttempt: 10, plannedModel: 100 } });
    reserve(tx, { jobId: "job:1", stepId: "plan", meter: "research_model", count: 1, kind: "model" });
  });
  const day = db.prepare("SELECT day_id FROM budget_day WHERE state = 'open'").get() as Row | undefined;
  if (day) {
    insert(db, "budget_carry", { day_id: String(day.day_id), meter: "opening_attempt", count: 1, source_fingerprint: "carry-fixture", imported_at: now });
  }

  // W06: topic and own idea via the API, remaining rows synthetically.
  db.exec(interestsSchema);
  insert(db, "interest_topic", { topic_id: "topic-A", subject: "owner", label: "声学", label_key: "acoustics", origin: "owner_inferred", created_at: now, updated_at: now });
  insert(db, "interest_relation", { id: "relation:1", subject: "owner", from_topic: "topic-A", to_topic: "topic-B", kind: "synonym", state: "active", created_at: now, updated_at: now });
  insert(db, "interest_state", { subject: "owner", topic_id: "topic-A", state: "active", confirmed: 1, confidence: 0.5, support_count: 1, support_root_ids: "[]", support_dates: "[]", rule_version: "c07@1.0", version: 1, created_at: now, updated_at: now });
  insert(db, "interest_contribution", {
    id: "contribution:1", subject: "owner", topic_id: "topic-A", root_type: "inbound", root_id: event.id,
    root_version: "1", purpose: "interest.observed", fact_id: "fact:1", signal: "explicit", attribution: "owner", counted: 1,
    quote_span: "关注声学", occurred_at: now, local_date: "2027-01-04", evidence_expires_at: now + 7 * DAY,
    stat_expires_at: now + 30 * DAY, rule_version: "c07@1.0", state: "current", created_at: now, updated_at: now,
  });
  insert(db, "interest_delegation", { delegation_id: "delegation:1", subject: "owner", purpose: "interest.delegated", end_at: now + 14 * DAY, state: "active", created_at: now, updated_at: now });
  insert(db, "interest_feedback", {
    id: "feedback:1", subject: "owner", target_id: "topic-A", axis: "content", value: "useful", root_type: "inbound",
    root_id: event.id, root_version: "1", purpose: "feedback.content", occurred_at: now, local_date: "2027-01-04",
    evidence_expires_at: now + 7 * DAY, stat_expires_at: now + 30 * DAY, rule_version: "c07@1.0", state: "current",
    created_at: now, updated_at: now,
  });
  insert(db, "lulu_idea", { idea_id: "idea:1", subject: "lulu", topic_id: "topic-A", label: "声学与空间", origin: "curiosity", novelty: 0.5, support: "[]", state: "active", expires_at: now + 7 * DAY, created_at: now, updated_at: now });

  seedOptionalModules(store, now);
}

export function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function insertSynthetic(db: DatabaseSync, table: string, overrides: Row = {}): void {
  insert(db, table, genericRow(db, table, overrides));
}

export function chmodPrivate(file: string): void {
  chmodSync(file, 0o600);
}

export function ownedTables(): string[] {
  return Object.values(OWNER_TABLES).flat();
}
