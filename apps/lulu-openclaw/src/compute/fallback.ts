// Verified TypeScript fallbacks for hosts without a usable Python worker.
//
// These are the same clean-room reference calculations as compute/worker.py
// and produce advice only. Use them when `ComputeClient.submit` returns
// `unavailable` (missing interpreter, missing capability, closed client), or
// pause the dependent module. Never use a fallback to bypass a protocol
// violation, a stale result or a missing host authorization. Controls, chat
// and explicit reminders never depend on this module.
import {
  isComputeOperation, validateOperationPayload,
  type ComputeOperation, type EvidenceReviewInput, type EvidenceReviewOutput,
  type ExperienceReduceInput, type ExperienceReduceOutput, type InterestReduceInput,
  type InterestReduceOutput, type OperationOutput, type ResearchPlanInput,
  type ResearchPlanOutput, type TimingFeaturesInput, type TimingFeaturesOutput,
} from "./operations.ts";
import type { ComputeReason } from "./reasons.ts";

export function interestReduceFallback(input: InterestReduceInput): InterestReduceOutput {
  const deduped = new Set<string>();
  const roots = new Set<string>();
  for (const signal of input.signals) {
    const key = `${signal.root}\u0000${signal.kind}\u0000${signal.day}`;
    if (deduped.has(key)) continue;
    deduped.add(key);
    roots.add(signal.root);
  }
  const nonMention = new Set(input.signals.filter((signal) => signal.kind !== "mention").map((signal) => signal.root));
  const explicit = new Set(input.signals.filter((signal) => signal.kind === "explicit").map((signal) => signal.root));
  const stage = input.stage;
  let suggested = stage;
  if (stage === "paused" || stage === "stopped" || stage === "forgotten") {
    suggested = stage;
  } else if (input.signals.length === 0) {
    suggested = stage;
  } else if (stage === "none") {
    suggested = explicit.size > 0 || nonMention.size >= 2 ? "tentative" : "none";
  } else if (stage === "tentative") {
    suggested = nonMention.size >= 2 || (explicit.size > 0 && roots.size >= 2) ? "active" : "tentative";
  } else {
    suggested = "active";
  }
  return { topic_ref: input.topic_ref, suggested_stage: suggested, used_roots: [...roots].sort() };
}

export function researchPlanFallback(input: ResearchPlanInput): ResearchPlanOutput {
  if (input.remaining_budget.external_read <= 0) {
    return {
      question_ref: input.question_ref, action: "pause", gap_ref: null, target_ref: null,
      expected_gain: "none", exit_condition: "budget_exhausted", used_roots: [],
    };
  }
  if (input.remaining_budget.research_model <= 0) {
    return {
      question_ref: input.question_ref, action: "pause", gap_ref: null, target_ref: null,
      expected_gain: "none", exit_condition: "budget_unavailable", used_roots: [],
    };
  }
  const excluded = new Set(input.excluded);
  const failed = new Map<string, number>();
  for (const attempt of input.attempts) {
    if (attempt.outcome === "failed" || attempt.outcome === "unknown") {
      failed.set(attempt.target_ref, (failed.get(attempt.target_ref) ?? 0) + 1);
    }
  }
  const status = new Map(input.claims.map((claim) => [claim.claim_ref, claim.status]));
  const gainByKind = {
    primary: "new_primary", independent: "independent_confirmation",
    recent: "recent_update", counter: "counter_evidence",
  } as const;
  for (const gap of input.gaps) {
    if (excluded.has(gap.claim_ref) || status.get(gap.claim_ref) === "refuted") continue;
    if ((failed.get(gap.gap_ref) ?? 0) >= 2) continue;
    return {
      question_ref: input.question_ref,
      action: gap.kind === "primary" ? "read" : "search",
      gap_ref: gap.gap_ref,
      target_ref: gap.gap_ref,
      expected_gain: gainByKind[gap.kind],
      exit_condition: gap.kind === "primary" ? "claim_supported" : "gap_closed",
      used_roots: [],
    };
  }
  return {
    question_ref: input.question_ref, action: "stop", gap_ref: null, target_ref: null,
    expected_gain: "none", exit_condition: "gaps_exhausted", used_roots: [],
  };
}

export function evidenceReviewFallback(input: EvidenceReviewInput): EvidenceReviewOutput {
  const snippets = new Map(input.snippets.map((snippet) => [snippet.snippet_ref, snippet]));
  const dependenciesOk = input.dependencies.every((dependency) => dependency.available);
  const itemVerdicts = input.items.map((item) => {
    const snippet = snippets.get(item.snippet_ref);
    const unknown = !dependenciesOk || !snippet || !snippet.found || !snippet.aligned;
    return { item_ref: item.item_ref, verdict: unknown ? "unknown" as const : item.verdict };
  });
  const used = new Set<string>();
  input.items.forEach((item, index) => {
    if (itemVerdicts[index]!.verdict !== "unknown" && snippets.has(item.snippet_ref)) {
      used.add(item.snippet_ref);
    }
  });
  let overall: "supports" | "refutes" | "partial" | "unknown";
  if (itemVerdicts.some((entry) => entry.verdict === "refutes")) {
    overall = "refutes";
  } else if (!dependenciesOk) {
    overall = "unknown";
  } else {
    const supportingSnippets = new Set(input.items.filter((_, index) => itemVerdicts[index]!.verdict === "supports")
      .map((item) => item.snippet_ref));
    if (supportingSnippets.size >= 2) overall = "supports";
    else if (itemVerdicts.some((entry) => entry.verdict === "supports" || entry.verdict === "partial")) {
      overall = "partial";
    } else overall = "unknown";
  }
  return {
    claim_ref: input.claim_ref,
    verdict: overall,
    item_verdicts: itemVerdicts,
    used_roots: [...used].sort(),
  };
}

export function experienceReduceFallback(input: ExperienceReduceInput): ExperienceReduceOutput {
  const stage = input.current_stage;
  if (stage === "expired") {
    return { experience_ref: input.experience_ref, suggested_stage: "expired", reason: "expired", used_roots: [] };
  }
  if (input.revocations.length > 0) {
    return {
      experience_ref: input.experience_ref, suggested_stage: "degraded", reason: "basis_revoked", used_roots: [],
    };
  }
  const comparisons = input.comparisons.filter((comparison) => comparison.comparable && comparison.baseline_ref !== null);
  const used = [...new Set(comparisons.map((comparison) => comparison.task_ref))].sort();
  if (comparisons.length === 0) {
    return {
      experience_ref: input.experience_ref, suggested_stage: stage, reason: "no_comparable_baseline", used_roots: [],
    };
  }
  const better = comparisons.filter((comparison) => comparison.outcome === "better").length;
  const worse = comparisons.filter((comparison) => comparison.outcome === "worse").length;
  let suggested = stage;
  let reason: ExperienceReduceOutput["reason"];
  if (better === 0 && worse > 0) {
    suggested = "degraded";
    reason = "degraded";
  } else if (better > 0 && worse > 0) {
    suggested = stage;
    reason = "conflicting";
  } else if (better >= 2) {
    if (stage === "tentative" || stage === "trial" || stage === "stable") {
      suggested = "stable";
      reason = "confirmed";
    } else {
      suggested = stage;
      reason = "kept";
    }
  } else if (better === 1) {
    if (stage === "tentative") {
      suggested = "trial";
      reason = "confirmed";
    } else {
      suggested = stage;
      reason = "kept";
    }
  } else {
    suggested = stage;
    reason = comparisons.length < 2 ? "insufficient_comparisons" : "kept";
  }
  return { experience_ref: input.experience_ref, suggested_stage: suggested, reason, used_roots: used };
}

export function timingFeaturesFallback(input: TimingFeaturesInput): TimingFeaturesOutput {
  const windows = input.windows;
  const active = windows.filter((window) => window.activity === "active")
    .sort((left, right) => left.start - right.start || left.window_ref.localeCompare(right.window_ref));
  const busy = windows.filter((window) => window.activity === "busy")
    .sort((left, right) => left.start - right.start || left.window_ref.localeCompare(right.window_ref));
  const grouped = new Map<string, { responded: number; accepted: number }>();
  for (const invitation of input.invitations) {
    const entry = grouped.get(invitation.window_ref) ?? { responded: 0, accepted: 0 };
    if (invitation.responded) {
      entry.responded++;
      if (invitation.accepted) entry.accepted++;
    }
    grouped.set(invitation.window_ref, entry);
  }
  const acceptance = [...grouped.keys()].sort().map((ref) => ({
    window_ref: ref, responded: grouped.get(ref)!.responded, accepted: grouped.get(ref)!.accepted,
  }));
  const used = new Set<string>();
  for (const window of active) used.add(window.window_ref);
  for (const window of busy) used.add(window.window_ref);
  for (const window of windows) if (grouped.has(window.window_ref)) used.add(window.window_ref);
  return {
    as_of: input.as_of,
    active_windows: active.map((window) => ({ window_ref: window.window_ref, start: window.start, end: window.end })),
    busy_windows: busy.map((window) => ({ window_ref: window.window_ref, start: window.start, end: window.end })),
    acceptance,
    used_roots: [...used].sort(),
  };
}

export type FallbackResult =
  | { ok: true; operation: ComputeOperation; payload: OperationOutput[ComputeOperation] }
  | { ok: false; reason: ComputeReason };

/**
 * Purely local fallback for a validated request payload. Returns `ok:false`
 * for unknown operations or invalid payloads; it never contacts Python, a
 * model, the network, a store or a channel.
 */
export function fallbackCompute(operation: string, payload: unknown): FallbackResult {
  if (!isComputeOperation(operation)) return { ok: false, reason: "unknown_operation" };
  const invalid = validateOperationPayload(operation, payload);
  if (invalid !== null) return { ok: false, reason: invalid };
  switch (operation) {
    case "interest.reduce":
      return { ok: true, operation, payload: interestReduceFallback(payload as InterestReduceInput) };
    case "research.plan":
      return { ok: true, operation, payload: researchPlanFallback(payload as ResearchPlanInput) };
    case "evidence.review":
      return { ok: true, operation, payload: evidenceReviewFallback(payload as EvidenceReviewInput) };
    case "experience.reduce":
      return { ok: true, operation, payload: experienceReduceFallback(payload as ExperienceReduceInput) };
    case "timing.features":
      return { ok: true, operation, payload: timingFeaturesFallback(payload as TimingFeaturesInput) };
  }
}
