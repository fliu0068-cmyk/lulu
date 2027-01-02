import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { StorageError } from "../../core/store/errors.ts";
import type { LayerStore } from "../../core/store/store.ts";
import type { LayerTx } from "../../core/store/tx.ts";
import { ReflectionBook } from "../../core/reflection/index.ts";
import { applyTargetForgetTx } from "../../core/controls/forget-scope.ts";
import { runReflectionRecompute } from "../../core/reflection/recompute.ts";
import { appendIncrement } from "./journal.ts";
import {
  CLEANUP_COPY_CATEGORIES, CLEANUP_EXPIRY_STEPS, CLEANUP_FORGET_STEPS, MIGRATION_SCHEMA,
  type CleanupCopyCategory, type CleanupCopyState,
} from "./schema.ts";

type Row = Record<string, unknown>;

export type CleanupState = "disabled" | "clearing" | "partial" | "complete";

export interface CleanupRetention {
  readonly interestExcerptDays?: number;
  readonly researchDays?: number;
  readonly draftDays?: number;
  readonly suggestionDays?: number;
  readonly feedbackDays?: number;
}

export interface ForgetOptions {
  readonly store: LayerStore;
  readonly now?: number;
  readonly targetId?: string;
  /** Optional data-domain purpose for scoped forgetting (defaults to all). */
  readonly purpose?: string;
  readonly evidenceRoots?: readonly string[];
  readonly experienceIds?: readonly string[];
  readonly attemptIds?: readonly string[];
  readonly contentKeys?: readonly string[];
  readonly reason?: string;
  /** Append a deletion increment to this safety journal (separate file). */
  readonly journalFile?: string;
}

export interface ForgetResult {
  readonly runId: string;
  readonly state: CleanupState;
  readonly revokedRoots: number;
  readonly invalidatedEvidence: number;
  readonly invalidatedDerived: number;
  readonly copiedSteps: readonly string[];
}

export interface CleanupRunOptions {
  readonly now?: () => number;
  readonly retention?: CleanupRetention;
  /** Stop after this many steps; progress is committed step by step. */
  readonly haltAfter?: number;
}

export interface CleanupRunOutcome {
  readonly state: CleanupState;
  readonly processed: number;
  readonly halted: boolean;
  readonly runs: readonly CleanupRunStatus[];
}

export interface CleanupRunStatus {
  readonly runId: string;
  readonly kind: string;
  readonly state: CleanupState;
  readonly stepsDone: number;
  readonly stepsTotal: number;
  readonly cursor: number;
  readonly reason: string | null;
}

export interface CleanupStatus {
  readonly state: CleanupState;
  readonly runs: readonly CleanupRunStatus[];
  readonly copies: readonly { category: string; state: CleanupCopyState; note: string | null }[];
  readonly unverifiedCopies: readonly string[];
  readonly notes: readonly string[];
}

const DAY_MS = 86_400_000;

function has(db: DatabaseSync, table: string): boolean {
  return !!db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
}

function ensureW12(db: DatabaseSync): void {
  db.exec(MIGRATION_SCHEMA);
}

function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(",");
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  if (!has(db, table)) return new Set();
  return new Set((db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Row[])
    .map((row) => String(row.name)));
}

/** Withdraw W10 invitations for forgotten/cancelled attempts and remove their
 * invitation evidence. Invitations are never left countable after a cancel or
 * forget; no W10 source file is changed. */
function withdrawInvitationsForAttempts(db: DatabaseSync, attemptIds: readonly string[], now: number): number {
  if (attemptIds.length === 0 || !has(db, "opening_invitation")) return 0;
  const columns = tableColumns(db, "opening_invitation");
  const ph = placeholders(attemptIds);
  let changed = 0;
  if (columns.has("ineligible_reason")) {
    changed += Number(db.prepare(`UPDATE opening_invitation SET response_state = 'withdrawn',
      ineligible_reason = 'withdrawn', ineligible_at = COALESCE(ineligible_at, ?), updated_at = ?
      WHERE attempt_id IN (${ph}) AND response_state NOT IN ('replied','refused','withdrawn','expired','skipped')`)
      .run(now, now, ...attemptIds).changes);
  } else {
    changed += Number(db.prepare(`UPDATE opening_invitation SET response_state = 'withdrawn', updated_at = ?
      WHERE attempt_id IN (${ph}) AND response_state NOT IN ('replied','refused')`)
      .run(now, ...attemptIds).changes);
  }
  if (has(db, "opening_invitation_evidence")) {
    db.prepare(`DELETE FROM opening_invitation_evidence WHERE attempt_id IN (${ph})`).run(...attemptIds);
  }
  return changed;
}

function withdrawInvitationsForProposals(
  db: DatabaseSync, proposalIds: readonly string[], contentKeys: readonly string[], now: number,
): number {
  if (!has(db, "opening_invitation")) return 0;
  const ids = new Set<string>();
  if (proposalIds.length > 0) {
    const ph = placeholders(proposalIds);
    for (const row of db.prepare(`SELECT attempt_id FROM opening_invitation WHERE proposal_id IN (${ph})`).all(...proposalIds) as Row[]) {
      ids.add(String(row.attempt_id));
    }
  }
  if (contentKeys.length > 0) {
    const ph = placeholders(contentKeys);
    for (const row of db.prepare(`SELECT attempt_id FROM opening_invitation WHERE content_key IN (${ph})`).all(...contentKeys) as Row[]) {
      ids.add(String(row.attempt_id));
    }
  }
  return withdrawInvitationsForAttempts(db, [...ids], now);
}

/** Optional 2.1 registration/clarification tables owned by other packages.
 * If present, their target-linked rows are removed with the target; absent
 * tables are simply skipped. */
const OPTIONAL_TARGET_TABLES = [
  "registration_task", "registration_task_v2", "registration_ledger", "registration", "clarification",
  "clarification_request", "w03_registration", "control_clarification",
] as const;

function deleteOptionalTargetRows(db: DatabaseSync, target: string): void {
  for (const table of OPTIONAL_TARGET_TABLES) {
    if (!has(db, table)) continue;
    const cols = tableColumns(db, table);
    if (cols.has("target_id")) db.prepare(`DELETE FROM ${table} WHERE target_id = ?`).run(target);
    else if (cols.has("target")) db.prepare(`DELETE FROM ${table} WHERE target = ?`).run(target);
  }
}

function deleteOptionalAttemptRows(db: DatabaseSync, attemptIds: readonly string[]): void {
  if (attemptIds.length === 0) return;
  const ph = placeholders(attemptIds);
  for (const table of [
    "publication_provenance", "publication_provenance_quarantine", "publication_segment",
    "opening_invitation_evidence", "send_link", "send_link_v2", "publication_send_link",
  ]) {
    if (!has(db, table)) continue;
    const cols = tableColumns(db, table);
    if (cols.has("attempt_id")) db.prepare(`DELETE FROM ${table} WHERE attempt_id IN (${ph})`).run(...attemptIds);
  }
}

// ------------------------------------------------------------- forget -----

export interface ForgetSelectors {
  readonly targetId?: string;
  readonly purpose?: string;
  readonly evidenceRoots?: readonly string[];
  readonly experienceIds?: readonly string[];
  readonly attemptIds?: readonly string[];
  readonly contentKeys?: readonly string[];
}

/** Logical invalidation for a whole-item forget. Everything here is inside
 * the caller's single writable transaction; physical removal is a later,
 * restartable cleanup step. */
export function applyForgetTx(tx: LayerTx, selectors: ForgetSelectors, now: number): {
  revokedRoots: number; invalidatedEvidence: number; invalidatedDerived: number; revokedRootIds: readonly string[];
} {
  const db = tx.db;
  ensureW12(db);
  const purpose = selectors.purpose ?? "all";
  const roots = [...new Set(selectors.evidenceRoots ?? [])];
  const target = selectors.targetId;
  const experienceIds = [...new Set(selectors.experienceIds ?? [])];
  const attemptIds = [...new Set(selectors.attemptIds ?? [])];
  const contentKeys = [...new Set(selectors.contentKeys ?? [])];
  let invalidatedEvidence = 0;
  let invalidatedDerived = 0;
  let revokedRoots = 0;
  let revokedRootIds: readonly string[] = [];
  // A target-scoped forget resolves its own target/purpose rows. Explicit
  // roots supplied alongside a target are classified by the same resolver:
  // only roots exclusive to this target/purpose are revoked wholesale; a
  // shared root only loses the forgotten target's evidence.
  if (target !== undefined) {
    const scoped = applyTargetForgetTx(tx, { targets: [target], purpose, now, extraRoots: roots });
    revokedRoots = scoped.revokedRoots;
    revokedRootIds = scoped.revokedRootIds;
    invalidatedEvidence += scoped.invalidatedEvidence;
    invalidatedDerived += scoped.invalidatedDerived;
  } else {
    for (const root of roots) {
      const evidence = has(db, "evidence_use")
        ? Number((db.prepare("SELECT count(*) AS n FROM evidence_use WHERE root_id = ? AND state = 'current'").get(root) as Row).n) : 0;
      if (evidence > 0 || (has(db, "derived_object") && db.prepare("SELECT 1 AS ok FROM derived_object WHERE id = ? LIMIT 1").get(root))) {
        try {
          const result = tx.revoke({ targetType: "evidence_root", targetId: root, reason: "owner_forget" });
          invalidatedEvidence += result.invalidatedEvidence;
          invalidatedDerived += result.invalidatedDerived;
          revokedRoots += 1;
          revokedRootIds = [...revokedRootIds, root];
          continue;
        } catch { /* fall through to a direct invalidation for a legacy root */ }
      }
      if (has(db, "evidence_use")) {
        invalidatedEvidence += Number(db.prepare("UPDATE evidence_use SET state = 'invalid', invalidated_at = ? WHERE root_id = ? AND state = 'current'")
          .run(now, root).changes);
      }
      if (has(db, "derived_object")) {
        invalidatedDerived += Number(db.prepare("UPDATE derived_object SET state = 'invalid', invalidated_at = ? WHERE state = 'current' AND (payload LIKE ? OR id = ?)")
          .run(now, `%${root}%`, root).changes);
      }
      if (has(db, "replay_mark")) {
        db.prepare("INSERT OR IGNORE INTO replay_mark(key, first_at, seq, reason) VALUES (?, ?, ?, 'owner_forget')")
          .run(`evidence_root:${root}`, now, Number((db.prepare("SELECT revocation_seq AS s FROM scope_state WHERE id = 1").get() as Row).s));
      }
    }
  }
  if (target !== undefined) {
    const scopedPurpose = (table: string, column = "target_id") => {
      if (purpose === "all") db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(target);
      else db.prepare(`DELETE FROM ${table} WHERE ${column} = ? AND (purpose = ? OR purpose = 'all')`).run(target, purpose);
    };
    if (has(db, "control_question")) scopedPurpose("control_question");
    if (has(db, "control_subscription")) scopedPurpose("control_subscription");
    if (has(db, "control_skip")) scopedPurpose("control_skip");
    if (has(db, "control_content")) scopedPurpose("control_content");
    if (has(db, "grant_term_v2")) {
      if (purpose === "all") db.prepare("DELETE FROM grant_term_v2 WHERE grant_id IN (SELECT id FROM control_grant WHERE target_id = ?)").run(target);
      else db.prepare("DELETE FROM grant_term_v2 WHERE grant_id IN (SELECT id FROM control_grant WHERE target_id = ? AND (purpose = ? OR purpose = 'all'))").run(target, purpose);
    }
    if (has(db, "control_grant_term")) {
      if (purpose === "all") db.prepare("DELETE FROM control_grant_term WHERE grant_id IN (SELECT id FROM control_grant WHERE target_id = ?)").run(target);
      else db.prepare("DELETE FROM control_grant_term WHERE grant_id IN (SELECT id FROM control_grant WHERE target_id = ? AND (purpose = ? OR purpose = 'all'))").run(target, purpose);
    }
    if (has(db, "control_grant")) scopedPurpose("control_grant");
    if (has(db, "control_restriction")) scopedPurpose("control_restriction");
    if (has(db, "control_evidence_link") && purpose === "all") {
      // Links are generic "control" attribution, not the target's data
      // domain. Scoped forgets keep them as tombstones so later forgets of
      // another purpose can still discover the same inbound roots.
      db.prepare("DELETE FROM control_evidence_link WHERE target_id = ?").run(target);
    }
    if (has(db, "control_target_map") && purpose === "all") {
      db.prepare("DELETE FROM control_target_map WHERE from_target = ? OR to_target = ?").run(target, target);
    }
    if (has(db, "control_decision")) scopedPurpose("control_decision");
    if (has(db, "control_event_slot") && purpose === "all") db.prepare("DELETE FROM control_event_slot WHERE target_id = ?").run(target);
    if (has(db, "control_registration")) scopedPurpose("control_registration");
    if (has(db, "control_log")) {
      if (purpose === "all") db.prepare("UPDATE control_log SET target_id = NULL, source_target = NULL, reason = NULL, forgotten = 1 WHERE target_id = ? OR source_target = ?").run(target, target);
      else db.prepare("UPDATE control_log SET target_id = NULL, source_target = NULL, reason = NULL, forgotten = 1 WHERE (target_id = ? OR source_target = ?) AND (purpose = ? OR purpose = 'all')").run(target, target, purpose);
    }
    if (purpose === "all") deleteOptionalTargetRows(db, target);
    if (has(db, "pending_task")) {
      db.prepare(`INSERT OR IGNORE INTO pending_task(id, kind, target_type, target_id, target_revision, reason, state, created_at, updated_at, attempts)
        VALUES (?, 'cleanup', 'forget', ?, 0, 'owner_forget', 'pending', ?, ?, 0)`).run("cleanup:" + target, target, now, now);
    }
  }
  // A target-only forget removes orphaned W06 learning rows even when the
  // caller supplied no evidence roots (legacy/synthetic rows with no backing
  // evidence). Rows whose root is still a real evidence root remain invalid
  // here and are physically removed by the restartable W12 cleanup, which is
  // what makes an interrupted cleanup resumable. Purpose still scopes:
  // opening/research forget leaves target learning feedback intact.
  if (target !== undefined) {
    const backed = (table: string, column: string, alias: string): boolean => {
      if (!has(db, table) || !has(db, "evidence_use")) return false;
      const link = has(db, "control_evidence_link")
        ? ` OR EXISTS (SELECT 1 FROM control_evidence_link l WHERE l.root_id = ${alias}.root_id)` : "";
      const found = db.prepare(`SELECT 1 AS ok FROM ${table} ${alias}
        WHERE ${alias}.${column} = ? AND (EXISTS (SELECT 1 FROM evidence_use e WHERE e.root_id = ${alias}.root_id)${link}) LIMIT 1`).get(target);
      return !!found;
    };
    if (has(db, "interest_contribution") && purpose === "all"
      && !backed("interest_contribution", "topic_id", "c")) {
      db.prepare("DELETE FROM interest_contribution WHERE topic_id = ?").run(target);
    }
    if (has(db, "interest_feedback") && (purpose === "all" || purpose === "learning")
      && !backed("interest_feedback", "target_id", "f")) {
      db.prepare("DELETE FROM interest_feedback WHERE target_id = ?").run(target);
    }
  }
  // Whole roots that the scoped resolver actually revoked (or explicit roots
  // when no target was given) may still carry legacy/root-keyed rows.
  const cleanupRoots = target !== undefined ? [...revokedRootIds] : roots;
  if (cleanupRoots.length > 0) {
    const ph = placeholders(cleanupRoots);
    if (has(db, "interest_contribution")) db.prepare(`DELETE FROM interest_contribution WHERE root_id IN (${ph})`).run(...cleanupRoots);
    if (has(db, "interest_feedback")) db.prepare(`DELETE FROM interest_feedback WHERE root_id IN (${ph})`).run(...cleanupRoots);
    if (target !== undefined) {
      if (has(db, "interest_contribution") && purpose === "all") db.prepare("DELETE FROM interest_contribution WHERE topic_id = ?").run(target);
      if (has(db, "interest_feedback") && (purpose === "all" || purpose === "learning")) db.prepare("DELETE FROM interest_feedback WHERE target_id = ?").run(target);
    }
    const affected = has(db, "research_question")
      ? (db.prepare(`SELECT question_id FROM research_question WHERE grant_target IN (${ph}) OR subject_id IN
          (SELECT subject_id FROM research_subject WHERE ref IN (${ph}))`).all(...cleanupRoots, ...cleanupRoots) as Row[]).map((row) => String(row.question_id))
      : [];
    for (const questionId of affected) clearResearchQuestion(db, questionId, now);
    if (has(db, "reflection_experience")) {
      for (const root of cleanupRoots) {
        const ids = (db.prepare("SELECT DISTINCT experience_id FROM reflection_experience WHERE support_groups_json LIKE ?")
          .all(`%${root}%`) as Row[]).map((row) => String(row.experience_id));
        for (const id of ids) if (!experienceIds.includes(id)) experienceIds.push(id);
      }
    }
    if (has(db, "reflection_root")) db.prepare(`DELETE FROM reflection_root WHERE root_id IN (${ph})`).run(...cleanupRoots);
  }
  const forgottenExperienceIds = new Set(experienceIds);
  for (const id of [...forgottenExperienceIds]) {
    if (has(db, "reflection_experience")) {
      db.prepare("UPDATE reflection_experience SET status = 'retired', status_reason = 'owner_forget', support_groups_json = '[]', updated_at = ? WHERE experience_id = ?")
        .run(now, id);
    }
    if (has(db, "reflection_trial")) db.prepare("DELETE FROM reflection_trial WHERE experience_id = ?").run(id);
    if (has(db, "reflection_negative_result")) db.prepare("DELETE FROM reflection_negative_result WHERE experience_id = ?").run(id);
    if (has(db, "reflection_strategy_suggestion")) db.prepare("DELETE FROM reflection_strategy_suggestion WHERE experience_id = ?").run(id);
  }
  if (has(db, "opening_candidate") && contentKeys.length > 0) {
    const keys = new Set(contentKeys);
    const list = [...keys];
    const ph = placeholders(list);
    const proposalIds = has(db, "opening_proposal")
      ? (db.prepare(`SELECT proposal_id FROM opening_proposal WHERE content_key IN (${ph})`).all(...list) as Row[])
        .map((row) => String(row.proposal_id))
      : [];
    withdrawInvitationsForProposals(db, proposalIds, list, now);
    db.prepare(`UPDATE opening_candidate SET state = 'withdrawn', title = NULL, body = NULL, support_groups = '[]', updated_at = ?
      WHERE content_key IN (${ph})`).run(now, ...list);
    if (has(db, "opening_proposal")) {
      db.prepare(`UPDATE opening_proposal SET state = 'withdrawn', text = '', snapshot_json = '{}', updated_at = ?
        WHERE content_key IN (${ph})`).run(now, ...list);
    }
    if (has(db, "opening_decision")) {
      db.prepare(`UPDATE opening_decision SET text = NULL, result_json = '{}', ranking_json = '[]'
        WHERE content_key IN (${ph})`).run(...list);
    }
  }
  if (attemptIds.length > 0) {
    const ph = placeholders(attemptIds);
    withdrawInvitationsForAttempts(db, attemptIds, now);
    deleteOptionalAttemptRows(db, attemptIds);
    if (has(db, "publication_reference")) db.prepare(`DELETE FROM publication_reference WHERE attempt_id IN (${ph})`).run(...attemptIds);
    if (has(db, "publication_correction")) db.prepare(`DELETE FROM publication_correction WHERE attempt_id IN (${ph})`).run(...attemptIds);
    if (has(db, "publication_attempt_meta")) db.prepare(`DELETE FROM publication_attempt_meta WHERE attempt_id IN (${ph})`).run(...attemptIds);
  }
  if (target === undefined && has(db, "pending_task")) {
    const targetId = roots[0] ?? experienceIds[0] ?? attemptIds[0] ?? contentKeys[0] ?? "forget";
    db.prepare(`INSERT OR IGNORE INTO pending_task(id, kind, target_type, target_id, target_revision, reason, state, created_at, updated_at, attempts)
      VALUES (?, 'cleanup', 'forget', ?, 0, 'owner_forget', 'pending', ?, ?, 0)`).run("cleanup:" + targetId, targetId, now, now);
  }
  return { revokedRoots, invalidatedEvidence, invalidatedDerived, revokedRootIds };
}

function clearResearchQuestion(db: DatabaseSync, questionId: string, now: number): void {
  if (has(db, "research_question")) {
    db.prepare("UPDATE research_question SET status = 'closed', hypothesis = '', grant_state = 'revoked', closed_at = COALESCE(closed_at, ?), grant_revision = 'revoked', updated_at = ?, version = version + 1 WHERE question_id = ?")
      .run(now, now, questionId);
  }
  if (has(db, "research_document")) {
    db.prepare("UPDATE research_document SET record_json = '{}', state = 'invalid', updated_at = ?, row_version = row_version + 1 WHERE question_id = ?")
      .run(now, questionId);
  }
  if (has(db, "research_finding")) {
    db.prepare("UPDATE research_finding SET summary = '', state = 'invalid', updated_at = ?, version = version + 1 WHERE question_id = ?")
      .run(now, questionId);
  }
  if (has(db, "research_round")) {
    db.prepare("UPDATE research_round SET items_json = '[]', plan_json = NULL, candidates_json = '[]', version = version + 1 WHERE question_id = ?")
      .run(questionId);
  }
  if (has(db, "research_claim")) db.prepare("UPDATE research_claim SET text = '', updated_at = ? WHERE question_id = ?").run(now, questionId);
  if (has(db, "research_gap")) db.prepare("UPDATE research_gap SET reason = NULL, target = NULL, updated_at = ? WHERE question_id = ?").run(now, questionId);
  if (has(db, "research_evidence_link")) db.prepare("UPDATE research_evidence_link SET quote = NULL, updated_at = ? WHERE question_id = ?").run(now, questionId);
  if (has(db, "research_source_plan")) db.prepare("UPDATE research_source_plan SET terms_json = '[]', origins_json = '[]', targets_json = '[]', source_ids_json = '[]', updated_at = ? WHERE question_id = ?").run(now, questionId);
  if (has(db, "research_strategy_review")) db.prepare("UPDATE research_strategy_review SET finding = NULL, remaining_gap = NULL WHERE question_id = ?").run(questionId);
  if (has(db, "research_grant")) db.prepare("UPDATE research_grant SET state = 'revoked', reason = 'owner_forget', version = version + 1 WHERE question_id = ?").run(questionId);
}

function insertForgetCleanupRun(
  tx: LayerTx, runId: string, now: number, targetId: string | null,
  selectors: ForgetSelectors, reason: string,
): void {
  const db = tx.db;
  db.prepare(`INSERT INTO w12_cleanup_run(run_id, kind, state, requested_at, updated_at, target, cursor, steps_json, selectors_json, deleted_json, notes_json, reason)
    VALUES (?, 'forget', 'clearing', ?, ?, ?, 0, ?, ?, '{}', '[]', ?)`).run(
    runId, now, now, targetId, JSON.stringify(CLEANUP_FORGET_STEPS), JSON.stringify({ selectors, reason }),
    reason,
  );
  for (const step of CLEANUP_FORGET_STEPS) {
    db.prepare("INSERT INTO w12_cleanup_step(run_id, step, state, updated_at) VALUES (?, ?, 'pending', ?)").run(runId, step, now);
  }
  for (const category of CLEANUP_COPY_CATEGORIES) {
    if (category === "host_chat" || category === "host_notes") {
      db.prepare("INSERT OR IGNORE INTO w12_cleanup_copy(category, state, note, updated_at) VALUES (?, 'not_managed', 'host-controlled', ?)")
        .run(category, now);
    } else {
      db.prepare(`INSERT INTO w12_cleanup_copy(category, state, note, updated_at) VALUES (?, 'unverified', ?, ?)
        ON CONFLICT(category) DO UPDATE SET state = 'unverified', note = excluded.note, updated_at = excluded.updated_at`)
        .run(category, "forget:" + runId, now);
    }
  }
}

export function requestForget(options: ForgetOptions): ForgetResult {
  if (!options.targetId && !(options.evidenceRoots?.length) && !(options.experienceIds?.length)
    && !(options.attemptIds?.length) && !(options.contentKeys?.length)) {
    throw new StorageError("invalid", "A forget request needs a target, root, experience or attempt");
  }
  const now = options.now ?? Date.now();
  const runId = "forget:" + randomUUID();
  const selectors: ForgetSelectors = {
    ...(options.targetId !== undefined ? { targetId: options.targetId } : {}),
    ...(options.purpose !== undefined ? { purpose: options.purpose } : {}),
    ...(options.evidenceRoots ? { evidenceRoots: options.evidenceRoots } : {}),
    ...(options.experienceIds ? { experienceIds: options.experienceIds } : {}),
    ...(options.attemptIds ? { attemptIds: options.attemptIds } : {}),
    ...(options.contentKeys ? { contentKeys: options.contentKeys } : {}),
  };
  const outcome = options.store.transaction((tx) => {
    ensureW12(tx.db);
    const result = applyForgetTx(tx, selectors, now);
    // Verify only the roots actually revoked wholesale. A shared explicit
    // root stays readable for the other target and must not make the run
    // report an incomplete cleanup forever.
    const effective: ForgetSelectors = options.targetId !== undefined
      ? { ...selectors, evidenceRoots: [...result.revokedRootIds] }
      : selectors;
    insertForgetCleanupRun(tx, runId, now, options.targetId ?? null, effective, options.reason ?? "owner_forget");
    if (options.journalFile) {
      appendIncrement(options.journalFile, "deletion", { ...selectors, runId, reason: options.reason ?? "owner_forget" }, now);
    }
    return result;
  });
  return {
    runId, state: "clearing", revokedRoots: outcome.revokedRoots,
    invalidatedEvidence: outcome.invalidatedEvidence, invalidatedDerived: outcome.invalidatedDerived,
    copiedSteps: CLEANUP_FORGET_STEPS,
  };
}

export interface AppliedForgetCleanupOptions {
  readonly store: LayerStore;
  readonly now?: number;
  readonly targetId: string;
  /** Purpose already applied by W03; replayed by backup restore. */
  readonly purpose?: string;
  /** Expanded targets removed by the already-committed W03 forget. */
  readonly targets?: readonly string[];
  /** W03 removed the full target control surface regardless of data purpose. */
  readonly wholeTargetControl?: boolean;
  /** W01 evidence roots the already-committed forget revoked wholesale. */
  readonly evidenceRoots?: readonly string[];
  readonly reason?: string;
  /** Append a deletion increment to this safety journal (separate file). */
  readonly journalFile?: string;
}

export interface AppliedForgetCleanupResult {
  readonly runId: string;
  readonly state: CleanupState;
  readonly copiedSteps: readonly string[];
}

/**
 * Start W12 cleanup for a forget that W03 already applied atomically in the
 * observation commit. It never repeats target invalidation: a later event in
 * the same batch may legitimately have re-authorized the target. Only the
 * captured wholesale-revoked evidence roots are verified; the generic W12
 * steps still physically remove every invalid row for all affected scopes.
 */
export function requestAppliedForgetCleanup(options: AppliedForgetCleanupOptions): AppliedForgetCleanupResult {
  const now = options.now ?? Date.now();
  const runId = "forget:" + randomUUID();
  const evidenceRoots = [...new Set((options.evidenceRoots ?? []).filter((root) => root.length > 0))];
  const selectors: ForgetSelectors = evidenceRoots.length > 0 ? { evidenceRoots } : {};
  const reason = options.reason ?? "owner_control_forget";
  options.store.transaction((tx) => {
    ensureW12(tx.db);
    insertForgetCleanupRun(tx, runId, now, options.targetId, selectors, reason);
    if (options.journalFile) {
      const targets = [...new Set((options.targets ?? []).map(String).filter((value) => value.length > 0))];
      appendIncrement(options.journalFile, "deletion", {
        targetId: options.targetId,
        ...(options.purpose ? { purpose: options.purpose } : {}),
        ...(targets.length > 0 ? { targets } : {}),
        ...(options.wholeTargetControl === true ? { wholeTargetControl: true } : {}),
        ...(evidenceRoots.length > 0 ? { evidenceRoots } : {}),
        runId, reason,
      }, now);
    }
  });
  return { runId, state: "clearing", copiedSteps: CLEANUP_FORGET_STEPS };
}

/**
 * Replay W03's whole-target control-surface removal on an old backup. W03
 * forget removes grants/subscriptions/decisions/registrations/slots/link rows
 * regardless of the data-domain purpose, while W12's applyForgetTx keeps its
 * purpose-scoped control deletion for direct W12 selector requests. Restore
 * uses both: applyForgetTx for data purpose, then this helper for the control
 * surface recorded as already applied by W03.
 */
export function applyWholeTargetControlForgetTx(
  tx: LayerTx, targets: readonly string[], now: number, purpose: string = "all",
): void {
  const db = tx.db;
  const items = [...new Set(targets.map(String).filter((value) => value.length > 0))];
  for (const item of items) {
    for (const table of [
      "control_grant", "control_restriction", "control_subscription", "control_skip",
      "control_question", "control_content", "control_registration",
      "control_event_slot",
    ]) {
      if (has(db, table)) db.prepare(`DELETE FROM ${table} WHERE target_id = ?`).run(item);
    }
    // Decisions and logs also carry delegation-quote attribution. On a scoped
    // forget retain out-of-scope tombstones (all-purpose forget removes all),
    // while active authority above is still removed for the whole target.
    if (has(db, "control_decision")) {
      if (purpose === "all") db.prepare("DELETE FROM control_decision WHERE target_id = ?").run(item);
      else db.prepare(`DELETE FROM control_decision WHERE target_id = ? AND (purpose = ? OR purpose = 'all')`)
        .run(item, purpose);
    }
    if (has(db, "control_evidence_link") && purpose === "all") {
      db.prepare("DELETE FROM control_evidence_link WHERE target_id = ?").run(item);
    }
    if (has(db, "control_target_map")) {
      db.prepare("DELETE FROM control_target_map WHERE from_target = ? OR to_target = ?").run(item, item);
    }
    if (has(db, "hold")) {
      db.prepare("UPDATE hold SET state = 'released', updated_at = ? WHERE state = 'active' AND target_id = ?").run(now, item);
    }
    if (has(db, "control_log")) {
      if (purpose === "all") {
        db.prepare("UPDATE control_log SET target_id = NULL, source_target = NULL, forgotten = 1 WHERE target_id = ? OR source_target = ?")
          .run(item, item);
      } else {
        db.prepare(`UPDATE control_log SET target_id = NULL, source_target = NULL, forgotten = 1
          WHERE (target_id = ? OR source_target = ?) AND (purpose = ? OR purpose = 'all')`).run(item, item, purpose);
      }
    }
  }
  if (has(db, "grant_term_v2")) {
    db.prepare("DELETE FROM grant_term_v2 WHERE grant_id NOT IN (SELECT id FROM control_grant)").run();
  }
  if (has(db, "control_grant_term")) {
    db.prepare("DELETE FROM control_grant_term WHERE grant_id NOT IN (SELECT id FROM control_grant)").run();
  }
}

// ------------------------------------------------------ physical cleanup --

function countChanges(db: DatabaseSync, sql: string, params: readonly (string | number | null)[]): number {
  return Number(db.prepare(sql).run(...params).changes);
}

function w01Invalidated(tx: LayerTx, now: number): number {
  const db = tx.db;
  let deleted = 0;
  if (has(db, "evidence_use")) {
    const expired = db.prepare("SELECT id FROM evidence_use WHERE state = 'current' AND expires_at IS NOT NULL AND expires_at <= ?").all(now) as Row[];
    for (const row of expired) {
      try { tx.revoke({ targetType: "evidence", targetId: String(row.id), reason: "expired" }); } catch { /* continue cleanup */ }
    }
    deleted += countChanges(db, "DELETE FROM evidence_use WHERE state != 'current'", []);
  }
  if (has(db, "derived_object")) {
    deleted += countChanges(db, "DELETE FROM derived_object WHERE state != 'current'", []);
  }
  if (has(db, "support_member")) {
    db.exec(`DELETE FROM support_member WHERE (member_type = 'evidence' AND NOT EXISTS (SELECT 1 FROM evidence_use e WHERE e.id = support_member.member_id AND e.revision = support_member.member_revision))
      OR (member_type = 'derived' AND NOT EXISTS (SELECT 1 FROM derived_object d WHERE d.id = support_member.member_id AND d.revision = support_member.member_revision))`);
  }
  if (has(db, "support_group")) {
    db.exec(`DELETE FROM support_group WHERE NOT EXISTS (SELECT 1 FROM derived_object d WHERE d.type = support_group.owner_type
      AND d.id = support_group.owner_id AND d.revision = support_group.owner_revision)`);
    if (has(db, "support_member")) db.exec("DELETE FROM support_member WHERE group_id NOT IN (SELECT id FROM support_group)");
  }
  if (has(db, "derived_dependency")) {
    db.exec(`DELETE FROM derived_dependency WHERE NOT EXISTS (SELECT 1 FROM derived_object d WHERE d.type = derived_dependency.owner_type
      AND d.id = derived_dependency.owner_id AND d.revision = derived_dependency.owner_revision)`);
  }
  if (has(db, "draft")) {
    deleted += countChanges(db, "DELETE FROM draft WHERE state = 'invalidated' AND updated_at <= ?", [now - 30 * DAY_MS]);
  }
  return deleted;
}

function w01Tasks(tx: LayerTx, now: number): number {
  const db = tx.db;
  if (!has(db, "pending_task")) return 0;
  return countChanges(db, "UPDATE pending_task SET state = 'done', attempts = attempts + 1, updated_at = ?, note = 'w12_cleanup' WHERE kind = 'cleanup' AND state IN ('pending','running')", [now]);
}

function w06Cleanup(tx: LayerTx, now: number, retention: CleanupRetention): number {
  const db = tx.db;
  let deleted = 0;
  const excerptCutoff = now - (retention.interestExcerptDays ?? 7) * DAY_MS;
  const feedbackCutoff = now - (retention.feedbackDays ?? 30) * DAY_MS;
  if (has(db, "interest_contribution")) {
    deleted += countChanges(db, `DELETE FROM interest_contribution WHERE state != 'current' OR evidence_expires_at <= ? OR stat_expires_at <= ?`, [now, now]);
    deleted += countChanges(db, `UPDATE interest_contribution SET quote_span = NULL
      WHERE quote_span IS NOT NULL AND (occurred_at <= ? OR evidence_expires_at <= ?)`, [excerptCutoff, now]);
  }
  if (has(db, "interest_feedback")) {
    deleted += countChanges(db, `DELETE FROM interest_feedback
      WHERE state != 'current' OR evidence_expires_at <= ? OR stat_expires_at <= ? OR occurred_at <= ?`,
      [now, now, feedbackCutoff]);
  }
  if (has(db, "lulu_idea")) {
    deleted += countChanges(db, "DELETE FROM lulu_idea WHERE expires_at <= ?", [now]);
  }
  return deleted;
}

function w08Cleanup(tx: LayerTx, now: number, retention: CleanupRetention): number {
  const db = tx.db;
  let deleted = 0;
  const days = retention.researchDays ?? 30;
  const cutoff = now - days * DAY_MS;
  const closed = has(db, "research_question")
    ? (db.prepare("SELECT question_id FROM research_question WHERE status = 'closed' AND closed_at IS NOT NULL AND closed_at <= ?").all(cutoff) as Row[])
      .map((row) => String(row.question_id))
    : [];
  if (has(db, "research_document")) {
    deleted += countChanges(db, "UPDATE research_document SET record_json = '{}', state = CASE WHEN state = 'current' THEN 'expired' ELSE state END, updated_at = ?, row_version = row_version + 1 WHERE state != 'current' OR question_id IN (SELECT question_id FROM research_question WHERE status = 'closed' AND closed_at IS NOT NULL AND closed_at <= ?)", [now, cutoff]);
  }
  if (closed.length > 0) {
    const ph = placeholders(closed);
    if (has(db, "research_finding")) db.prepare(`UPDATE research_finding SET summary = '', updated_at = ? WHERE question_id IN (${ph})`).run(now, ...closed);
    if (has(db, "research_round")) {
      db.prepare(`UPDATE research_round SET items_json = '[]', plan_json = NULL, candidates_json = '[]' WHERE question_id IN (${ph})`)
        .run(...closed);
    }
    if (has(db, "research_claim")) db.prepare(`UPDATE research_claim SET text = '', updated_at = ? WHERE question_id IN (${ph})`).run(now, ...closed);
    if (has(db, "research_evidence_link")) db.prepare(`UPDATE research_evidence_link SET quote = NULL, updated_at = ? WHERE question_id IN (${ph})`).run(now, ...closed);
  }
  return deleted;
}

function w09Cleanup(tx: LayerTx, now: number, retention: CleanupRetention): number {
  const db = tx.db;
  let deleted = 0;
  if (!has(db, "reflection_experience")) return 0;
  const retired = (db.prepare("SELECT DISTINCT experience_id FROM reflection_experience WHERE status IN ('retired','forgotten') OR (expires_at IS NOT NULL AND expires_at <= ?)")
    .all(now) as Row[]).map((row) => String(row.experience_id));
  if (has(db, "reflection_trial") && retired.length > 0) {
    deleted += countChanges(db, `DELETE FROM reflection_trial WHERE experience_id IN (${placeholders(retired)})`, retired);
  }
  if (has(db, "reflection_negative_result") && retired.length > 0) {
    deleted += countChanges(db, `DELETE FROM reflection_negative_result WHERE experience_id IN (${placeholders(retired)})`, retired);
  }
  if (has(db, "reflection_attribution") && retired.length > 0) {
    deleted += countChanges(db, `DELETE FROM reflection_attribution WHERE experience_id IN (${placeholders(retired)})`, retired);
  }
  if (has(db, "reflection_strategy_suggestion")) {
    const cutoff = now - (retention.suggestionDays ?? 30) * DAY_MS;
    deleted += countChanges(db, "DELETE FROM reflection_strategy_suggestion WHERE status != 'proposed' OR created_at <= ?", [cutoff]);
    if (retired.length > 0) {
      deleted += countChanges(db, `DELETE FROM reflection_strategy_suggestion WHERE experience_id IN (${placeholders(retired)})`, retired);
    }
  }
  deleted += countChanges(db, "UPDATE reflection_experience SET support_groups_json = '[]', owner_instruction_json = NULL WHERE status IN ('retired','forgotten')", []);
  return deleted;
}

function w10Cleanup(tx: LayerTx, now: number, retention: CleanupRetention): number {
  const db = tx.db;
  let deleted = 0;
  if (has(db, "opening_candidate")) {
    db.prepare("UPDATE opening_candidate SET title = NULL, body = NULL, support_groups = '[]', updated_at = ? WHERE state != 'current' OR valid_until <= ?").run(now, now);
  }
  if (has(db, "opening_proposal")) {
    deleted += countChanges(db, "DELETE FROM opening_proposal WHERE state != 'proposed' OR expires_at <= ?", [now]);
  }
  if (has(db, "opening_decision")) {
    db.prepare("UPDATE opening_decision SET text = NULL, result_json = '{}', ranking_json = '[]' WHERE at <= ?").run(now - (retention.draftDays ?? 30) * DAY_MS);
  }
  // W11 gap: a pre-call cancellation may leave a W10 invitation pending.
  // Withdraw it here without modifying W10. A cancelled attempt is never
  // countable as unanswered and the invitation never becomes visible.
  if (has(db, "opening_invitation") && has(db, "opening_attempt")) {
    const cols = tableColumns(db, "opening_invitation");
    if (cols.has("ineligible_reason")) {
      deleted += countChanges(db, `UPDATE opening_invitation SET response_state = 'withdrawn',
        ineligible_reason = 'withdrawn', ineligible_at = COALESCE(ineligible_at, ?), updated_at = ?
        WHERE response_state = 'pending' AND attempt_id IN (SELECT attempt_id FROM opening_attempt WHERE state = 'cancelled_before_call')`,
      [now, now]);
    } else {
      deleted += countChanges(db, `UPDATE opening_invitation SET response_state = 'withdrawn', updated_at = ?
        WHERE response_state = 'pending' AND attempt_id IN (SELECT attempt_id FROM opening_attempt WHERE state = 'cancelled_before_call')`, [now]);
    }
  }
  return deleted;
}

function w11Cleanup(tx: LayerTx, now: number): number {
  const db = tx.db;
  if (!has(db, "publication_reference")) return 0;
  return countChanges(db, "DELETE FROM publication_reference WHERE expires_at <= ? OR revoked_at IS NOT NULL", [now]);
}

/** First 2.1 cleanup phase: block invalid/forgotten content from all reads.
 * Revoked evidence/derived rows that arrived late (backup replay or a racing
 * writer) are invalidated again, and cancelled invitations are withdrawn.
 * Nothing here is allowed to be revived by a later W09 recompute. */
function blockInvalidTx(tx: LayerTx, now: number): number {
  const db = tx.db;
  let changed = 0;
  const roots = has(db, "replay_mark")
    ? (db.prepare("SELECT key FROM replay_mark WHERE key LIKE 'evidence_root:%'").all() as Row[])
      .map((row) => String(row.key).slice("evidence_root:".length))
    : [];
  const pending: { kind: "evidence" | "derived"; id: string; revision: number }[] = [];
  for (const root of roots) {
    if (has(db, "evidence_use")) {
      changed += Number(db.prepare(`UPDATE evidence_use SET state = 'invalid', invalidated_at = COALESCE(invalidated_at, ?)
        WHERE root_id = ? AND state = 'current'`).run(now, root).changes);
      for (const row of db.prepare("SELECT id, revision FROM evidence_use WHERE root_id = ?").all(root) as Row[]) {
        pending.push({ kind: "evidence", id: String(row.id), revision: Number(row.revision) });
      }
    }
    if (has(db, "derived_object")) {
      changed += Number(db.prepare(`UPDATE derived_object SET state = 'invalid', invalidated_at = COALESCE(invalidated_at, ?)
        WHERE state = 'current' AND (payload LIKE ? OR id = ?)`).run(now, `%${root}%`, root).changes);
      for (const row of db.prepare("SELECT id, revision FROM derived_object WHERE payload LIKE ? OR id = ?").all(`%${root}%`, root) as Row[]) {
        pending.push({ kind: "derived", id: String(row.id), revision: Number(row.revision) });
      }
    }
  }
  // Target-scoped forget can revoke a single evidence row inside a shared
  // root. A restored backup or late writer brings that row back as current;
  // the evidence:<id> replay mark blocks it (and its W06 rows) before any
  // read or W09 rebuild can use it.
  const evidenceMarkers = has(db, "replay_mark")
    ? (db.prepare("SELECT key FROM replay_mark WHERE key LIKE 'evidence:%'").all() as Row[])
      .map((row) => String(row.key).slice("evidence:".length))
    : [];
  for (const id of evidenceMarkers) {
    if (has(db, "evidence_use")) {
      changed += Number(db.prepare(`UPDATE evidence_use SET state = 'invalid', invalidated_at = COALESCE(invalidated_at, ?)
        WHERE id = ? AND state = 'current'`).run(now, id).changes);
      const row = db.prepare("SELECT id, revision FROM evidence_use WHERE id = ?").get(id) as Row | undefined;
      if (row) pending.push({ kind: "evidence", id: String(row.id), revision: Number(row.revision) });
    }
    if (has(db, "interest_feedback")) {
      db.prepare("UPDATE interest_feedback SET state = 'invalid', updated_at = ? WHERE evidence_id = ? AND state = 'current'").run(now, id);
    }
    if (has(db, "interest_contribution")) {
      db.prepare("UPDATE interest_contribution SET state = 'invalid', updated_at = ? WHERE evidence_id = ? AND state = 'current'").run(now, id);
    }
  }
  // Target-level W06 forget marks also block an old restored root from
  // remaining readable after a restore even before W06 physical cleanup.
  const targetMarks = has(db, "replay_mark")
    ? (db.prepare("SELECT key, first_at FROM replay_mark WHERE key LIKE 'forget:feedback:%' OR key LIKE 'forget:interest:%'").all() as Row[])
    : [];
  for (const mark of targetMarks) {
    const key = String(mark.key);
    const feedbackPrefix = "forget:feedback:";
    const interestPrefix = "forget:interest:";
    const isFeedback = key.startsWith(feedbackPrefix);
    const isInterest = key.startsWith(interestPrefix);
    // Target labels are opaque ids and may contain colons. Strip the known
    // marker prefix instead of splitting on the last delimiter, or forgetting
    // "T:followup" would replay a mark against the independent target
    // "followup".
    const target = isFeedback ? key.slice(feedbackPrefix.length)
      : isInterest ? key.slice(interestPrefix.length) : "";
    if (!target) continue;
    const firstAt = Number(mark.first_at);
    if (isFeedback && has(db, "interest_feedback")) {
      db.prepare("UPDATE interest_feedback SET state = 'invalid', updated_at = ? WHERE target_id = ? AND state = 'current' AND occurred_at <= ?")
        .run(now, target, firstAt);
    }
    if (isInterest && has(db, "interest_contribution")) {
      db.prepare("UPDATE interest_contribution SET state = 'invalid', updated_at = ? WHERE topic_id = ? AND state = 'current' AND occurred_at <= ?")
        .run(now, target, firstAt);
    }
    if (isInterest && has(db, "interest_topic")) {
      const topic = db.prepare("SELECT created_at FROM interest_topic WHERE topic_id = ?").get(target) as Row | undefined;
      if (topic && Number(topic.created_at) <= firstAt) {
        db.prepare("DELETE FROM interest_state WHERE topic_id = ?").run(target);
        db.prepare("DELETE FROM interest_topic WHERE topic_id = ?").run(target);
        if (has(db, "interest_relation")) db.prepare("DELETE FROM interest_relation WHERE from_topic = ? OR to_topic = ?").run(target, target);
        if (has(db, "lulu_idea")) db.prepare("DELETE FROM lulu_idea WHERE topic_id = ? AND created_at <= ?").run(target, firstAt);
      }
    }
  }
  // A late/restored dependent may name only the evidence id in its payload
  // while the replay mark is keyed by root. Follow the recorded support graph
  // so an invalid basis cannot leave a current dependent readable before W09
  // reconciles it (and before W12 physically cleans anything).
  if (pending.length > 0 && has(db, "derived_object") && has(db, "support_member") && has(db, "support_group")) {
    const seen = new Set<string>();
    while (pending.length > 0) {
      const item = pending.shift()!;
      const marker = `${item.kind}:${item.id}@${item.revision}`;
      if (seen.has(marker)) continue;
      seen.add(marker);
      const dependents = db.prepare(`SELECT DISTINCT g.owner_type AS type, g.owner_id AS id, g.owner_revision AS revision
        FROM support_member m
        JOIN support_group g ON g.id = m.group_id
        JOIN derived_object d ON d.type = g.owner_type AND d.id = g.owner_id AND d.revision = g.owner_revision
        WHERE m.member_type = ? AND m.member_id = ? AND m.member_revision = ? AND d.state = 'current'`)
        .all(item.kind, item.id, item.revision) as Row[];
      for (const dependent of dependents) {
        const revision = Number(dependent.revision);
        const updated = db.prepare(`UPDATE derived_object SET state = 'invalid', invalidated_at = COALESCE(invalidated_at, ?)
          WHERE type = ? AND id = ? AND revision = ? AND state = 'current'`)
          .run(now, String(dependent.type), String(dependent.id), revision);
        const count = Number(updated.changes);
        if (count > 0) {
          changed += count;
          pending.push({ kind: "derived", id: String(dependent.id), revision });
        }
      }
    }
  }
  if (has(db, "opening_invitation") && has(db, "opening_attempt")) {
    const cancelled = (db.prepare("SELECT attempt_id FROM opening_attempt WHERE state = 'cancelled_before_call'").all() as Row[])
      .map((row) => String(row.attempt_id));
    changed += withdrawInvitationsForAttempts(db, cancelled, now);
  }
  return changed;
}

function w09Reconcile(store: LayerStore, now: number): { readonly tasks: number; readonly rebuilt: number; readonly suspended: number; readonly retired: number } {
  if (!has(store.db, "reflection_experience")) {
    return { tasks: 0, rebuilt: 0, suspended: 0, retired: 0 };
  }
  const book = new ReflectionBook(store, { now: () => now });
  let report: ReturnType<typeof runReflectionRecompute> | null = null;
  let reconciliation: ReturnType<ReflectionBook["reconcile"]> | null = null;
  try { report = runReflectionRecompute(book, {}); } catch { report = null; }
  try { reconciliation = book.reconcile(now); } catch { reconciliation = null; }
  return {
    tasks: report ? report.claimed + report.done + report.blocked : 0,
    rebuilt: reconciliation?.rebuilt ?? 0,
    suspended: reconciliation?.suspended ?? 0,
    retired: reconciliation?.retired ?? 0,
  };
}

function verifyForgetRun(tx: LayerTx, selectors: ForgetSelectors): void {
  const db = tx.db;
  const roots = selectors.evidenceRoots ?? [];
  const problems: string[] = [];
  if (roots.length > 0) {
    const ph = placeholders(roots);
    if (has(db, "evidence_use")) {
      const n = Number((db.prepare(`SELECT count(*) AS n FROM evidence_use WHERE root_id IN (${ph})`).get(...roots) as Row).n);
      if (n > 0) problems.push(`evidence:${n}`);
    }
    if (has(db, "derived_object")) {
      for (const root of roots) {
        const n = Number((db.prepare("SELECT count(*) AS n FROM derived_object WHERE payload LIKE ? OR id = ?").get(`%${root}%`, root) as Row).n);
        if (n > 0) problems.push(`derived:${root}`);
      }
    }
    if (has(db, "interest_contribution")) {
      const n = Number((db.prepare(`SELECT count(*) AS n FROM interest_contribution WHERE root_id IN (${ph})`).get(...roots) as Row).n);
      if (n > 0) problems.push(`interest:${n}`);
    }
  }
  if (selectors.targetId) {
    const purpose = selectors.purpose ?? "all";
    if (purpose === "all" || purpose === "learning") {
      if (has(db, "interest_feedback")) {
        const n = Number((db.prepare("SELECT count(*) AS n FROM interest_feedback WHERE target_id = ?").get(selectors.targetId) as Row).n);
        if (n > 0) problems.push(`interest_feedback:${n}`);
      }
      if (has(db, "interest_contribution")) {
        const n = Number((db.prepare("SELECT count(*) AS n FROM interest_contribution WHERE topic_id = ?").get(selectors.targetId) as Row).n);
        if (n > 0) problems.push(`interest_contribution:${n}`);
      }
    }
    if (purpose === "all" || purpose === "opening") {
      if (has(db, "opening_candidate")) {
        const n = Number((db.prepare("SELECT count(*) AS n FROM opening_candidate WHERE target = ? AND (title IS NOT NULL OR body IS NOT NULL)").get(selectors.targetId) as Row).n);
        if (n > 0) problems.push(`opening_candidate:${n}`);
      }
    }
    if (purpose === "all" || purpose === "research") {
      if (has(db, "research_question")) {
        const n = Number((db.prepare(`SELECT count(*) AS n FROM research_question q WHERE (q.grant_target = ? OR q.subject_id IN
          (SELECT subject_id FROM research_subject WHERE ref = ?)) AND (q.status != 'closed' OR q.hypothesis != '')`)
          .get(selectors.targetId, selectors.targetId) as Row).n);
        if (n > 0) problems.push(`research_question:${n}`);
      }
    }
  }
  const controlPurpose = selectors.purpose ?? "all";
  const targetId = selectors.targetId;
  const purposeScopedCount = (table: string): number => {
    if (!targetId) return 0;
    if (controlPurpose === "all") {
      return Number((db.prepare(`SELECT count(*) AS n FROM ${table} WHERE target_id = ?`)
        .get(targetId) as Row).n);
    }
    return Number((db.prepare(`SELECT count(*) AS n FROM ${table} WHERE target_id = ? AND (purpose = ? OR purpose = 'all')`)
      .get(targetId, controlPurpose) as Row).n);
  };
  if (selectors.targetId && has(db, "control_grant")) {
    const n = purposeScopedCount("control_grant");
    if (n > 0) problems.push(`grant:${n}`);
  }
  if (has(db, "grant_term_v2") && has(db, "control_grant")) {
    const n = Number((db.prepare(`SELECT count(*) AS n FROM grant_term_v2 WHERE grant_id NOT IN
      (SELECT id FROM control_grant)`).get() as Row).n);
    if (n > 0) problems.push(`grant_term:${n}`);
  }
  if (has(db, "control_grant_term") && has(db, "control_grant")) {
    const n = Number((db.prepare(`SELECT count(*) AS n FROM control_grant_term WHERE grant_id NOT IN
      (SELECT id FROM control_grant)`).get() as Row).n);
    if (n > 0) problems.push(`control_grant_term:${n}`);
  }
  if (selectors.attemptIds && selectors.attemptIds.length > 0) {
    const ph = placeholders(selectors.attemptIds);
    for (const table of [
      "publication_provenance", "publication_provenance_quarantine", "publication_segment",
      "opening_invitation_evidence",
    ]) {
      if (!has(db, table)) continue;
      const n = Number((db.prepare(`SELECT count(*) AS n FROM ${table} WHERE attempt_id IN (${ph})`)
        .get(...selectors.attemptIds) as Row).n);
      if (n > 0) problems.push(`${table}:${n}`);
    }
  }
  if (selectors.targetId) {
    if (has(db, "control_decision")) {
      const n = purposeScopedCount("control_decision");
      if (n > 0) problems.push(`control_decision:${n}`);
    }
    if (has(db, "control_registration")) {
      const n = purposeScopedCount("control_registration");
      if (n > 0) problems.push(`control_registration:${n}`);
    }
    // Event slots and the optional legacy target tables are removed only for
    // a whole-target (all-purpose) forget. A purpose-scoped request retains
    // them, so verification must not demand their absence.
    if (controlPurpose === "all") {
      if (has(db, "control_event_slot")) {
        const n = Number((db.prepare("SELECT count(*) AS n FROM control_event_slot WHERE target_id = ?")
          .get(selectors.targetId) as Row).n);
        if (n > 0) problems.push(`control_event_slot:${n}`);
      }
      for (const table of OPTIONAL_TARGET_TABLES) {
        if (!has(db, table)) continue;
        const cols = tableColumns(db, table);
        if (!cols.has("target_id")) continue;
        const n = Number((db.prepare(`SELECT count(*) AS n FROM ${table} WHERE target_id = ?`).get(selectors.targetId) as Row).n);
        if (n > 0) problems.push(`${table}:${n}`);
      }
    }
  }
  if (problems.length > 0) throw new StorageError("unavailable", "cleanup_incomplete:" + problems.join(","));
}

function runStep(store: LayerStore, tx: LayerTx, step: string, now: number, retention: CleanupRetention, run: Row): void {
  const db = tx.db;
  const selectors = run.selectors_json ? JSON.parse(String(run.selectors_json)).selectors as ForgetSelectors : {};
  const deletedJson = run.deleted_json ? JSON.parse(String(run.deleted_json)) as Record<string, number> : {};
  let deleted = 0;
  if (step === "block_invalid") {
    const blocked = blockInvalidTx(tx, now);
    // W09 reconcile/recompute happens AFTER invalid content is blocked and
    // BEFORE W12 physical cleanup; it only uses remaining independent support.
    const reconciled = w09Reconcile(store, now);
    deleted = blocked + w01Invalidated(tx, now);
    db.prepare("UPDATE w12_cleanup_step SET detail = ?, updated_at = ? WHERE run_id = ? AND step = ?")
      .run(`blocked=${blocked};w09_reconcile=${reconciled.tasks}/${reconciled.rebuilt}/${reconciled.suspended}/${reconciled.retired}`,
        now, String(run.run_id), step);
  } else if (step === "w01_invalidated") deleted = w01Invalidated(tx, now);
  else if (step === "w01_tasks") deleted = w01Tasks(tx, now);
  else if (step === "w06_cleanup") deleted = w06Cleanup(tx, now, retention);
  else if (step === "w08_cleanup") deleted = w08Cleanup(tx, now, retention);
  else if (step === "w09_cleanup") deleted = w09Cleanup(tx, now, retention);
  else if (step === "w10_cleanup") deleted = w10Cleanup(tx, now, retention);
  else if (step === "w11_cleanup") deleted = w11Cleanup(tx, now);
  else if (step === "verify") verifyForgetRun(tx, selectors);
  else if (step === "expiry") {
    const blocked = blockInvalidTx(tx, now);
    w09Reconcile(store, now);
    deleted += blocked;
    deleted += w01Invalidated(tx, now);
    deleted += w01Tasks(tx, now);
    deleted += w06Cleanup(tx, now, retention);
    deleted += w08Cleanup(tx, now, retention);
    deleted += w09Cleanup(tx, now, retention);
    deleted += w10Cleanup(tx, now, retention);
    deleted += w11Cleanup(tx, now);
  } else {
    throw new StorageError("invalid", "Unknown cleanup step");
  }
  deletedJson[step] = (deletedJson[step] ?? 0) + deleted;
  const detail = step === "block_invalid"
    ? `deleted=${deleted};phase_order=block_invalid>w09_reconcile>w12_cleanup`
    : `deleted=${deleted}`;
  db.prepare("UPDATE w12_cleanup_step SET state = 'done', detail = ?, updated_at = ? WHERE run_id = ? AND step = ?")
    .run(detail, now, String(run.run_id), step);
  void selectors;
  syncRunDeleted(tx, String(run.run_id), deletedJson, now);
}

function syncRunDeleted(tx: LayerTx, runId: string, deleted: Record<string, number>, now: number): void {
  const db = tx.db;
  const row = db.prepare("SELECT deleted_json FROM w12_cleanup_run WHERE run_id = ?").get(runId) as Row | undefined;
  const merged = { ...(row?.deleted_json ? JSON.parse(String(row.deleted_json)) as Record<string, number> : {}), ...deleted };
  db.prepare("UPDATE w12_cleanup_run SET deleted_json = ?, updated_at = ? WHERE run_id = ?").run(JSON.stringify(merged), now, runId);
}

function stepList(row: Row): string[] {
  try {
    return JSON.parse(String(row.steps_json)) as string[];
  } catch {
    return [];
  }
}

function stepDone(db: DatabaseSync, runId: string, step: string): boolean {
  const row = db.prepare("SELECT state FROM w12_cleanup_step WHERE run_id = ? AND step = ?").get(runId, step) as Row | undefined;
  return row?.state === "done";
}

function copiesOutstanding(db: DatabaseSync): string[] {
  if (!has(db, "w12_cleanup_copy")) return [];
  return (db.prepare("SELECT category FROM w12_cleanup_copy WHERE state = 'unverified' ORDER BY category").all() as Row[])
    .map((row) => String(row.category));
}

function finalState(db: DatabaseSync): CleanupState {
  const runs = (db.prepare("SELECT state, cursor, steps_json FROM w12_cleanup_run").all() as Row[]);
  if (has(db, "w12_cleanup_step")) {
    const blocked = Number((db.prepare("SELECT count(*) AS n FROM w12_cleanup_step WHERE state = 'blocked'").get() as Row).n);
    if (blocked > 0) return "partial";
  }
  if (runs.some((row) => Number(row.cursor) < stepList(row).length)) return "clearing";
  const copies = has(db, "w12_cleanup_copy") ? Number((db.prepare("SELECT count(*) AS n FROM w12_cleanup_copy").get() as Row).n) : 0;
  if (runs.length === 0 && copies === 0) return "disabled";
  return copiesOutstanding(db).length > 0 ? "partial" : "complete";
}

function refreshRunStates(db: DatabaseSync, now: number): void {
  const runs = db.prepare("SELECT run_id, state, cursor, steps_json FROM w12_cleanup_run").all() as Row[];
  for (const run of runs) {
    const steps = stepList(run);
    if (Number(run.cursor) >= steps.length && String(run.state) === "clearing") {
      const state = String(run.state) === "partial" ? "partial" : finalState(db);
      db.prepare("UPDATE w12_cleanup_run SET state = ?, updated_at = ? WHERE run_id = ?").run(state === "complete" ? "complete" : "partial", now, String(run.run_id));
    }
  }
}

export function runCleanup(store: LayerStore, options: CleanupRunOptions = {}): CleanupRunOutcome {
  const now = options.now ?? Date.now;
  const retention = options.retention ?? {};
  let processed = 0;
  let halted = false;
  store.transaction((tx) => { ensureW12(tx.db); });
  for (;;) {
    const run = store.db.prepare("SELECT * FROM w12_cleanup_run WHERE state = 'clearing' AND cursor >= 0 ORDER BY requested_at, run_id").get() as Row | undefined;
    if (!run) break;
    const steps = stepList(run);
    let cursor = Number(run.cursor);
    if (cursor >= steps.length) {
      store.transaction((tx) => {
        tx.db.prepare("UPDATE w12_cleanup_run SET state = 'partial', updated_at = ? WHERE run_id = ?").run(now(), String(run.run_id));
      });
      continue;
    }
    while (cursor < steps.length) {
      if (options.haltAfter !== undefined && processed >= options.haltAfter) {
        halted = true;
        store.transaction((tx) => {
          tx.db.prepare("UPDATE w12_cleanup_run SET cursor = ?, updated_at = ? WHERE run_id = ?").run(cursor, now(), String(run.run_id));
        });
        return cleanupOutcome(store, processed, halted);
      }
      const step = steps[cursor]!;
      try {
        store.transaction((tx) => {
          const fresh = tx.db.prepare("SELECT * FROM w12_cleanup_run WHERE run_id = ?").get(String(run.run_id)) as Row;
          runStep(store, tx, step, now(), retention, fresh);
          const next = cursor + 1;
          tx.db.prepare("UPDATE w12_cleanup_run SET cursor = ?, updated_at = ? WHERE run_id = ?").run(next, now(), String(run.run_id));
          if (next >= steps.length) {
            const state = finalState(tx.db);
            tx.db.prepare("UPDATE w12_cleanup_run SET state = ?, updated_at = ? WHERE run_id = ?")
              .run(state === "complete" ? "complete" : "partial", now(), String(run.run_id));
          }
        });
        processed++;
        cursor++;
      } catch (error) {
        const reason = error instanceof Error ? error.message.slice(0, 200) : "cleanup_step_failed";
        store.transaction((tx) => {
          tx.db.prepare("UPDATE w12_cleanup_step SET state = 'blocked', detail = ?, updated_at = ? WHERE run_id = ? AND step = ?")
            .run(reason, now(), String(run.run_id), step);
          tx.db.prepare("UPDATE w12_cleanup_run SET state = 'partial', cursor = ?, reason = ?, updated_at = ? WHERE run_id = ?")
            .run(cursor, reason, now(), String(run.run_id));
        });
        return cleanupOutcome(store, processed, halted);
      }
    }
    if (cursor >= steps.length) break;
  }
  return cleanupOutcome(store, processed, halted);
}

function cleanupOutcome(store: LayerStore, processed: number, halted: boolean): CleanupRunOutcome {
  const status = cleanupStatus(store);
  return { state: status.state, processed, halted, runs: status.runs };
}

/** Startup/readiness expiry cleanup. Expired evidence and every derived/
 * interest/research/reflection/draft copy are processed in one transaction
 * before a capability opens for reads. The 2.1 order is self-contained so a
 * standalone, startup, periodic or post-restore caller cannot delete an old
 * basis before invalid content is blocked and W09 has reconciled/recomputed
 * against what remains: block -> W09 reconcile -> W12 physical cleanup. */
export function runExpiryCleanup(store: LayerStore, options: CleanupRunOptions = {}): { state: CleanupState; deleted: number } {
  const now = options.now ?? Date.now;
  const retention = options.retention ?? {};
  const at = now();
  // Explicit run id: two runs at the same fixed clock tick must not select or
  // update each other through ORDER BY requested_at/run_id.
  const runId = "expiry:" + randomUUID();
  let deleted = 0;
  store.transaction((tx) => {
    ensureW12(tx.db);
    tx.db.prepare(`INSERT INTO w12_cleanup_run(run_id, kind, state, requested_at, updated_at, cursor, steps_json, selectors_json, deleted_json, notes_json)
      VALUES (?, 'expiry', 'clearing', ?, ?, 0, ?, '{}', '{}', '[]')`)
      .run(runId, at, at, JSON.stringify(CLEANUP_EXPIRY_STEPS));
    // Refuse reads of revoked/withdrawn/superseded content first, including
    // late data that arrived with a replay mark (old backup or racing writer).
    const blocked = blockInvalidTx(tx, at);
    // W09 reconciles/recomputes from remaining independent support while the
    // old (invalid) basis still exists; nothing here may revive invalid rows.
    const reconciled = w09Reconcile(store, at);
    deleted += blocked;
    deleted += w01Invalidated(tx, at);
    deleted += w01Tasks(tx, at);
    deleted += w06Cleanup(tx, at, retention);
    deleted += w08Cleanup(tx, at, retention);
    deleted += w09Cleanup(tx, at, retention);
    deleted += w10Cleanup(tx, at, retention);
    deleted += w11Cleanup(tx, at);
    tx.db.prepare("INSERT INTO w12_cleanup_step(run_id, step, state, detail, updated_at) VALUES (?, 'expiry', 'done', ?, ?)")
      .run(runId, `blocked=${blocked};w09_reconcile=${reconciled.tasks}/${reconciled.rebuilt}/${reconciled.suspended}/${reconciled.retired};deleted=${deleted};phase_order=block_invalid>w09_reconcile>w12_cleanup`, at);
    tx.db.prepare("UPDATE w12_cleanup_run SET cursor = 1, deleted_json = ?, updated_at = ? WHERE run_id = ?")
      .run(JSON.stringify({ expiry: deleted }), at, runId);
    const copiesDone = tx.db.prepare("SELECT count(*) AS n FROM w12_cleanup_copy WHERE state = 'unverified'").get() as Row;
    const state = Number(copiesDone.n) > 0 ? "partial" : "complete";
    tx.db.prepare("UPDATE w12_cleanup_run SET state = ? WHERE run_id = ?").run(state, runId);
  });
  return { state: cleanupStatus(store).state, deleted };
}

export function cleanupStatus(store: LayerStore): CleanupStatus {
  const db = store.db;
  if (!has(db, "w12_cleanup_run")) {
    return { state: "disabled", runs: [], copies: [], unverifiedCopies: [], notes: [] };
  }
  const runs = (db.prepare("SELECT * FROM w12_cleanup_run ORDER BY requested_at, run_id").all() as Row[]).map((row) => {
    const steps = stepList(row);
    return {
      runId: String(row.run_id), kind: String(row.kind), state: String(row.state) as CleanupState,
      stepsDone: steps.filter((step) => stepDone(db, String(row.run_id), step)).length,
      stepsTotal: steps.length, cursor: Number(row.cursor), reason: row.reason === null || row.reason === undefined ? null : String(row.reason),
    };
  });
  const copies = has(db, "w12_cleanup_copy")
    ? (db.prepare("SELECT category, state, note FROM w12_cleanup_copy ORDER BY category").all() as Row[]).map((row) => ({
      category: String(row.category), state: String(row.state) as CleanupCopyState,
      note: row.note === null || row.note === undefined ? null : String(row.note),
    })) : [];
  const unverifiedCopies = copies.filter((copy) => copy.state === "unverified").map((copy) => copy.category);
  const state: CleanupState = finalState(db);
  const notes: string[] = [];
  if (unverifiedCopies.length > 0) notes.push("unverified_copies:" + unverifiedCopies.join(","));
  for (const run of runs) if (run.reason) notes.push(`${run.runId}:${run.reason}`);
  return { state, runs, copies, unverifiedCopies, notes };
}

/** Host/operator evidence that a copy was cleared or purged. Never inferred
 * from database success alone. */
export function markCleanupCopy(
  store: LayerStore, category: CleanupCopyCategory, state: CleanupCopyState, note?: string, now = Date.now(),
): CleanupStatus {
  if (!CLEANUP_COPY_CATEGORIES.includes(category)) throw new StorageError("invalid", "Unknown cleanup copy category");
  if (!["unverified", "cleared", "purged", "not_managed"].includes(state)) throw new StorageError("invalid", "Unknown cleanup copy state");
  store.transaction((tx) => {
    ensureW12(tx.db);
    tx.db.prepare(`INSERT INTO w12_cleanup_copy(category, state, note, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(category) DO UPDATE SET state = excluded.state, note = excluded.note, updated_at = excluded.updated_at`)
      .run(category, state, note ?? null, now);
    refreshRunStates(tx.db, now);
  });
  return cleanupStatus(store);
}
