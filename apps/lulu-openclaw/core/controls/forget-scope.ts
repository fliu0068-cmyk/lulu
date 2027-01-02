// Target/purpose-scoped whole-item forget shared by W03 (control acceptance)
// and W12 (cleanup/restore). The resolver only invalidates data attributable
// to the remembered target and purpose. A shared inbound root is never
// revoked wholesale: only the target's own evidence rows are revoked, so the
// remaining target's body and feedback stay usable.
import type { LayerTx } from "../store/index.ts";
import { reputationScore } from "../research/support.ts";

type Row = Record<string, unknown>;

export type ForgetPurposeScope = "opening" | "research" | "learning" | "reflection" | "all";

export interface TargetForgetInput {
  readonly targets: readonly string[];
  readonly purpose?: string;
  readonly now: number;
  /** Explicit roots supplied by a caller. With a target present they are
   *  classified like every other root; without a target W12 handles them as
   *  the historical whole-root selectors. */
  readonly extraRoots?: readonly string[];
  /** The control currently being applied, available while its log row has not
   *  yet been inserted (the W03 forget resolver runs before the log write). */
  readonly currentControl?: { readonly eventId: string; readonly action: string; readonly target: string; readonly purpose: string };
}

export interface TargetForgetResult {
  readonly revokedRoots: number;
  readonly revokedRootIds: readonly string[];
  readonly invalidatedEvidence: number;
  readonly invalidatedDerived: number;
  readonly feedbackInvalidated: number;
  readonly contributionsInvalidated: number;
  readonly openingsWithdrawn: number;
  readonly researchCleared: number;
  readonly experiencesRetired: number;
}

function has(db: LayerTx["db"], table: string): boolean {
  return !!db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
}

function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(",");
}

function tableColumns(db: LayerTx["db"], table: string): Set<string> {
  if (!has(db, table)) return new Set();
  return new Set((db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Row[])
    .map((row) => String(row.name)));
}

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function wants(purpose: string, domain: string): boolean {
  return purpose === "all" || purpose === domain;
}

/** Domains a stored purpose belongs to. Unknown/control rows are only
 *  attributable when the forget itself is global. */
function domainsOf(purpose: string | null): readonly string[] {
  if (!purpose) return ["control"];
  if (purpose === "all") return ["opening", "research", "learning", "reflection"];
  if (purpose === "opening" || purpose.startsWith("opening.")) return ["opening"];
  if (purpose === "research" || purpose.startsWith("research.")) return ["research"];
  if (purpose === "reflection" || purpose.startsWith("reflection.")) return ["reflection"];
  if (purpose === "learning" || purpose.startsWith("learning.") || purpose.startsWith("feedback.")
    || purpose.startsWith("interest.") || purpose === "observation.interest" || purpose === "observation.feedback") {
    return ["learning"];
  }
  if (purpose === "control" || purpose.startsWith("observation.control")) return ["control"];
  return [];
}

function inScope(storedPurpose: string | null, forgetPurpose: string): boolean {
  if (forgetPurpose === "all") return true;
  const domains = domainsOf(storedPurpose);
  if (domains.includes(forgetPurpose)) return true;
  // Control evidence is attributable through its control_log row. The caller
  // substitutes the control's purpose as storedPurpose when known.
  return domains.includes("control") && storedPurpose !== "control" && storedPurpose !== null;
}

function clearResearchQuestion(db: LayerTx["db"], questionId: string, now: number): void {
  if (has(db, "research_question")) {
    // Keep only claim references (needed by public read APIs to report the
    // closed question as unknown/empty); redact all claim text.
    const prior = db.prepare("SELECT claims_json FROM research_question WHERE question_id = ?").get(questionId) as Row | undefined;
    let redactedClaims: string = "[]";
    try {
      const parsed = JSON.parse(String(prior?.claims_json ?? "[]")) as unknown;
      if (Array.isArray(parsed)) {
        redactedClaims = JSON.stringify(parsed
          .filter((claim): claim is Row => !!claim && typeof claim === "object" && !Array.isArray(claim))
          .map((claim) => ({ claimRef: String(claim.claimRef ?? ""), text: "" }))
          .filter((claim) => claim.claimRef.length > 0));
      }
    } catch { /* malformed legacy claims stay empty */ }
    // Scrub every owner-derived text field, not only the hypothesis/claim
    // table. Public read APIs join this row with the subject and return
    // claims/excluded hypotheses/gap and priority reasons from these columns.
    db.prepare(`UPDATE research_question SET status = 'closed', hypothesis = '', claims_json = ?,
      excluded_json = '[]', gap_count = 0, gap_summary = '', last_reason = NULL, next_reason = NULL,
      next_trigger = NULL, priority_reason = NULL, saved_reason = NULL, reopen_reason = NULL,
      change_reason = NULL, cursor = NULL, cursor_round_id = NULL, open_round_id = NULL,
      domain = NULL, gap_ref = NULL, plan_digest = NULL, grant_state = 'revoked',
      closed_at = COALESCE(closed_at, ?), grant_revision = 'revoked', updated_at = ?, version = version + 1
      WHERE question_id = ?`).run(redactedClaims, now, now, questionId);
  }
  if (has(db, "research_document")) {
    db.prepare("UPDATE research_document SET record_json = '{}', state = 'invalid', updated_at = ?, row_version = row_version + 1 WHERE question_id = ?")
      .run(now, questionId);
  }
  if (has(db, "research_finding")) {
    db.prepare("UPDATE research_finding SET summary = '', claim_statuses_json = '[]', state = 'invalid', updated_at = ?, version = version + 1 WHERE question_id = ?")
      .run(now, questionId);
  }
  if (has(db, "research_round")) {
    db.prepare(`UPDATE research_round SET subject = '', claim_ids_json = '[]', source_plan_json = '[]',
      plan_json = NULL, cursor_before = NULL, cursor_after = NULL, excluded_json = '[]', gap_json = '[]',
      next_reason = NULL, budget_refs_json = '[]', items_json = '[]', candidates_json = '[]',
      version = version + 1 WHERE question_id = ?`).run(questionId);
  }
  if (has(db, "research_claim")) db.prepare("UPDATE research_claim SET text = '', updated_at = ? WHERE question_id = ?").run(now, questionId);
  if (has(db, "research_gap")) db.prepare("UPDATE research_gap SET reason = NULL, target = NULL, updated_at = ? WHERE question_id = ?").run(now, questionId);
  if (has(db, "research_evidence_link")) db.prepare("UPDATE research_evidence_link SET quote = NULL, updated_at = ? WHERE question_id = ?").run(now, questionId);
  if (has(db, "research_source_plan")) {
    db.prepare(`UPDATE research_source_plan SET terms_json = '[]', source_types_json = '[]', origins_json = '[]',
      source_ids_json = '[]', targets_json = '[]', read_window_json = NULL, applicable_window_json = NULL,
      domain = NULL, updated_at = ? WHERE question_id = ?`).run(now, questionId);
  }
  if (has(db, "research_strategy_review")) {
    db.prepare(`UPDATE research_strategy_review SET reason = 'owner_forget', finding = NULL,
      remaining_gap = NULL, next_reason = NULL WHERE question_id = ?`).run(questionId);
  }
  if (has(db, "research_cursor")) db.prepare("DELETE FROM research_cursor WHERE question_id = ?").run(questionId);
  if (has(db, "research_evolution")) {
    db.prepare("UPDATE research_evolution SET change_reason = NULL WHERE question_id = ? OR root_question_id = ?")
      .run(questionId, questionId);
  }
  if (has(db, "research_grant")) db.prepare("UPDATE research_grant SET state = 'revoked', reason = 'owner_forget', version = version + 1 WHERE question_id = ?").run(questionId);
  if (has(db, "research_reputation_event") && has(db, "research_source_reputation")) {
    const events = db.prepare("SELECT event_id, source_id FROM research_reputation_event WHERE question_id = ? AND state = 'current'")
      .all(questionId) as Row[];
    const affected = new Set<string>();
    for (const event of events) {
      affected.add(String(event.source_id));
      db.prepare("UPDATE research_reputation_event SET state = 'invalid', updated_at = ?, version = version + 1 WHERE event_id = ?")
        .run(now, String(event.event_id));
    }
    for (const sourceId of affected) {
      const rows = db.prepare("SELECT weight, origin_family FROM research_reputation_event WHERE source_id = ? AND state = 'current'")
        .all(sourceId) as Row[];
      const weights = rows.map((row) => Number(row.weight));
      const score = reputationScore(weights);
      const positive = weights.filter((weight) => weight > 0).length;
      const negative = weights.filter((weight) => weight < 0).length;
      const originFamily = rows.length > 0 && rows[0]!.origin_family !== null && rows[0]!.origin_family !== undefined
        ? String(rows[0]!.origin_family) : null;
      const milli = score === null ? null : Math.round(score * 1000);
      const existing = db.prepare("SELECT 1 AS ok FROM research_source_reputation WHERE source_id = ?").get(sourceId);
      if (existing) {
        db.prepare(`UPDATE research_source_reputation SET origin_family = ?, score_milli = ?, events = ?,
          positive = ?, negative = ?, updated_at = ?, version = version + 1 WHERE source_id = ?`)
          .run(originFamily, milli, weights.length, positive, negative, now, sourceId);
      } else {
        db.prepare(`INSERT INTO research_source_reputation(source_id, origin_family, score_milli, events, positive,
          negative, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`).run(
          sourceId, originFamily, milli, weights.length, positive, negative, now,
        );
      }
    }
  }
}

function withdrawInvitationsForAttempts(db: LayerTx["db"], attemptIds: readonly string[], now: number): number {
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
      WHERE attempt_id IN (${ph}) AND response_state NOT IN ('replied','refused')`).run(now, ...attemptIds).changes);
  }
  if (has(db, "opening_invitation_evidence")) {
    db.prepare(`DELETE FROM opening_invitation_evidence WHERE attempt_id IN (${ph})`).run(...attemptIds);
  }
  return changed;
}

function withdrawInvitationsForProposals(
  db: LayerTx["db"], proposalIds: readonly string[], contentKeys: readonly string[], now: number,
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

function openingScope(db: LayerTx["db"], targetSet: ReadonlySet<string>, purpose: string, now: number): number {
  if (purpose !== "all" && purpose !== "opening") return 0;
  if (!has(db, "opening_candidate")) return 0;
  const targets = [...targetSet];
  if (targets.length === 0) return 0;
  const ph = placeholders(targets);
  const columns = tableColumns(db, "opening_candidate");
  const purposeFilter = purpose === "all" ? "" : " AND (purpose = ? OR purpose = 'all')";
  const args = purpose === "all" ? [...targets] : [...targets, purpose];
  const rows = db.prepare(`SELECT candidate_id, content_key, target, purpose, binding_epoch, session_epoch
    FROM opening_candidate WHERE target IN (${ph})${purposeFilter}`).all(...args) as Row[];
  if (rows.length === 0) return 0;
  const candidateIds = unique(rows.map((row) => String(row.candidate_id)));
  const keys = unique(rows.map((row) => String(row.content_key)));
  const proposalIds = has(db, "opening_proposal") && candidateIds.length > 0
    ? (db.prepare(`SELECT proposal_id FROM opening_proposal WHERE candidate_id IN (${placeholders(candidateIds)})`).all(...candidateIds) as Row[])
      .map((row) => String(row.proposal_id))
    : [];
  withdrawInvitationsForProposals(db, proposalIds, keys, now);
  let changed = 0;
  changed += Number(db.prepare(`UPDATE opening_candidate SET state = 'withdrawn', title = NULL, body = NULL, support_groups = '[]', updated_at = ?
    WHERE candidate_id IN (${placeholders(candidateIds)})${columns.has("state") ? "" : ""}`).run(now, ...candidateIds).changes);
  if (has(db, "opening_proposal")) {
    for (const row of rows) {
      // Keep only non-owner routing metadata (ids/target/purpose/epochs) so
      // W11 can still map a surviving attempt to its target/purpose while the
      // already-withdrawn proposal awaits physical cleanup. No candidate body,
      // title, support groups or owner snapshot content is retained.
      const safeSnapshot = JSON.stringify({
        candidate: {
          candidateId: String(row.candidate_id), purpose: String(row.purpose),
          target: String(row.target), bindingEpoch: String(row.binding_epoch),
          sessionEpoch: String(row.session_epoch),
        },
      });
      changed += Number(db.prepare(`UPDATE opening_proposal SET state = 'withdrawn', text = '', snapshot_json = ?, updated_at = ?
        WHERE candidate_id = ?`).run(safeSnapshot, now, String(row.candidate_id)).changes);
    }
  }
  if (has(db, "opening_decision") && keys.length > 0) {
    db.prepare(`UPDATE opening_decision SET text = NULL, result_json = '{}', ranking_json = '[]' WHERE content_key IN (${placeholders(keys)})`).run(...keys);
  }
  return changed;
}

function researchScope(tx: LayerTx, targetSet: ReadonlySet<string>, purpose: string, now: number): number {
  if (purpose !== "all" && purpose !== "research") return 0;
  const db = tx.db;
  if (!has(db, "research_question")) return 0;
  const targets = [...targetSet];
  if (targets.length === 0) return 0;
  const ph = placeholders(targets);
  const subjectIds = has(db, "research_subject")
    ? (db.prepare(`SELECT subject_id FROM research_subject WHERE ref IN (${ph}) OR subject_id IN (${ph})`).all(...targets, ...targets) as Row[])
      .map((row) => String(row.subject_id))
    : [];
  const questionIds = new Set<string>();
  for (const row of db.prepare(`SELECT question_id FROM research_question WHERE grant_target IN (${ph})`).all(...targets) as Row[]) {
    questionIds.add(String(row.question_id));
  }
  if (subjectIds.length > 0) {
    for (const row of db.prepare(`SELECT question_id FROM research_question WHERE subject_id IN (${placeholders(subjectIds)})`).all(...subjectIds) as Row[]) {
      questionIds.add(String(row.question_id));
    }
  }
  // A forgotten question's research evidence is recorded with subjectId =
  // questionId and per-question source roots, not W06/control links. Resolve
  // those W01 evidence ids explicitly and revoke them before clearing the
  // research rows so dependent derived objects (including reflection
  // experiences) become unreadable immediately.
  if (questionIds.size > 0 && has(db, "research_evidence_link") && has(db, "evidence_use")) {
    const evidenceIds = new Set<string>();
    for (const questionId of questionIds) {
      const rows = db.prepare(`SELECT DISTINCT evidence_id FROM research_evidence_link
        WHERE question_id = ? AND evidence_id IS NOT NULL`).all(questionId) as Row[];
      for (const row of rows) evidenceIds.add(String(row.evidence_id));
    }
    for (const evidenceId of evidenceIds) {
      const row = db.prepare("SELECT state FROM evidence_use WHERE id = ?").get(evidenceId) as Row | undefined;
      if (!row || row.state !== "current") continue;
      try {
        tx.revoke({ targetType: "evidence", targetId: evidenceId, reason: "owner_forget" });
      } catch { /* already invalid or raced by another row-level invalidation */ }
    }
  }
  const forgottenQuestionIds = [...questionIds];
  for (const questionId of forgottenQuestionIds) clearResearchQuestion(db, questionId, now);
  // Subject label/ref are owner-derived. Resolve subjects from the actual
  // question set (including grant-selected questions whose subjectRef differs
  // from grantTarget), and keep unrelated questions on a shared subject intact.
  const subjectCandidates = new Set<string>(subjectIds);
  if (has(db, "research_subject") && forgottenQuestionIds.length > 0) {
    const ph = placeholders(forgottenQuestionIds);
    const rows = db.prepare(`SELECT DISTINCT subject_id FROM research_question WHERE question_id IN (${ph})`)
      .all(...forgottenQuestionIds) as Row[];
    for (const row of rows) subjectCandidates.add(String(row.subject_id));
  }
  if (has(db, "research_subject") && subjectCandidates.size > 0) {
    for (const subjectId of subjectCandidates) {
      const unrelated = forgottenQuestionIds.length > 0
        ? Number((db.prepare(`SELECT count(*) AS n FROM research_question WHERE subject_id = ?
            AND question_id NOT IN (${placeholders(forgottenQuestionIds)})`).get(subjectId, ...forgottenQuestionIds) as Row).n)
        : 0;
      const usesForgotten = forgottenQuestionIds.length > 0
        ? !!db.prepare(`SELECT 1 AS ok FROM research_question WHERE subject_id = ?
            AND question_id IN (${placeholders(forgottenQuestionIds)}) LIMIT 1`).get(subjectId, ...forgottenQuestionIds)
        : false;
      if (unrelated === 0) {
        db.prepare(`UPDATE research_subject SET label = '', ref = ?, updated_at = ?, version = version + 1
          WHERE subject_id = ?`).run("forgotten:" + subjectId, now, subjectId);
      } else if (usesForgotten) {
        // Move only forgotten questions to an opaque sanitized subject; the
        // original label/ref remains available to unrelated questions.
        const original = db.prepare("SELECT kind FROM research_subject WHERE subject_id = ?").get(subjectId) as Row | undefined;
        if (!original) continue;
        const sanitizedId = "forgotten-subject:" + subjectId;
        const sanitizedRef = "forgotten:" + subjectId;
        db.prepare(`INSERT INTO research_subject(subject_id, kind, ref, label, created_at, updated_at, version)
          VALUES (?, ?, ?, '', ?, ?, 1)
          ON CONFLICT(subject_id) DO UPDATE SET label = '', ref = excluded.ref, updated_at = excluded.updated_at`)
          .run(sanitizedId, String(original.kind), sanitizedRef, now, now);
        db.prepare(`UPDATE research_question SET subject_id = ? WHERE subject_id = ?
          AND question_id IN (${placeholders(forgottenQuestionIds)})`).run(sanitizedId, subjectId, ...forgottenQuestionIds);
      }
    }
  }
  return questionIds.size;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

/** Resolve and invalidate the target/purpose-scoped part of a forget. All
 * writes are inside the caller's W01 transaction. Shared roots keep the other
 * target's evidence current. */
export function applyTargetForgetTx(tx: LayerTx, input: TargetForgetInput): TargetForgetResult {
  const db = tx.db;
  const targets = unique(input.targets.map(String));
  const targetSet = new Set(targets);
  const purpose = input.purpose ?? "all";
  const now = input.now;
  const learning = wants(purpose, "learning");
  let revokedRoots = 0;
  let invalidatedEvidence = 0;
  let invalidatedDerived = 0;
  const revokedRootIds: string[] = [];
  let feedbackInvalidated = 0;
  let contributionsInvalidated = 0;
  if (targets.length === 0) {
    return { revokedRoots: 0, revokedRootIds: [], invalidatedEvidence: 0, invalidatedDerived: 0,
      feedbackInvalidated: 0, contributionsInvalidated: 0, openingsWithdrawn: 0, researchCleared: 0, experiencesRetired: 0 };
  }

  // Load W06 associations for every purpose: reflection-only forget still
  // needs the target's evidence ids to retire experiences that depend on them.
  // Whether learning rows themselves are invalidated remains purpose-scoped.
  const feedbackAll = has(db, "interest_feedback")
    ? db.prepare("SELECT * FROM interest_feedback WHERE state = 'current'").all() as Row[] : [];
  const contribAll = has(db, "interest_contribution")
    ? db.prepare("SELECT * FROM interest_contribution WHERE state = 'current'").all() as Row[] : [];
  const forgottenFeedback = learning ? feedbackAll.filter((row) => targetSet.has(String(row.target_id))) : [];
  const forgottenContrib = learning ? contribAll.filter((row) => targetSet.has(String(row.topic_id))) : [];
  const forgottenFeedbackIds = new Set(forgottenFeedback.map((row) => String(row.id)));
  const forgottenContribIds = new Set(forgottenContrib.map((row) => String(row.id)));
  const remainingFeedback = feedbackAll.filter((row) => !forgottenFeedbackIds.has(String(row.id)));
  const remainingContrib = contribAll.filter((row) => !forgottenContribIds.has(String(row.id)));
  // Target evidence that may carry reflection dependents, independent of the
  // requested purpose (a reflection-only forget still needs the dependency).
  const targetEvidence = new Set<string>();
  for (const row of feedbackAll) if (targetSet.has(String(row.target_id)) && row.evidence_id) targetEvidence.add(String(row.evidence_id));
  for (const row of contribAll) if (targetSet.has(String(row.topic_id)) && row.evidence_id) targetEvidence.add(String(row.evidence_id));
  // W08 research evidence subjectIds are question ids, not W06/control links.
  // Resolve the target's questions so a reflection-only forget also retires
  // experiences backed solely by that research evidence (the evidence itself
  // stays current for this data purpose).
  if (has(db, "research_question") && has(db, "research_evidence_link")) {
    const ph = placeholders(targets);
    const questionIds = new Set<string>();
    for (const row of db.prepare(`SELECT question_id FROM research_question WHERE grant_target IN (${ph})`)
      .all(...targets) as Row[]) questionIds.add(String(row.question_id));
    const subjectIds: string[] = [];
    if (has(db, "research_subject")) {
      for (const row of db.prepare(`SELECT subject_id FROM research_subject WHERE ref IN (${ph}) OR subject_id IN (${ph})`)
        .all(...targets, ...targets) as Row[]) subjectIds.push(String(row.subject_id));
    }
    for (const subjectId of subjectIds) {
      for (const row of db.prepare("SELECT question_id FROM research_question WHERE subject_id = ?").all(subjectId) as Row[]) {
        questionIds.add(String(row.question_id));
      }
    }
    for (const questionId of questionIds) {
      for (const row of db.prepare("SELECT evidence_id FROM research_evidence_link WHERE question_id = ? AND evidence_id IS NOT NULL")
        .all(questionId) as Row[]) targetEvidence.add(String(row.evidence_id));
    }
  }

  // Candidate roots: W06 rows for the target, control links for the target,
  // and explicit caller roots. Whole-root revocation is only ever considered
  // for a root that contains nothing outside this target puropse.
  const candidateRoots = new Set<string>();
  for (const row of [...forgottenFeedback, ...forgottenContrib]) {
    if (row.root_id) candidateRoots.add(String(row.root_id));
  }
  for (const row of [...feedbackAll, ...contribAll]) {
    if ((targetSet.has(String(row.target_id)) || targetSet.has(String(row.topic_id))) && row.root_id) {
      candidateRoots.add(String(row.root_id));
    }
  }
  const explicitRoots = new Set<string>((input.extraRoots ?? []).map(String).filter((root) => root.length > 0));
  const targetLinkedRoots = new Set<string>();
  if (has(db, "control_evidence_link")) {
    const ph = placeholders(targets);
    const links = db.prepare(`SELECT root_id, purpose FROM control_evidence_link WHERE target_id IN (${ph})`).all(...targets) as Row[];
    for (const link of links) {
      const root = String(link.root_id);
      if (purpose === "all") { candidateRoots.add(root); targetLinkedRoots.add(root); continue; }
      // A control link created by a control whose purpose is in scope, or a
      // generic "control"/"all" link, may carry the control evidence itself.
      const linkPurpose = text(link.purpose);
      if (linkPurpose === null || linkPurpose === "control" || linkPurpose === "all" || inScope(linkPurpose, purpose)) {
        candidateRoots.add(root);
        targetLinkedRoots.add(root);
      }
    }
  }
  for (const root of explicitRoots) candidateRoots.add(root);

  const controlRows = has(db, "control_log")
    ? db.prepare("SELECT event_id, action, target_id, purpose FROM control_log WHERE event_id IS NOT NULL").all() as Row[]
    : [];
  if (input.currentControl) {
    // W03 writes the forget log row only after this resolver returns. Include
    // the in-flight control so its own observation.control owner quote is
    // attributable, while the shared-root checks still apply.
    controlRows.push({
      event_id: input.currentControl.eventId, action: input.currentControl.action,
      target_id: input.currentControl.target, purpose: input.currentControl.purpose,
    });
  }
  const evidenceByRoot = new Map<string, Row[]>();
  if (has(db, "evidence_use") && candidateRoots.size > 0) {
    const roots = [...candidateRoots];
    const rows = db.prepare(`SELECT * FROM evidence_use WHERE state = 'current' AND root_id IN (${placeholders(roots)})`).all(...roots) as Row[];
    for (const row of rows) {
      const root = String(row.root_id);
      const list = evidenceByRoot.get(root) ?? [];
      list.push(row);
      evidenceByRoot.set(root, list);
    }
  }

  const evidenceAttribution = (row: Row, root: string, bulk = false): { attributable: boolean; inScope: boolean; meta?: boolean } => {
    const id = String(row.id);
    const storedPurpose = text(row.purpose);
    // W01's observation completion anchor is host metadata, not owner content.
    // It never makes a target's otherwise-exclusive root shared, and it is
    // not revoked individually from a shared root.
    if (storedPurpose === "observation.completion") return { attributable: true, inScope: true, meta: true };
    if (forgottenFeedback.some((f) => String(f.evidence_id ?? "") === id)
      || forgottenContrib.some((c) => String(c.evidence_id ?? "") === id)) {
      return { attributable: true, inScope: inScope(storedPurpose, purpose) };
    }
    const subjectTarget = targetSet.has(String(row.subject_id ?? ""));
    if (subjectTarget) return { attributable: true, inScope: inScope(storedPurpose, purpose) };
    if (storedPurpose === "observation.feedback") {
      const signal = text(row.signal);
      const quote = text(row.quote_span);
      const mine = forgottenFeedback.some((f) => String(f.root_id) === root
        && text(f.evidence_id) !== null
        && (() => {
          const ev = has(db, "evidence_use") ? db.prepare("SELECT signal, quote_span FROM evidence_use WHERE id = ?").get(String(f.evidence_id)) as Row | undefined : undefined;
          return ev ? text(ev.signal) === signal && text(ev.quote_span) === quote : false;
        })());
      if (!mine) return { attributable: false, inScope: false };
      const shared = remainingFeedback.some((f) => {
        if (String(f.root_id) !== root) return false;
        const ev = has(db, "evidence_use") ? db.prepare("SELECT signal, quote_span FROM evidence_use WHERE id = ?").get(String(f.evidence_id)) as Row | undefined : undefined;
        return !!ev && text(ev.signal) === signal && text(ev.quote_span) === quote;
      });
      return { attributable: !shared, inScope: inScope(storedPurpose, purpose) };
    }
    if (storedPurpose === "observation.interest") {
      const signal = text(row.signal);
      const quote = text(row.quote_span);
      const mine = forgottenContrib.some((c) => String(c.root_id) === root
        && (() => {
          const ev = has(db, "evidence_use") ? db.prepare("SELECT signal, quote_span FROM evidence_use WHERE id = ?").get(String(c.evidence_id)) as Row | undefined : undefined;
          return ev ? text(ev.signal) === signal && text(ev.quote_span) === quote : false;
        })());
      if (!mine) return { attributable: false, inScope: false };
      const shared = remainingContrib.some((c) => {
        if (String(c.root_id) !== root) return false;
        const ev = has(db, "evidence_use") ? db.prepare("SELECT signal, quote_span FROM evidence_use WHERE id = ?").get(String(c.evidence_id)) as Row | undefined : undefined;
        return !!ev && text(ev.signal) === signal && text(ev.quote_span) === quote;
      });
      return { attributable: !shared, inScope: inScope(storedPurpose, purpose) };
    }
    if (storedPurpose === "observation.control" || storedPurpose === "observation.unresolved"
      || storedPurpose === "observation.amend") {
      const action = text(row.signal);
      const mine = controlRows.filter((c) => String(c.event_id) === root && String(c.action) === action
        && targetSet.has(String(c.target_id)));
      const others = controlRows.filter((c) => String(c.event_id) === root && String(c.action) === action
        && !targetSet.has(String(c.target_id)));
      const allowed = mine.filter((c) => inScope(text(c.purpose), purpose) || purpose === "all");
      if (allowed.length === 0 || others.length > 0) return { attributable: false, inScope: false };
      return { attributable: true, inScope: true };
    }
    if (storedPurpose === "observation.request" && text(row.signal) === "delegate" && has(db, "control_decision")) {
      const quote = text(row.quote_span);
      const decisions = db.prepare(`SELECT target_id, purpose, quote_span FROM control_decision
        WHERE event_id = ? AND action = 'delegate'`).all(root) as Row[];
      const mine = decisions.filter((decision) => targetSet.has(String(decision.target_id))
        && text(decision.quote_span) === quote
        && (purpose === "all" || inScope(text(decision.purpose), purpose)));
      const others = decisions.filter((decision) => !targetSet.has(String(decision.target_id))
        && text(decision.quote_span) === quote);
      // Attribute only the request quote backed by this target's W03
      // delegation decision. If the same quote also authorized another
      // target, keep it shared and conservative.
      if (mine.length === 0 || others.length > 0) return { attributable: false, inScope: false };
      return { attributable: true, inScope: true };
    }
    // An explicit root (or a control-linked exclusive root) may carry
    // research/opening/reflection evidence whose subject is not named after
    // the target (for example research evidence with subject "owner"). It is
    // attributable when the root has no other target data at all and the
    // stored purpose is within the requested scope. Learning evidence is
    // deliberately excluded here: an independent interest in the same message
    // is not the forgotten target's data.
    if (bulk) {
      const domains = domainsOf(storedPurpose);
      if (domains.length > 0 && !domains.includes("learning") && !domains.includes("control")
        && (purpose === "all" || domains.includes(purpose))) {
        if (!explicitRoots.has(root) && storedPurpose !== null
          && (storedPurpose === "research" || storedPurpose.startsWith("research."))) {
          const subject = text(row.subject_id);
          if (subject !== null && subject.length > 0 && subject !== "owner" && !targetSet.has(subject)) {
            const questionOwned = has(db, "research_question")
              && !!db.prepare(`SELECT 1 AS ok FROM research_question WHERE question_id = ? AND grant_target IN (${placeholders(targets)}) LIMIT 1`)
                .get(subject, ...targets);
            const subjectOwned = has(db, "research_subject")
              && !!db.prepare(`SELECT 1 AS ok FROM research_subject WHERE subject_id = ?
                  AND (subject_id IN (${placeholders(targets)}) OR ref IN (${placeholders(targets)})) LIMIT 1`)
                .get(subject, ...targets, ...targets);
            if (!questionOwned && !subjectOwned) return { attributable: false, inScope: false };
          }
        }
        return { attributable: true, inScope: true };
      }
    }
    return { attributable: false, inScope: false };
  };

  for (const root of candidateRoots) {
    const rows = evidenceByRoot.get(root) ?? [];
    if (rows.length === 0) continue;
    const remainingFeedbackInRoot = remainingFeedback.filter((row) => String(row.root_id) === root);
    const remainingContribInRoot = remainingContrib.filter((row) => String(row.root_id) === root);
    // Control links to another target keep the root shared.
    let otherTargetLink = false;
    if (has(db, "control_evidence_link")) {
      const links = db.prepare("SELECT DISTINCT target_id FROM control_evidence_link WHERE root_id = ?").all(root) as Row[];
      otherTargetLink = links.some((link) => !targetSet.has(String(link.target_id)));
    }
    let exclusive = remainingFeedbackInRoot.length === 0 && remainingContribInRoot.length === 0 && !otherTargetLink;
    const bulk = (explicitRoots.has(root) || targetLinkedRoots.has(root)) && exclusive;
    let anyAttributable = false;
    const attributableIds: string[] = [];
    const contentIds: string[] = [];
    const metaIds: string[] = [];
    for (const row of rows) {
      const attribution = evidenceAttribution(row, root, bulk);
      if (attribution.attributable) {
        if (!attribution.meta) anyAttributable = true;
        if (attribution.inScope) {
          attributableIds.push(String(row.id));
          if (!attribution.meta) contentIds.push(String(row.id));
          else metaIds.push(String(row.id));
        } else exclusive = false;
      } else {
        exclusive = false;
      }
    }
    // A target-linked exclusive root may contain only host completion
    // metadata (no owner body). Still revoke that root: derived objects that
    // were built from this relation must become unreadable, while shared
    // roots keep the meta row and are handled row-by-row below.
    const metaOnlyTargetRoot = bulk && exclusive && metaIds.length > 0 && contentIds.length === 0
      && attributableIds.length === metaIds.length;
    if ((!anyAttributable && !metaOnlyTargetRoot) || (contentIds.length === 0 && !metaOnlyTargetRoot)) continue;
    if (exclusive && attributableIds.length === rows.length) {
      try {
        const revoked = tx.revoke({ targetType: "evidence_root", targetId: root, reason: "owner_forget" });
        revokedRoots += 1;
        revokedRootIds.push(root);
        invalidatedEvidence += revoked.invalidatedEvidence;
        invalidatedDerived += revoked.invalidatedDerived;
      } catch { /* legacy root without evidence rows: fall through to ids */ }
    } else {
      for (const id of contentIds) {
        try {
          const revoked = tx.revoke({ targetType: "evidence", targetId: id, reason: "owner_forget" });
          invalidatedEvidence += revoked.invalidatedEvidence;
          invalidatedDerived += revoked.invalidatedDerived;
        } catch { /* continue with the remaining target evidence */ }
      }
    }
  }

  // Mark the W06 rows themselves invalid so every feedback read stops using
  // them immediately. Physical deletion is W12's w06_cleanup step.
  if (has(db, "interest_feedback")) {
    for (const row of forgottenFeedback) {
      feedbackInvalidated += Number(db.prepare("UPDATE interest_feedback SET state = 'invalid', updated_at = ? WHERE id = ? AND state = 'current'")
        .run(now, String(row.id)).changes);
    }
  }
  if (has(db, "interest_contribution")) {
    for (const row of forgottenContrib) {
      contributionsInvalidated += Number(db.prepare("UPDATE interest_contribution SET state = 'invalid', updated_at = ? WHERE id = ? AND state = 'current'")
        .run(now, String(row.id)).changes);
    }
  }

  // Durable target-level replay marks block an old queued observation (whose
  // received_at predates the forget) from re-introducing learning, while a
  // genuinely new explicit statement after the forget can still be learned.
  const seq = Number((db.prepare("SELECT revocation_seq AS s FROM scope_state WHERE id = 1").get() as Row | undefined)?.s ?? 0);
  if (learning && has(db, "replay_mark")) {
    for (const target of targets) {
      for (const key of [`forget:feedback:${target}`, `forget:interest:${target}`]) {
        db.prepare(`INSERT INTO replay_mark(key, first_at, seq, reason) VALUES (?, ?, ?, 'owner_forget')
          ON CONFLICT(key) DO UPDATE SET first_at = max(first_at, excluded.first_at), seq = max(seq, excluded.seq)`).run(key, now, seq);
      }
    }
  }
  if (learning) {
    for (const target of targets) {
      // Deleting the topic only hides experiences through the current join;
      // invalidate them so recreating the deterministic topic on a later
      // explicit mention cannot expose the forgotten experience ids/dates.
      if (has(db, "interest_experience")) {
        db.prepare(`UPDATE interest_experience SET state = 'invalid', merged_into = NULL, updated_at = ?
          WHERE subject = 'owner' AND topic_id = ?`).run(now, target);
      }
      if (has(db, "interest_state")) db.prepare("DELETE FROM interest_state WHERE topic_id = ?").run(target);
      if (has(db, "interest_topic")) db.prepare("DELETE FROM interest_topic WHERE topic_id = ?").run(target);
      if (has(db, "interest_relation")) db.prepare("DELETE FROM interest_relation WHERE from_topic = ? OR to_topic = ?").run(target, target);
      if (has(db, "lulu_idea")) db.prepare("DELETE FROM lulu_idea WHERE topic_id = ?").run(target);
    }
  }

  const openingsWithdrawn = openingScope(db, targetSet, purpose, now);
  const researchCleared = researchScope(tx, targetSet, purpose, now);

  // Reflection-only forget retires experiences attributable to the target's
  // evidence. Learning/all forget relies on W01 dependency invalidation and
  // W09 reconcile, which may rebuild an experience from independent groups.
  let experiencesRetired = 0;
  if (purpose === "reflection" && has(db, "reflection_experience") && targetEvidence.size > 0) {
    const latest = db.prepare(`SELECT e.* FROM reflection_experience e
      JOIN (SELECT experience_id, max(revision) AS revision FROM reflection_experience GROUP BY experience_id) m
        ON m.experience_id = e.experience_id AND m.revision = e.revision`).all() as Row[];
    for (const row of latest) {
      const groups = text(row.support_groups_json) ?? "";
      if (![...targetEvidence].some((id) => groups.includes(id))) continue;
      if (String(row.status) === "retired" || String(row.status) === "forgotten") continue;
      try { tx.revoke({ targetType: "derived", targetId: String(row.experience_id), reason: "owner_forget" }); } catch { /* legacy row */ }
      db.prepare(`UPDATE reflection_experience SET stage = 'retired', status = 'retired', status_reason = 'owner_forget',
        support_groups_json = '[]', updated_at = ? WHERE experience_id = ? AND revision = ?`)
        .run(now, String(row.experience_id), Number(row.revision));
      experiencesRetired += 1;
    }
  }

  return {
    revokedRoots, revokedRootIds, invalidatedEvidence, invalidatedDerived,
    feedbackInvalidated, contributionsInvalidated, openingsWithdrawn, researchCleared, experiencesRetired,
  };
}

/** A root with another current W06 use must not be revoked as control-only. */
export function rootHasCurrentW06Data(db: LayerTx["db"], rootId: string): boolean {
  if (has(db, "interest_feedback")) {
    const found = db.prepare(`SELECT 1 AS ok FROM interest_feedback
      WHERE root_id = ? AND state = 'current' LIMIT 1`).get(rootId);
    if (found) return true;
  }
  if (has(db, "interest_contribution")) {
    const found = db.prepare(`SELECT 1 AS ok FROM interest_contribution
      WHERE root_id = ? AND state = 'current' LIMIT 1`).get(rootId);
    if (found) return true;
  }
  return false;
}
