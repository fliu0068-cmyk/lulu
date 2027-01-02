// W12-owned 2.1 grant-term view and semantic-version hooks.
//
// The 2.1 contract distinguishes fixed explicit / default_short (7 days from
// the first trusted receipt) / until_cancelled+next_review_at. W03/W01 own the
// authoritative columns in a final integration step; until then W12 keeps the
// extra term facts in its own additive table so readers, migration, cleanup and
// rollback can be exercised without changing core. A missing or old term is
// NEVER read as ongoing: finite legacy grants stay finite and an old null
// expiry is `unprovable` (capability closed), not an indefinite grant.

import type { DatabaseSync } from "node:sqlite";
import type { LayerStore } from "../../core/store/store.ts";

type Row = Record<string, unknown>;

export const GRANT_TERM_TABLE = "grant_term_v2";
export const CONTROL_GRANT_TERM_TABLE = "control_grant_term";
export const GRANT_TERM_SCHEMA_VERSION = 1;
export const DEFAULT_SHORT_TERM_MS = 7 * 86_400_000;

export const GRANT_TERM_SCHEMA = `
CREATE TABLE IF NOT EXISTS grant_term_v2 (
  grant_id TEXT PRIMARY KEY,
  term_kind TEXT NOT NULL CHECK(term_kind IN ('fixed','until_cancelled')),
  term_source TEXT NOT NULL CHECK(term_source IN ('explicit','default_short')),
  expires_at INTEGER,
  next_review_at INTEGER,
  received_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export function ensureGrantTermSchema(db: DatabaseSync): void {
  db.exec(GRANT_TERM_SCHEMA);
}

function has(db: DatabaseSync, table: string): boolean {
  return !!db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
}

function columns(db: DatabaseSync, table: string): Set<string> {
  if (!has(db, table)) return new Set();
  return new Set((db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Row[])
    .map((row) => String(row.name)));
}

function safeTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export type GrantTermKind = "fixed" | "until_cancelled" | "unprovable";
export type GrantTermSource = "explicit" | "default_short" | "until_cancelled" | "inferred_old" | "missing" | "unknown";

export interface GrantTerm {
  readonly grantId: string;
  readonly kind: GrantTermKind;
  readonly source: GrantTermSource;
  readonly expiresAt: number | null;
  readonly nextReviewAt: number | null;
  readonly receivedAt: number | null;
  readonly active: boolean;
  readonly ongoing: boolean;
  readonly version: number;
}

export interface DefineGrantTermInput {
  readonly store: LayerStore;
  readonly grantId: string;
  readonly termKind: "fixed" | "until_cancelled";
  readonly termSource?: "explicit" | "default_short";
  readonly expiresAt?: number;
  readonly receivedAt?: number;
  readonly nextReviewAt?: number;
  readonly now?: number;
}

export interface DefineGrantTermResult {
  readonly outcome: "applied" | "duplicate" | "denied" | "invalid";
  readonly reason: string | null;
  readonly term: GrantTerm | null;
}

function termFromRow(row: Row, now: number): GrantTerm {
  const kind = String(row.term_kind) as GrantTermKind;
  const expiresAt = row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at);
  const nextReviewAt = row.next_review_at === null || row.next_review_at === undefined ? null : Number(row.next_review_at);
  const active = kind === "fixed" ? expiresAt !== null && expiresAt > now : kind === "until_cancelled" && nextReviewAt !== null;
  return {
    grantId: String(row.grant_id), kind,
    source: String(row.term_source) as GrantTermSource,
    expiresAt, nextReviewAt,
    receivedAt: row.received_at === null || row.received_at === undefined ? null : Number(row.received_at),
    active, ongoing: kind === "until_cancelled", version: Number(row.version ?? 1),
  };
}

/**
 * Define a 2.1 term for an existing grant. default_short is anchored to the
 * first trusted receipt (`receivedAt`), never to now, so replay/restart cannot
 * extend it. An existing term is never extended or silently replaced.
 */
export function defineGrantTerm(input: DefineGrantTermInput): DefineGrantTermResult {
  const now = input.now ?? Date.now();
  const store = input.store;
  const termSource = input.termSource ?? "explicit";
  if (!input.grantId?.trim()) return { outcome: "invalid", reason: "grant_id_required", term: null };
  if (termSource !== "explicit" && termSource !== "default_short") {
    return { outcome: "invalid", reason: "invalid_term_source", term: null };
  }
  let expiresAt: number | null = null;
  let receivedAt: number | null = null;
  let nextReviewAt: number | null = null;
  if (input.termKind === "fixed") {
    if (termSource === "default_short") {
      if (!safeTime(input.receivedAt)) return { outcome: "invalid", reason: "received_at_required", term: null };
      receivedAt = input.receivedAt;
      expiresAt = input.receivedAt + DEFAULT_SHORT_TERM_MS;
    } else {
      if (!safeTime(input.expiresAt)) return { outcome: "invalid", reason: "fixed_requires_expiry", term: null };
      if (input.expiresAt <= now) return { outcome: "invalid", reason: "already_expired", term: null };
      expiresAt = input.expiresAt;
    }
  } else if (input.termKind === "until_cancelled") {
    if (termSource !== "explicit") return { outcome: "invalid", reason: "ongoing_requires_explicit", term: null };
    if (!safeTime(input.nextReviewAt)) return { outcome: "invalid", reason: "ongoing_requires_next_review", term: null };
    if (input.expiresAt !== undefined && input.expiresAt !== null) {
      return { outcome: "invalid", reason: "ongoing_must_not_have_expiry", term: null };
    }
    nextReviewAt = input.nextReviewAt;
  } else {
    return { outcome: "invalid", reason: "invalid_term_kind", term: null };
  }
  return store.transaction((tx) => {
    ensureGrantTermSchema(tx.db);
    if (has(tx.db, "control_grant")) {
      const grant = tx.db.prepare("SELECT id FROM control_grant WHERE id = ?").get(input.grantId) as Row | undefined;
      if (!grant) return { outcome: "invalid" as const, reason: "grant_not_found", term: null };
    }
    if (has(tx.db, CONTROL_GRANT_TERM_TABLE)) {
      const ccore = tx.db.prepare("SELECT * FROM control_grant_term WHERE grant_id = ?").get(input.grantId) as Row | undefined;
      if (ccore) {
        const current = readGrantTerm(tx.db, input.grantId, now);
        const same = current !== null && current.kind === input.termKind
          && (input.termKind === "until_cancelled" ? current.nextReviewAt === nextReviewAt : current.expiresAt === expiresAt);
        return same
          ? { outcome: "duplicate" as const, reason: "term_unchanged", term: current }
          : { outcome: "denied" as const, reason: "term_conflict", term: current };
      }
    }
    const existing = tx.db.prepare("SELECT * FROM grant_term_v2 WHERE grant_id = ?").get(input.grantId) as Row | undefined;
    if (existing) {
      const same = String(existing.term_kind) === input.termKind
        && (existing.expires_at === null ? expiresAt === null : Number(existing.expires_at) === expiresAt)
        && (existing.next_review_at === null ? nextReviewAt === null : Number(existing.next_review_at) === nextReviewAt);
      if (same) return { outcome: "duplicate" as const, reason: "term_unchanged", term: termFromRow(existing, now) };
      return { outcome: "denied" as const, reason: "term_conflict", term: termFromRow(existing, now) };
    }
    tx.db.prepare(`INSERT INTO grant_term_v2
      (grant_id, term_kind, term_source, expires_at, next_review_at, received_at, version, created_at, updated_at)
      VALUES (?,?,?,?,?,?,1,?,?)`).run(
      input.grantId, input.termKind, termSource, expiresAt, nextReviewAt, receivedAt, now, now,
    );
    // W12's grant_term_v2 is a legacy/backfill view only. When c-core owns
    // the authoritative control_grant_term table, W12 never inserts a second
    // authoritative row or rewrites control_grant: a c-core term (fixed
    // explicit for every new grant) is immutable from W12's perspective.
    // Backfill rows written here remain readable only when no authoritative
    // control_grant_term row exists; merging does not duplicate them.
    return { outcome: "applied" as const, reason: null, term: readGrantTerm(tx.db, input.grantId, now) };
  });
}

function readGrantTerm(db: DatabaseSync, grantId: string, now: number): GrantTerm | null {
  const grant = has(db, "control_grant")
    ? db.prepare("SELECT id, state, expires_at FROM control_grant WHERE id = ?").get(grantId) as Row | undefined
    : undefined;
  if (has(db, CONTROL_GRANT_TERM_TABLE)) {
    const row = db.prepare("SELECT * FROM control_grant_term WHERE grant_id = ?").get(grantId) as Row | undefined;
    if (row) {
      const kind = String(row.term_kind);
      if (kind !== "fixed" && kind !== "until_cancelled") {
        return {
          grantId, kind: "unprovable", source: "unknown", expiresAt: null, nextReviewAt: null,
          receivedAt: null, active: false, ongoing: false, version: 1,
        };
      }
      const expiresAt = kind === "fixed" && grant && grant.expires_at !== null && grant.expires_at !== undefined
        ? Number(grant.expires_at) : null;
      const nextReviewAt = row.next_review_at === null || row.next_review_at === undefined ? null : Number(row.next_review_at);
      return {
        grantId, kind, source: String(row.term_source) as GrantTermSource, expiresAt, nextReviewAt,
        receivedAt: null,
        active: kind === "fixed"
          ? expiresAt !== null && expiresAt > now && String(grant?.state ?? "active") === "active"
          : nextReviewAt !== null,
        ongoing: kind === "until_cancelled", version: 1,
      };
    }
  }
  if (has(db, GRANT_TERM_TABLE)) {
    const row = db.prepare("SELECT * FROM grant_term_v2 WHERE grant_id = ?").get(grantId) as Row | undefined;
    if (row) return termFromRow(row, now);
  }
  if (!grant) return null;
  const expiresAt = grant.expires_at === null || grant.expires_at === undefined ? null : Number(grant.expires_at);
  if (expiresAt !== null) {
    return {
      grantId, kind: "fixed", source: "inferred_old", expiresAt, nextReviewAt: null, receivedAt: null,
      active: expiresAt > now && String(grant.state) === "active", ongoing: false, version: 1,
    };
  }
  return {
    grantId, kind: "unprovable", source: "missing", expiresAt: null, nextReviewAt: null, receivedAt: null,
    active: false, ongoing: false, version: 1,
  };
}

/**
 * Resolve one grant's term without writing. Explicit 2.1 rows win; otherwise
 * the legacy finite `expires_at` is used; a missing/null old term is
 * `unprovable` and never `until_cancelled`.
 */
export function grantTerm(store: LayerStore, grantId: string, now = Date.now()): GrantTerm | null {
  return readGrantTerm(store.db, grantId, now);
}

export function nextReviewDue(term: GrantTerm, now: number): boolean {
  return term.kind === "until_cancelled" && term.nextReviewAt !== null && term.nextReviewAt <= now;
}

export interface TermInspection {
  readonly terms: readonly GrantTerm[];
  readonly ongoing: readonly GrantTerm[];
  readonly expired: readonly GrantTerm[];
  readonly unprovable: readonly GrantTerm[];
  readonly readable: boolean;
  readonly unknownSemantics: readonly string[];
}

/** Read-only classification of every grant's term plus unknown 2.1 markers. */
export function inspectGrantTerms(store: LayerStore, now = Date.now()): TermInspection {
  const db = store.db;
  const unknown: string[] = [];
  const terms: GrantTerm[] = [];
  const explicitIds = new Set(terms.map((term) => term.grantId));
  // c-core C03/C04 authoritative per-grant term table (control_grant_term).
  if (has(db, CONTROL_GRANT_TERM_TABLE)) {
    for (const row of db.prepare("SELECT * FROM control_grant_term ORDER BY grant_id").all() as Row[]) {
      const id = String(row.grant_id);
      if (explicitIds.has(id)) continue;
      const kind = String(row.term_kind);
      const source = String(row.term_source);
      if (kind !== "fixed" && kind !== "until_cancelled") {
        unknown.push(`control_grant_term:${id}:${kind}`);
        continue;
      }
      if (!["explicit", "default_short", "until_cancelled"].includes(source)) {
        unknown.push(`control_grant_term:${id}:source:${source}`);
        continue;
      }
      if (kind === "until_cancelled" && (row.next_review_at === null || row.next_review_at === undefined)) {
        unknown.push(`control_grant_term:${id}:missing_next_review`);
        continue;
      }
      const term = readGrantTerm(db, id, now);
      if (term) {
        terms.push(term);
        explicitIds.add(id);
      }
    }
  }
  // Legacy/backfill terms: only for grants the authoritative c-core table
  // does not cover. A duplicate legacy row never overrides authority.
  if (has(db, GRANT_TERM_TABLE)) {
    for (const row of db.prepare("SELECT * FROM grant_term_v2 ORDER BY grant_id").all() as Row[]) {
      const id = String(row.grant_id);
      if (explicitIds.has(id)) continue;
      const kind = String(row.term_kind);
      if (kind !== "fixed" && kind !== "until_cancelled") {
        unknown.push(`grant_term:${id}:${kind}`);
        continue;
      }
      if (kind === "until_cancelled" && (row.next_review_at === null || row.next_review_at === undefined)) {
        unknown.push(`grant_term:${id}:missing_next_review`);
        continue;
      }
      terms.push(termFromRow(row, now));
      explicitIds.add(id);
    }
  }
  // Legacy grants without a 2.1 row stay visible to readers: a finite
  // expires_at is a fixed term; a missing/null old term is unprovable (and
  // explicitly NOT an ongoing until_cancelled grant).
  if (has(db, "control_grant")) {
    for (const row of db.prepare("SELECT id, state, expires_at FROM control_grant ORDER BY id").all() as Row[]) {
      const id = String(row.id);
      if (explicitIds.has(id)) continue;
      const expiresAt = row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at);
      if (expiresAt !== null) {
        terms.push({
          grantId: id, kind: "fixed", source: "inferred_old", expiresAt, nextReviewAt: null, receivedAt: null,
          active: expiresAt > now && String(row.state) === "active", ongoing: false, version: 1,
        });
      } else {
        terms.push({
          grantId: id, kind: "unprovable", source: "missing", expiresAt: null, nextReviewAt: null,
          receivedAt: null, active: false, ongoing: false, version: 1,
        });
      }
    }
  }
  // Future W03 columns, when present, must also be understood here.
  const grantColumns = columns(db, "control_grant");
  if (grantColumns.has("term_kind")) {
    for (const row of db.prepare("SELECT * FROM control_grant").all() as Row[]) {
      const kind = row.term_kind === null || row.term_kind === undefined ? null : String(row.term_kind);
      if (kind !== null && kind !== "fixed" && kind !== "until_cancelled") {
        unknown.push(`control_grant:${String(row.id)}:unknown_term_kind`);
      } else if (kind === "until_cancelled") {
        if (row.next_review_at === null || row.next_review_at === undefined) {
          unknown.push(`control_grant:${String(row.id)}:missing_next_review`);
        }
      } else if (kind === null && grantColumns.has("expires_at") && row.expires_at === null) {
        // Old missing term stays unprovable; not ongoing.
      }
    }
  }
  if (has(db, "control_decision")) {
    for (const row of db.prepare("SELECT decision_id, term_kind, term_source FROM control_decision").all() as Row[]) {
      const kind = row.term_kind === null || row.term_kind === undefined ? null : String(row.term_kind);
      const source = row.term_source === null || row.term_source === undefined ? null : String(row.term_source);
      // A held delegation with an unclear/unparseable duration is a legitimate
      // non-authorizing decision, not an unknown grant lifetime. Only fixed and
      // until_cancelled decisions can carry authority; all are migratable.
      if (kind !== null && kind !== "fixed" && kind !== "until_cancelled" && kind !== "unclear") {
        unknown.push(`control_decision:${String(row.decision_id)}:unknown_term_kind`);
      }
      if (source !== null && !["explicit", "default_short", "until_cancelled"].includes(source)) {
        unknown.push(`control_decision:${String(row.decision_id)}:unknown_term_source`);
      }
    }
  }
  if (has(db, "scope_state")) {
    const state = db.prepare("SELECT migration_version FROM scope_state WHERE id = 1").get() as Row | undefined;
    const version = state?.migration_version === null || state?.migration_version === undefined
      ? null : String(state.migration_version);
    if (version !== null && !SUPPORTED_LAYER_VERSIONS.some((item) => (/^\d+$/u.test(version) ? Number(version) === item
      : version.endsWith("." + String(item)) || version.endsWith("/" + String(item))))) {
      unknown.push(`scope_state:migration_version:${version}`);
    }
  }
  const ongoing = terms.filter((term) => term.kind === "until_cancelled");
  return {
    terms, ongoing,
    expired: terms.filter((term) => term.kind === "fixed" && !term.active),
    unprovable: terms.filter((term) => term.kind === "unprovable"),
    readable: unknown.length === 0, unknownSemantics: unknown,
  };
}

export const SUPPORTED_LAYER_VERSIONS: readonly number[] = [1, 2, 3, 4];
export const SUPPORTED_CONTRACT_VERSIONS = Object.freeze({
  C11: ["1.0", "2.0"] as readonly string[],
  C12: ["1.0", "2.0"] as readonly string[],
});
export const SUPPORTED_PUBLICATION_RULES: readonly string[] = ["c11@1.0", "c11@2.0"];

export interface SemanticsInspection {
  readonly layerFormat: string | null;
  readonly layerSchemaVersion: number;
  readonly migrationVersion: string | null;
  readonly publicationRule: string | null;
  readonly terms: TermInspection;
  readonly currentReader: { readonly allowed: boolean; readonly reason: string | null };
  readonly oldReader: { readonly allowed: boolean; readonly reason: string | null };
}

/**
 * Versioning hooks for the 2.1 cut. A reader must reject semantics it does not
 * know instead of treating a newer database as an empty/unconstrained one.
 * The precise W01/W03 schema bump is intentionally left to the final
 * integration step and only reported by W12.
 */
export function inspectSemantics(db: DatabaseSync, now = Date.now()): SemanticsInspection {
  const layerFormat = has(db, "store_meta")
    ? (db.prepare("SELECT format FROM store_meta WHERE id = 1").get() as Row | undefined)?.format as string | undefined ?? null
    : null;
  const userVersion = Number((db.prepare("PRAGMA user_version").get() as Row | undefined)?.user_version ?? 0);
  const migrationVersion = has(db, "scope_state")
    ? (db.prepare("SELECT migration_version FROM scope_state WHERE id = 1").get() as Row | undefined)?.migration_version as string | null | undefined ?? null
    : null;
  let publicationRule: string | null = null;
  if (has(db, "publication_meta")) {
    const row = db.prepare("SELECT rule_version FROM publication_meta WHERE id = 1").get() as Row | undefined;
    publicationRule = row?.rule_version === null || row?.rule_version === undefined ? null : String(row.rule_version);
  }
  const terms = inspectGrantTerms({ db } as unknown as LayerStore, now);
  const unknownReasons: string[] = [...terms.unknownSemantics];
  if (userVersion !== 0 && !SUPPORTED_LAYER_VERSIONS.includes(userVersion)) {
    unknownReasons.push(`user_version:${userVersion}`);
  }
  if (publicationRule !== null && !SUPPORTED_PUBLICATION_RULES.includes(publicationRule)) {
    unknownReasons.push(`publication_rule:${publicationRule}`);
  }
  const currentAllowed = unknownReasons.length === 0;
  // The explicit old reader (pre-2.1) understands only c11@1.0 and layer v3.
  const oldReasons: string[] = [];
  if (publicationRule !== null && publicationRule !== "c11@1.0") oldReasons.push("new_publication_semantics");
  if (userVersion > 3) oldReasons.push("new_layer_schema");
  if (terms.ongoing.length > 0) oldReasons.push("ongoing_term_unrepresentable");
  if (terms.unknownSemantics.length > 0) oldReasons.push("unknown_term_semantics");
  return {
    layerFormat, layerSchemaVersion: userVersion, migrationVersion, publicationRule, terms,
    currentReader: {
      allowed: currentAllowed,
      reason: currentAllowed ? null : unknownReasons[0] ?? "unknown_semantics",
    },
    oldReader: {
      allowed: oldReasons.length === 0,
      reason: oldReasons.length === 0 ? null : oldReasons[0] ?? "new_semantics",
    },
  };
}

export function inspectStoreSemantics(store: LayerStore, now = Date.now()): SemanticsInspection {
  return inspectSemantics(store.db, now);
}

/** Rollback guard: ongoing until_cancelled or unknown term semantics cannot be
 * represented by a pre-2.1 source. Finite old/2.1 grants can. */
export function assertTermsRepresentableForRollback(store: LayerStore, now = Date.now()): { readonly allowed: boolean; readonly reason: string | null } {
  const inspection = inspectSemantics(store.db, now);
  if (inspection.terms.unknownSemantics.length > 0) return { allowed: false, reason: "unknown_term_semantics" };
  if (inspection.terms.ongoing.length > 0) return { allowed: false, reason: "ongoing_term_unrepresentable" };
  return { allowed: true, reason: null };
}
