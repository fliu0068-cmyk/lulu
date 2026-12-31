// Pure helpers for W09 reflection. No I/O, no store access, no model call.
import { createHash } from "node:crypto";
import {
  EXPERIENCE_INFLUENCES, STRATEGY_KINDS,
  type Conditions, type ExperienceInfluence, type ReflectionActionStep, type ReflectionStage,
  type ReflectionTrigger, type StrategyKind,
} from "./types.ts";

/** Low-risk first experience: ordering among already allowed research
 *  sources. The action tokens are research decision names so W08 can consume
 *  the suggestion without a second vocabulary. */
export const SOURCE_ORDERING_GOAL = "research.allowed_source_order";
export const SOURCE_ORDERING_ORIGIN = "research_source_order";
export const SOURCE_ORDERING_INFLUENCES: readonly ExperienceInfluence[] = Object.freeze(["order"]);
export const LOW_RISK_TRIAL_INFLUENCES: readonly ExperienceInfluence[] = Object.freeze(["order", "tool_preference"]);

export function sha(prefix: string, ...parts: readonly (string | number)[]): string {
  const hash = createHash("sha256");
  hash.update(prefix);
  for (const part of parts) {
    hash.update("\u0000");
    hash.update(String(part));
  }
  return hash.digest("hex");
}

/** Deterministic JSON for conditions/versions (sorted object keys). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return "[" + value.map((entry) => canonicalJson(entry)).join(",") + "]";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return "{" + keys.map((key) => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}

export function conditionsEqual(left: Conditions | undefined, right: Conditions | undefined): boolean {
  return canonicalJson(left ?? {}) === canonicalJson(right ?? {});
}

export function sameConditions(left: Conditions, right: Conditions): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

export function isInfluence(value: unknown): value is ExperienceInfluence {
  return typeof value === "string" && (EXPERIENCE_INFLUENCES as readonly string[]).includes(value);
}

export function isStrategyKind(value: unknown): value is StrategyKind {
  return typeof value === "string" && (STRATEGY_KINDS as readonly string[]).includes(value);
}

export function sanitizeInfluence(values: readonly unknown[] | undefined): ExperienceInfluence[] {
  const out: ExperienceInfluence[] = [];
  for (const value of values ?? []) {
    if (isInfluence(value) && !out.includes(value)) out.push(value);
  }
  return out;
}

/** Stage from the number of independent complete support groups/trials. */
export function stageForIndependentCount(count: number, threshold: number): "proposed" | "trial" | "stable" {
  if (count >= Math.max(1, threshold)) return "stable";
  if (count >= 1) return "trial";
  return "proposed";
}

/** A rebuild never promotes beyond the evidence that remains; losing one of
 *  two groups downgrades stable to trial. */
export function stageAfterRebuild(
  previous: ReflectionStage, remainingGroups: number, threshold: number,
): "trial" | "stable" | null {
  if (remainingGroups <= 0) return null;
  if (previous === "stable" && remainingGroups >= Math.max(1, threshold)) return "stable";
  if (remainingGroups >= Math.max(1, threshold) && previous !== "trial" && previous !== "proposed") return "stable";
  return "trial";
}

export function isImmediateTrigger(trigger: ReflectionTrigger): boolean {
  return trigger === "owner_request" || trigger === "correction" || trigger === "counter_evidence"
    || trigger === "repeated_failure" || trigger === "no_progress";
}

export function triggerPriority(
  trigger: ReflectionTrigger, ownerRequested: boolean, rules: {
    ownerPriority: number; correctionPriority: number; counterEvidencePriority: number;
    repeatedFailurePriority: number; periodicPriority: number;
  },
): number {
  if (ownerRequested || trigger === "owner_request") return rules.ownerPriority;
  if (trigger === "correction") return rules.correctionPriority;
  if (trigger === "counter_evidence") return rules.counterEvidencePriority;
  if (trigger === "repeated_failure" || trigger === "no_progress") return rules.repeatedFailurePriority;
  return rules.periodicPriority;
}

export function mapStrategyToComputeStage(stage: ReflectionStage): ReflectionComputeInputStage {
  if (stage === "proposed") return "tentative";
  if (stage === "trial") return "trial";
  if (stage === "stable") return "stable";
  if (stage === "suspended") return "degraded";
  return "expired";
}

type ReflectionComputeInputStage = "tentative" | "trial" | "stable" | "narrowed" | "degraded" | "expired";

export function mapTrialOutcome(outcome: string): "better" | "same" | "worse" | "unknown" {
  if (outcome === "improved") return "better";
  if (outcome === "same") return "same";
  if (outcome === "worse") return "worse";
  return "unknown";
}

export function mapStrategyKindToResearchDecision(
  kind: string,
): "change_tool" | "change_source" | "change_hypothesis" | "wait" | "finish" | "pause" | null {
  switch (kind) {
    case "change_tool": return "change_tool";
    case "change_source": return "change_source";
    case "change_hypothesis": return "change_hypothesis";
    case "wait": return "wait";
    case "finish": return "finish";
    case "pause": return "pause";
    default: return null;
  }
}

/**
 * Group one task's action steps by gap and decide how many independent
 * samples the trajectory supports.
 *
 * - A, B and C with dependencies on one gap complete that gap once, as one
 *   shared result. Each tool only records its role; the gap result is the
 *   single progress unit.
 * - A step with status `summary` or `derivedFrom` never adds an independent
 *   sample, even when it repeats an improved result many times.
 * - `no_change`, `failed` and missing dependencies never count as progress.
 * - Substantive counter-evidence that resolves a gap counts once.
 */
export interface DerivedGapShape {
  readonly gapId: string;
  readonly status: "complete" | "counter_evidence" | "no_change" | "incomplete" | "summary" | "empty";
  readonly progress: boolean;
  readonly independentSample: boolean;
  readonly members: readonly ReflectionActionStep[];
  readonly summaryCount: number;
}

export function deriveGapShapes(taskId: string, steps: readonly ReflectionActionStep[], defaultGapId?: string): DerivedGapShape[] {
  void taskId;
  const byGap = new Map<string, ReflectionActionStep[]>();
  for (const step of steps) {
    const gapId = step.gapId && step.gapId.trim()
      ? step.gapId
      : (defaultGapId && defaultGapId.trim() ? defaultGapId : `gap:${taskId}`);
    const list = byGap.get(gapId);
    if (list) list.push(step);
    else byGap.set(gapId, [step]);
  }
  const out: DerivedGapShape[] = [];
  for (const [gapId, group] of byGap) {
    const summaries = group.filter((step) => step.status === "summary" || (step.derivedFrom !== undefined && step.derivedFrom !== ""));
    const direct = group.filter((step) => !summaries.includes(step));
    if (direct.length === 0) {
      out.push({
        gapId, status: group.length > 0 ? "summary" : "empty", progress: false, independentSample: false,
        members: [], summaryCount: group.length,
      });
      continue;
    }
    const byAction = new Map(group.map((step) => [step.actionId, step]));
    const effective = (step: ReflectionActionStep): boolean => {
      if (step.status !== "complete" && step.status !== "counter_evidence") return false;
      if (step.changed === false) return false;
      for (const dependency of step.dependsOn ?? []) {
        const target = byAction.get(dependency);
        if (!target || summaries.includes(target)) return false;
        if (target.status !== "complete" && target.status !== "counter_evidence") return false;
        if (target.changed === false) return false;
      }
      return true;
    };
    const failed = direct.some((step) => step.status === "failed" || step.status === "no_change" || step.changed === false);
    const counter = direct.some((step) => step.status === "counter_evidence");
    const allEffective = direct.every(effective);
    let status: DerivedGapShape["status"];
    if (failed) status = "incomplete";
    else if (allEffective && direct.length > 0) status = counter ? "counter_evidence" : "complete";
    else if (allEffective === false) status = "incomplete";
    else status = "no_change";
    const progress = status === "complete" || status === "counter_evidence";
    out.push({
      gapId, status, progress, independentSample: progress,
      members: direct, summaryCount: summaries.length,
    });
  }
  return out;
}

export function redactPathLike(value: string): string {
  return value.replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\)[^\s"']*/gu, "[path]");
}
