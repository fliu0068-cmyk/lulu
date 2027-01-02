// W03/W06 target- and purpose-scoped forget for the early layer-10 candidate.
// Shared inbound roots are never revoked wholesale when another target or an
// independent W06 fact still uses them; only this target's feedback/interest
// evidence rows are invalidated through W01.
import type { LayerTx } from "../store/index.ts";

type Row = Record<string, unknown>;

export interface TargetForgetInput {
  readonly targets: readonly string[];
  readonly purpose?: string;
  readonly now: number;
}

export interface TargetForgetResult {
  readonly invalidatedFeedback: number;
  readonly invalidatedContributions: number;
  readonly invalidatedEvidence: number;
  readonly invalidatedDerived: number;
}

function hasTable(db: LayerTx["db"], name: string): boolean {
  return !!db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/**
 * Invalidate W06 feedback/interest rows that belong to the forgotten
 * target(s) and whose represented purpose is learning. "all" includes
 * learning; "opening"/"research"/"reflection" do not erase W06 learning.
 * Each evidence row is revoked individually through W01 so shared roots keep
 * their other target's or independent use current.
 */
export function applyTargetForgetTx(tx: LayerTx, input: TargetForgetInput): TargetForgetResult {
  const db = tx.db;
  const targets = unique(input.targets.map(String));
  const purpose = input.purpose ?? "all";
  const learning = purpose === "all" || purpose === "learning";
  const empty: TargetForgetResult = {
    invalidatedFeedback: 0, invalidatedContributions: 0, invalidatedEvidence: 0, invalidatedDerived: 0,
  };
  if (targets.length === 0 || !learning) return empty;
  const targetSet = new Set(targets);
  const feedback = hasTable(db, "interest_feedback")
    ? db.prepare("SELECT * FROM interest_feedback WHERE state = 'current'").all() as Row[]
    : [];
  const contributions = hasTable(db, "interest_contribution")
    ? db.prepare("SELECT * FROM interest_contribution WHERE state = 'current'").all() as Row[]
    : [];
  const forgottenFeedback = feedback.filter((row) => targetSet.has(String(row.target_id)));
  const forgottenContributions = contributions.filter((row) => targetSet.has(String(row.topic_id)));
  const evidenceIds = unique([...forgottenFeedback, ...forgottenContributions]
    .map((row) => text(row.evidence_id) ?? ""));
  let invalidatedEvidence = 0;
  let invalidatedDerived = 0;
  for (const evidenceId of evidenceIds) {
    const row = db.prepare("SELECT state FROM evidence_use WHERE id = ?").get(evidenceId) as Row | undefined;
    if (row?.state !== "current") continue;
    const revoked = tx.revoke({ targetType: "evidence", targetId: evidenceId, reason: "owner_forget" });
    invalidatedEvidence += revoked.invalidatedEvidence;
    invalidatedDerived += revoked.invalidatedDerived;
  }
  let invalidatedFeedback = 0;
  for (const row of forgottenFeedback) {
    invalidatedFeedback += Number(db.prepare(
      "UPDATE interest_feedback SET state = 'invalid', updated_at = ? WHERE id = ? AND state = 'current'",
    ).run(input.now, String(row.id)).changes);
  }
  let invalidatedContributions = 0;
  for (const row of forgottenContributions) {
    invalidatedContributions += Number(db.prepare(
      "UPDATE interest_contribution SET state = 'invalid', updated_at = ? WHERE id = ? AND state = 'current'",
    ).run(input.now, String(row.id)).changes);
  }
  if (hasTable(db, "interest_experience")) {
    for (const target of targets) {
      db.prepare(`UPDATE interest_experience SET state = 'invalid', merged_into = NULL, updated_at = ?
        WHERE subject = 'owner' AND topic_id = ?`).run(input.now, target);
    }
  }
  if (hasTable(db, "replay_mark")) {
    const seqRow = db.prepare("SELECT revocation_seq AS s FROM scope_state WHERE id = 1").get() as Row | undefined;
    const seq = Number(seqRow?.s ?? 0);
    for (const target of targets) {
      for (const key of [`forget:feedback:${target}`, `forget:interest:${target}`]) {
        db.prepare(`INSERT INTO replay_mark(key, first_at, seq, reason) VALUES (?, ?, ?, 'owner_forget')
          ON CONFLICT(key) DO UPDATE SET first_at = max(first_at, excluded.first_at), seq = max(seq, excluded.seq)`)
          .run(key, input.now, seq);
      }
    }
  }
  return { invalidatedFeedback, invalidatedContributions, invalidatedEvidence, invalidatedDerived };
}

/** A root with another current W06 use must not be revoked as control-only. */
export function rootHasCurrentW06Data(db: LayerTx["db"], rootId: string): boolean {
  if (hasTable(db, "interest_feedback")) {
    const found = db.prepare(`SELECT 1 AS ok FROM interest_feedback
      WHERE root_id = ? AND state = 'current' LIMIT 1`).get(rootId);
    if (found) return true;
  }
  if (hasTable(db, "interest_contribution")) {
    const found = db.prepare(`SELECT 1 AS ok FROM interest_contribution
      WHERE root_id = ? AND state = 'current' LIMIT 1`).get(rootId);
    if (found) return true;
  }
  return false;
}
