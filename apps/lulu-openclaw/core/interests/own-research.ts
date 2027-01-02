// W06/W08 own-question lifecycle inside the existing background cycle.
//
// The host supplies (a) an approved public research catalog and (b) the real
// W08 ResearchBook. The cycle records Lulu's own ideas, registers stable
// `lulu_own` questions against the idea id only, lets W08 run its authorized
// bounded round, and feeds W08's real evidence/decisions back into W06. It
// never creates or mutates W03 grants, subscriptions, owner topics or owner
// interests; without a separate idea-scoped research grant W08 simply denies
// the round. Disabling or withdrawing an idea archives it permanently, so a
// later wake cannot resume it automatically.

import { createHash } from "node:crypto";
import type { InterestBook } from "./book.ts";
import type {
  ApprovedOwnCatalogEntry, ApprovedOwnCatalogInput, OwnIdeaRecord,
} from "./types.ts";

export interface OwnResearchQuestion {
  readonly questionId: string;
  readonly status: string;
  readonly subjectKind: string;
  readonly subjectRef: string;
  readonly grantTarget: string;
  readonly grantState: string;
}

export interface OwnResearchLink {
  readonly claimRef: string;
  readonly verdict: string;
  readonly state: string;
  readonly evidenceId: string | null;
  readonly evidenceRevision: number | null;
}

export interface OwnResearchStep {
  readonly questionId?: string;
  readonly roundId?: string | null;
  readonly action?: string;
  readonly outcome?: string | null;
  readonly reason?: string | null;
  readonly progress?: boolean;
}

export interface OwnResearchCycle {
  readonly wake: string;
  readonly steps: readonly OwnResearchStep[];
}

/** The subset of W08's real public API the cycle consumes. */
export interface OwnResearchPort {
  registerQuestion(input: {
    questionId: string; subjectKind: "lulu_own"; subjectRef: string; grantTarget: string;
    label: string; hypothesis: string; importance?: number;
    claims: readonly { claimRef: string; text: string }[];
    sourcePlan: {
      terms?: readonly string[]; origins: readonly string[]; sourceIds?: readonly string[];
    };
    planRevision?: string; nextDue?: number;
  }): { outcome: "applied" | "duplicate" | "invalid"; reason: string | null; question: unknown };
  cycle(signal?: AbortSignal): Promise<OwnResearchCycle>;
  question(questionId: string): OwnResearchQuestion | undefined;
  claims(questionId: string): readonly { claimRef: string; status: string }[];
  evidence(questionId: string, filter?: { currentOnly?: boolean }): readonly OwnResearchLink[];
}

export interface OwnResearchCycleStep {
  readonly kind: "idea" | "question" | "research" | "evidence" | "revoked" | "skipped";
  readonly ideaId?: string;
  readonly questionId?: string;
  readonly roundId?: string | null;
  readonly outcome: string;
  readonly reason: string | null;
}

export interface OwnResearchCycleResult {
  readonly wake: "disabled" | "idle" | "processed" | "cancelled";
  readonly steps: readonly OwnResearchCycleStep[];
  readonly ideasCreated: number;
  readonly questionsRegistered: number;
  readonly readSteps: number;
  readonly evidenceUpdates: number;
  readonly revoked: number;
}

export interface OwnResearchCycleOptions {
  readonly now?: () => number;
  readonly interests: InterestBook;
  readonly research: OwnResearchPort;
  /** Host-provided approved public catalog (config/public allowlist), never an
   *  owner chat message. Returning null keeps Lulu idle. */
  readonly catalog: () => ApprovedOwnCatalogInput | null;
  /** Runtime switch; false permanently withdraws managed ideas this wake. */
  readonly enabled?: () => boolean;
}

export function ownResearchQuestionId(scopeRef: string, bindingEpoch: string, ideaId: string): string {
  return "ownq-" + createHash("sha256")
    .update(JSON.stringify(["lulu-own-research-question-v1", scopeRef, bindingEpoch, ideaId]))
    .digest("hex").slice(0, 40);
}

function entryClaims(entry: ApprovedOwnCatalogEntry, idea: OwnIdeaRecord): { claimRef: string; text: string }[] {
  const hypothesis = String(entry.hypothesis ?? idea.label);
  const claims = (entry.claims && entry.claims.length > 0 ? entry.claims : [{ claimRef: "c1", text: hypothesis }])
    .map((claim) => ({ claimRef: String(claim.claimRef), text: String(claim.text) }))
    .filter((claim) => claim.claimRef && claim.text);
  return claims.length > 0 ? claims : [{ claimRef: "c1", text: hypothesis }];
}

export class OwnResearchCycleBook {
  readonly #options: OwnResearchCycleOptions;

  constructor(options: OwnResearchCycleOptions) {
    this.#options = options;
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  async run(signal?: AbortSignal): Promise<OwnResearchCycleResult> {
    const steps: OwnResearchCycleStep[] = [];
    const base = { steps, ideasCreated: 0, questionsRegistered: 0, readSteps: 0, evidenceUpdates: 0, revoked: 0 };
    if (this.#options.enabled && !this.#options.enabled()) {
      const revoked = this.#withdrawManaged("own_research_disabled", steps);
      return { wake: "disabled", ...base, steps, revoked };
    }
    if (signal?.aborted) return { wake: "cancelled", ...base, steps };
    const catalog = this.#options.catalog();
    if (!catalog || catalog.approved !== true || !Array.isArray(catalog.entries)) {
      // Losing the approved catalog is a withdrawal of managed authority: run
      // the lifecycle before returning, never leave persisted ideas runnable.
      const revoked = this.#withdrawManaged("own_research_catalog_unavailable", steps);
      steps.push({ kind: "skipped", outcome: "idle", reason: "catalog_unavailable" });
      return { wake: revoked > 0 ? "processed" : "idle", ...base, steps, revoked };
    }
    const catalogId = String(catalog.catalogId);
    const imported = this.#options.interests.importApprovedCatalog(catalog);
    let ideasCreated = 0;
    for (const outcome of imported.outcomes) {
      if (outcome.outcome === "applied") {
        ideasCreated += 1;
        steps.push({ kind: "idea", ideaId: outcome.ideaId, outcome: "applied", reason: null });
      } else if (outcome.outcome === "stopped" || outcome.outcome === "expired" || outcome.outcome === "invalid") {
        steps.push({ kind: "skipped", ideaId: outcome.ideaId, outcome: outcome.outcome, reason: outcome.reason });
      }
    }
    const entries = new Map(catalog.entries.map((entry) => [String(entry.entryId), entry]));
    const managed = this.#options.interests.ownIdeas({ catalogId, includeInactive: true });
    let revoked = 0;
    for (const idea of managed) {
      if (idea.state === "archived") continue;
      if (!idea.entryId || !entries.has(idea.entryId)) {
        const res = this.#options.interests.revokeOwnIdea(idea.ideaId, "catalog_entry_withdrawn");
        if (res.outcome === "applied") {
          revoked += 1;
          steps.push({ kind: "revoked", ideaId: idea.ideaId, outcome: "revoked", reason: "catalog_entry_withdrawn" });
        }
      }
    }
    const current = this.#options.interests.ownIdeas({ catalogId });
    let questionsRegistered = 0;
    let readSteps = 0;
    let evidenceUpdates = 0;
    const tracked = new Map<string, { idea: OwnIdeaRecord; questionId: string }>();
    const state = this.#options.interests.store.state();
    const scopeRef = String(state.scopeRef);
    const bindingEpoch = String(state.bindingEpoch);
    for (const idea of current) {
      const entry = idea.entryId ? entries.get(idea.entryId) : undefined;
      if (!entry) continue;
      const questionId = ownResearchQuestionId(scopeRef, bindingEpoch, idea.ideaId);
      const existing = this.#options.research.question(questionId);
      if (existing) {
        if (existing.subjectKind !== "lulu_own" || existing.subjectRef !== idea.ideaId
          || existing.grantTarget !== idea.ideaId) {
          steps.push({
            kind: "question", ideaId: idea.ideaId, questionId, outcome: "invalid",
            reason: "question_identity_conflict",
          });
          continue;
        }
        if (existing.grantState === "revoked" || existing.grantState === "expired") {
          const res = this.#options.interests.revokeOwnIdea(idea.ideaId, `research_grant_${existing.grantState}`);
          if (res.outcome === "applied") {
            revoked += 1;
            steps.push({
              kind: "revoked", ideaId: idea.ideaId, questionId, outcome: "revoked",
              reason: `research_grant_${existing.grantState}`,
            });
          }
          continue;
        }
        tracked.set(questionId, { idea, questionId });
        questionsRegistered += 1;
        steps.push({ kind: "question", ideaId: idea.ideaId, questionId, outcome: "duplicate", reason: "question_exists" });
        continue;
      }
      const hypothesis = String(entry.hypothesis ?? idea.label);
      const claims = entryClaims(entry, idea);
      const publicTerms = (entry.publicTerms ?? []).map(String).filter((term: string) => term.trim() !== "");
      const origins = (entry.origins ?? []).map(String).filter((origin: string) => origin.trim() !== "");
      const sourceIds = (entry.sourceIds ?? []).map(String).filter((id: string) => id.trim() !== "");
      if (origins.length === 0 || publicTerms.length === 0) {
        steps.push({
          kind: "question", ideaId: idea.ideaId, questionId, outcome: "invalid",
          reason: "catalog_entry_incomplete",
        });
        continue;
      }
      const registered = this.#options.research.registerQuestion({
        questionId, subjectKind: "lulu_own", subjectRef: idea.ideaId, grantTarget: idea.ideaId,
        label: idea.label, hypothesis, importance: idea.novelty, claims,
        sourcePlan: {
          terms: publicTerms, origins, ...(sourceIds.length > 0 ? { sourceIds } : {}),
        },
        planRevision: `${catalog.catalogId}@${catalog.version}`, nextDue: this.#now(),
      });
      if (registered.outcome === "applied" || registered.outcome === "duplicate") {
        questionsRegistered += 1;
        tracked.set(questionId, { idea, questionId });
        steps.push({
          kind: "question", ideaId: idea.ideaId, questionId, outcome: registered.outcome,
          reason: registered.reason,
        });
      } else {
        steps.push({
          kind: "question", ideaId: idea.ideaId, questionId, outcome: "invalid", reason: registered.reason,
        });
      }
    }
    if (tracked.size > 0) {
      const cycle = await this.#options.research.cycle(signal);
      for (const result of cycle.steps ?? []) {
        if (!result.questionId || !tracked.has(result.questionId)) continue;
        readSteps += 1;
        steps.push({
          kind: "research", questionId: result.questionId, ideaId: tracked.get(result.questionId)!.idea.ideaId,
          outcome: String(result.outcome ?? result.action ?? "processed"), reason: result.reason ?? null,
          roundId: result.roundId ?? null,
        });
      }
      for (const [questionId, entry] of tracked) {
        const question = this.#options.research.question(questionId);
        if (question && (question.grantState === "revoked" || question.grantState === "expired")) {
          const res = this.#options.interests.revokeOwnIdea(entry.idea.ideaId, `research_grant_${question.grantState}`);
          if (res.outcome === "applied") {
            revoked += 1;
            steps.push({
              kind: "revoked", ideaId: entry.idea.ideaId, questionId, outcome: "revoked",
              reason: `research_grant_${question.grantState}`,
            });
          }
          continue;
        }
        const claims = this.#options.research.claims(questionId);
        const claimStatus = new Map(claims.map((claim) => [claim.claimRef, claim.status]));
        for (const link of this.#options.research.evidence(questionId, { currentOnly: true })) {
          if (!link.evidenceId || link.state !== "current") continue;
          if (link.verdict !== "supports" && link.verdict !== "refutes") continue;
          const status = claimStatus.get(link.claimRef) ?? "";
          const kind = link.verdict === "refutes" || status === "refute" ? "counter_evidence" : "gap_filled";
          const updated = this.#options.interests.recordIdeaEvidence({
            ideaId: entry.idea.ideaId, kind, evidenceId: link.evidenceId,
            ...(link.evidenceRevision !== null ? { evidenceRevision: link.evidenceRevision } : {}),
            detail: `research:${questionId}:${link.claimRef}`,
          });
          if (updated.outcome === "applied") {
            evidenceUpdates += 1;
            steps.push({
              kind: "evidence", ideaId: entry.idea.ideaId, questionId, outcome: kind, reason: null,
            });
          } else if (updated.outcome === "invalid") {
            steps.push({
              kind: "evidence", ideaId: entry.idea.ideaId, questionId, outcome: "skipped",
              reason: updated.reason,
            });
          }
        }
      }
    }
    const recomputed = this.#options.interests.recalculateOwnIdeas();
    if (recomputed.changed > 0) {
      steps.push({ kind: "skipped", outcome: "recalculated", reason: `ideas:${recomputed.changed}` });
    }
    const wake = steps.some((step) => step.kind === "research" || step.kind === "evidence" || step.kind === "revoked")
      ? "processed" : "idle";
    return {
      wake, steps, ideasCreated, questionsRegistered, readSteps, evidenceUpdates, revoked,
    };
  }

  #withdrawManaged(reason: string, steps: OwnResearchCycleStep[]): number {
    let revoked = 0;
    for (const idea of this.#options.interests.ownIdeas({ includeInactive: true })) {
      if (idea.catalogId === null || idea.state === "archived") continue;
      const res = this.#options.interests.revokeOwnIdea(idea.ideaId, reason);
      if (res.outcome === "applied") {
        revoked += 1;
        steps.push({ kind: "revoked", ideaId: idea.ideaId, outcome: "revoked", reason });
      }
    }
    return revoked;
  }
}
