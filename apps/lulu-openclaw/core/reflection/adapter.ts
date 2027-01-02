// W09 -> W08 adapter. Research calls `afterRound` after a bounded round and
// reads `suggestion` during strategy review. Both are advice: reflection never
// starts a round, and the research book still re-checks W03 grants and W04
// budget before any read.
//
// For real lineage the adapter reads W08's own records (round items, current
// evidence links, claims, strategy reviews) from the shared W01 connection.
// The user-facing round outcome only fills a gap when W08 kept no evidence, so
// counter-evidence and evidence roots are not lost between the two layers.

import type {
  ResearchReflectionPort, ResearchReflectionSuggestion, ResearchRoundReflectionInput,
} from "../research/types.ts";
import type { DatabaseSync } from "node:sqlite";
import type { ReflectionBook } from "./book.ts";
import { mapStrategyKindToResearchDecision, SOURCE_ORDERING_GOAL } from "./support.ts";
import type { ActionStepStatus, ReflectionActionStep } from "./types.ts";

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}
function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}
function parseJson<T>(value: unknown, fallback: T): T {
  try {
    if (typeof value !== "string" || !value) return fallback;
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
function hasTable(db: DatabaseSync, name: string): boolean {
  try {
    return !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } catch {
    return false;
  }
}

const RESEARCH_DECISIONS = new Set([
  "change_tool", "change_source", "change_hypothesis", "wait", "finish", "pause",
]);

function researchDecisionOf(value: string): "change_tool" | "change_source" | "change_hypothesis" | "wait" | "finish" | "pause" | null {
  const token = value.trim();
  return RESEARCH_DECISIONS.has(token)
    ? token as "change_tool" | "change_source" | "change_hypothesis" | "wait" | "finish" | "pause"
    : null;
}

export interface ResearchReflectionAdapterOptions {
  readonly toolVersion?: (input: ResearchRoundReflectionInput) => string | null;
}

export class ResearchReflectionAdapter implements ResearchReflectionPort {
  readonly #book: ReflectionBook;
  readonly #toolVersion: ResearchReflectionAdapterOptions["toolVersion"];

  constructor(book: ReflectionBook, options: ResearchReflectionAdapterOptions = {}) {
    this.#book = book;
    this.#toolVersion = options.toolVersion;
  }

  /** Record the round's outcome as an action trajectory built from W08's own
   *  persisted round/claim/evidence records. Replays of the same round id are
   *  duplicates and never add a second sample; retries/renames of the same
   *  logical question share one sample key and never add independent samples. */
  afterRound(input: ResearchRoundReflectionInput): void {
    const roundKey = input.roundId ?? ("strategy:" + (input.trigger ?? input.reason ?? "none"));
    const taskId = `${input.questionId}:${roundKey}`;
    const steps = this.#stepsFor(input, roundKey);
    this.#book.recordTrajectory({
      taskId, gapId: undefined, steps,
      sampleKey: `research:${input.questionId}`,
      provisional: input.outcome === "incomplete",
      ...(input.occurredAt !== undefined ? { occurredAt: input.occurredAt } : {}),
    });
  }

  #stepsFor(input: ResearchRoundReflectionInput, roundKey: string): ReflectionActionStep[] {
    const steps: ReflectionActionStep[] = [];
    try {
      const db = this.#book.store.db;
      if (hasTable(db, "research_round") && input.roundId) {
        const round = db.prepare("SELECT * FROM research_round WHERE round_id = ?").get(input.roundId) as Row | undefined;
        if (round) {
          const items = parseJson<readonly { state?: unknown; canonicalUrl?: unknown; version?: unknown }[]>(round.items_json, []);
          const urls = new Set(items
            .filter((item) => (str(item.state) === "found" || str(item.state) === "unchanged") && str(item.canonicalUrl))
            .map((item) => str(item.canonicalUrl)));
          if (urls.size > 0 && hasTable(db, "research_evidence_link")) {
            const links = db.prepare(`SELECT * FROM research_evidence_link
              WHERE question_id = ? AND state = 'current' ORDER BY claim_ref, canonical_url`).all(input.questionId) as Row[];
            for (const link of links) {
              const url = str(link.canonical_url);
              if (!urls.has(url)) continue;
              const verdict = str(link.verdict);
              // Partial/unknown matches add no vote and no progress sample.
              if (verdict !== "supports" && verdict !== "refutes") continue;
              const evidenceId = nullableStr(link.evidence_id);
              if (!evidenceId) continue;
              const claimRef = str(link.claim_ref);
              const version = nullableStr(link.version);
              steps.push({
                actionId: `evidence:${claimRef}:${url}`,
                tool: "research_source",
                ...(version ? { toolVersion: version } : {}),
                role: verdict,
                gapId: `claim:${claimRef}`,
                status: verdict === "refutes" ? "counter_evidence" : "complete",
                changed: true,
                evidenceRoot: evidenceId,
              });
            }
          }
        }
      }
    } catch {
      // Reading W08 records is best-effort lineage; keep the reported outcome.
    }
    let status: ActionStepStatus;
    if (input.counterEvidence) status = "counter_evidence";
    else if (input.progress) status = "complete";
    else if (input.outcome === "source_error" || input.outcome === "revoked" || input.outcome === "interrupted" || input.outcome === "not_authorized") status = "failed";
    else status = "no_change";
    // A concrete counter-evidence claim may be refuted in W08's records even
    // when the port input only carries a generic "no progress" signal.
    if (steps.length > 0 && steps.every((step) => step.status !== "counter_evidence")) {
      try {
        const db = this.#book.store.db;
        if (hasTable(db, "research_claim")) {
          const refuted = db.prepare(`SELECT claim_ref FROM research_claim
            WHERE question_id = ? AND status = 'refute' ORDER BY claim_ref`).all(input.questionId) as Row[];
          for (const row of refuted) {
            const claimRef = str(row.claim_ref);
            if (steps.some((step) => step.gapId === `claim:${claimRef}` && step.status === "counter_evidence")) continue;
            if (!steps.some((step) => step.gapId === `claim:${claimRef}`)) continue;
            steps.push({
              actionId: `counter:${claimRef}:${roundKey}`, tool: "research_countercheck",
              role: "refutes", gapId: `claim:${claimRef}`, status: "counter_evidence", changed: true,
            });
          }
        }
      } catch {
        // keep the evidence-derived steps
      }
    }
    if (steps.length === 0) {
      steps.push({
        actionId: `round:${roundKey}`, tool: "research_source", gapId: input.questionId, status,
        changed: input.progress || Boolean(input.counterEvidence),
        ...(this.#toolVersion ? { toolVersion: this.#toolVersion(input) ?? undefined } : {}),
      });
    } else if (input.counterEvidence && !steps.some((step) => step.status === "counter_evidence")) {
      steps.push({
        actionId: `counter:${roundKey}`, tool: "research_countercheck", role: "counter_evidence",
        gapId: input.questionId, status: "counter_evidence", changed: true,
      });
    } else if (input.progress && !steps.some((step) => step.status === "complete" || step.status === "counter_evidence")) {
      steps.push({
        actionId: `progress:${roundKey}`, tool: "research_source", gapId: input.questionId,
        status: "complete", changed: true,
      });
    }
    return steps;
  }

  /** Latest accepted, still-current strategy suggestion for one question, or
   *  an applicable low-risk "order" experience (verified source ordering in
   *  the already allowed sources). Disabled reflection returns null. */
  suggestion(questionId: string): ResearchReflectionSuggestion | null {
    for (const suggestion of this.#book.strategySuggestions({ target: "research", questionId })) {
      const decision = mapStrategyKindToResearchDecision(suggestion.kind);
      if (!decision) continue;
      return {
        decision,
        reason: suggestion.reason,
        nextQuestion: typeof suggestion.payload?.nextQuestion === "string" ? suggestion.payload.nextQuestion : null,
      };
    }
    if (this.#book.experienceMode === "disabled") return null;
    let domain: string | null = null;
    try {
      const db = this.#book.store.db;
      if (!hasTable(db, "research_question")) return null;
      const row = db.prepare("SELECT domain FROM research_question WHERE question_id = ?").get(questionId) as Row | undefined;
      if (row && str(row.domain).trim()) domain = str(row.domain).trim();
    } catch {
      return null;
    }
    const goal = SOURCE_ORDERING_GOAL;
    const filter = { goal, ...(domain ? { domain } : {}) };
    for (const experience of this.#book.currentExperiences(filter)) {
      if (!experience.influence.includes("order")) continue;
      // A missing question domain is unknown, not a wildcard. Never apply a
      // domain-scoped experience to an unclassified question.
      if (!domain && (experience.applicability.domain ?? experience.applicability.conditions?.domain)) continue;
      const applied = this.#book.applyExperience({
        experienceId: experience.experienceId, goal, ...(domain ? { domain } : {}),
        requestedInfluence: "order",
      });
      if (!applied.applied) continue;
      const decision = researchDecisionOf(experience.chosenAction);
      if (!decision) continue;
      return { decision, reason: `experience:${experience.experienceId}@${experience.revision}`, nextQuestion: null };
    }
    return null;
  }
}
