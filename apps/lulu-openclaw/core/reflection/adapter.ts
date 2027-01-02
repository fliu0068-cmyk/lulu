// W09 -> W08 adapter. Research calls `afterRound` after a bounded round and
// reads `suggestion` during strategy review. Both are advice: reflection never
// starts a round, and the research book still re-checks W03 grants and W04
// budget before any read.

import type {
  ResearchReflectionPort, ResearchReflectionSuggestion, ResearchRoundReflectionInput,
} from "../research/types.ts";
import type { ReflectionBook } from "./book.ts";
import { mapStrategyKindToResearchDecision } from "./support.ts";
import type { ActionStepStatus, ReflectionActionStep } from "./types.ts";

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

  /** Record the round's outcome as an action trajectory. Replays of the same
   *  round id are duplicates and never add a second sample. */
  afterRound(input: ResearchRoundReflectionInput): void {
    let status: ActionStepStatus;
    if (input.counterEvidence) status = "counter_evidence";
    else if (input.progress) status = "complete";
    else if (input.outcome === "source_error" || input.outcome === "revoked" || input.outcome === "interrupted" || input.outcome === "not_authorized") status = "failed";
    else status = "no_change";
    const roundKey = input.roundId ?? ("strategy:" + (input.trigger ?? input.reason ?? "none"));
    const actionId = `round:${roundKey}`;
    const step: ReflectionActionStep = {
      actionId, tool: "research_source", gapId: input.questionId, status,
      changed: input.progress || Boolean(input.counterEvidence),
      ...(this.#toolVersion ? { toolVersion: this.#toolVersion(input) ?? undefined } : {}),
    };
    this.#book.recordTrajectory({
      taskId: `${input.questionId}:${roundKey}`, gapId: input.questionId, steps: [step],
      provisional: input.outcome === "incomplete",
      ...(input.occurredAt !== undefined ? { occurredAt: input.occurredAt } : {}),
    });
  }

  /** Latest accepted, still-current strategy suggestion for one question. */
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
    return null;
  }
}
