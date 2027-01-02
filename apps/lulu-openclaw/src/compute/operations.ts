// Strict C06 operation contracts for the five W05 pure computations.
//
// Every input and output object has an exact field set, opaque ids only, and
// bounded lists. Unknown operations and unknown fields are rejected. Output is
// advice: nothing here grants authority or decides a write.
import type { ComputeReason } from "./reasons.ts";

export const OPERATIONS = [
  "interest.reduce",
  "research.plan",
  "evidence.review",
  "experience.reduce",
  "timing.features",
] as const;

export type ComputeOperation = (typeof OPERATIONS)[number];

const OPERATION_SET: ReadonlySet<string> = new Set(OPERATIONS);

export function isComputeOperation(value: unknown): value is ComputeOperation {
  return typeof value === "string" && OPERATION_SET.has(value);
}

export const MAX_ID_CHARS = 64;
export const MAX_DAY_CHARS = 32;
export const MAX_SAFE_INT = 9_007_199_254_740_991;
export const MAX_EPOCH_MS = 4_102_444_800_000;
export const MAX_SIGNALS = 32;
export const MAX_CLAIMS = 8;
export const MAX_GAPS = 8;
export const MAX_EXCLUDED = 8;
export const MAX_ATTEMPTS = 16;
export const MAX_ITEMS = 16;
export const MAX_SNIPPETS = 16;
export const MAX_DEPENDENCIES = 16;
export const MAX_COMPARISONS = 16;
export const MAX_REVOCATIONS = 16;
export const MAX_WINDOWS = 48;
export const MAX_INVITATIONS = 64;
export const MAX_VERSION_KEYS = 32;
export const MAX_WINDOW_MS = 31 * 86_400_000;
export const MAX_BUDGET = 1_000_000;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const VERSION_KEY_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;

export const INTEREST_STAGES = ["none", "tentative", "active", "paused", "stopped", "forgotten"] as const;
export const INTEREST_KINDS = ["explicit", "practice", "question", "mention"] as const;
export const CLAIM_STATUSES = ["supported", "refuted", "unknown"] as const;
export const GAP_KINDS = ["primary", "independent", "recent", "counter"] as const;
export const ATTEMPT_OUTCOMES = ["ok", "empty", "failed", "unknown"] as const;
export const EVIDENCE_VERDICTS = ["supports", "refutes", "partial", "unknown"] as const;
export const EXPERIENCE_STAGES = ["tentative", "trial", "stable", "narrowed", "degraded", "expired"] as const;
export const COMPARISON_OUTCOMES = ["better", "same", "worse", "unknown"] as const;
export const TIMING_ACTIVITIES = ["active", "busy", "idle"] as const;
export const RESEARCH_ACTIONS = ["search", "read", "verify", "pause", "stop"] as const;
export const RESEARCH_GAINS = [
  "new_primary", "independent_confirmation", "recent_update", "counter_evidence", "none",
] as const;
export const RESEARCH_EXIT_CONDITIONS = [
  "claim_supported", "gap_closed", "budget_exhausted", "budget_unavailable", "gaps_exhausted",
] as const;
export const EXPERIENCE_REASONS = [
  "basis_revoked", "expired", "no_comparable_baseline", "insufficient_comparisons",
  "confirmed", "degraded", "conflicting", "kept",
] as const;

export type InterestStage = (typeof INTEREST_STAGES)[number];
export type InterestKind = (typeof INTEREST_KINDS)[number];
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];
export type GapKind = (typeof GAP_KINDS)[number];
export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number];
export type EvidenceVerdict = (typeof EVIDENCE_VERDICTS)[number];
export type ExperienceStage = (typeof EXPERIENCE_STAGES)[number];
export type ComparisonOutcome = (typeof COMPARISON_OUTCOMES)[number];
export type TimingActivity = (typeof TIMING_ACTIVITIES)[number];
export type ResearchAction = (typeof RESEARCH_ACTIONS)[number];
export type ResearchGain = (typeof RESEARCH_GAINS)[number];
export type ResearchExitCondition = (typeof RESEARCH_EXIT_CONDITIONS)[number];
export type ExperienceReason = (typeof EXPERIENCE_REASONS)[number];

export interface InterestSignal {
  root: string;
  kind: InterestKind;
  day: string;
}

export interface InterestReduceInput {
  as_of: number;
  topic_ref: string;
  stage: InterestStage;
  signals: InterestSignal[];
}

export interface InterestReduceOutput {
  topic_ref: string;
  suggested_stage: InterestStage;
  used_roots: string[];
}

export interface ResearchClaim {
  claim_ref: string;
  status: ClaimStatus;
}

export interface ResearchGap {
  gap_ref: string;
  claim_ref: string;
  kind: GapKind;
}

export interface ResearchAttempt {
  tool_ref: string;
  target_ref: string;
  outcome: AttemptOutcome;
}

export interface ResearchPlanInput {
  as_of: number;
  question_ref: string;
  claims: ResearchClaim[];
  gaps: ResearchGap[];
  excluded: string[];
  attempts: ResearchAttempt[];
  remaining_budget: { external_read: number; research_model: number };
}

export interface ResearchPlanOutput {
  question_ref: string;
  action: ResearchAction;
  gap_ref: string | null;
  target_ref: string | null;
  expected_gain: ResearchGain;
  exit_condition: ResearchExitCondition;
  used_roots: [];
}

export interface EvidenceItem {
  item_ref: string;
  snippet_ref: string;
  verdict: EvidenceVerdict;
}

export interface EvidenceSnippet {
  snippet_ref: string;
  found: boolean;
  aligned: boolean;
}

export interface EvidenceDependency {
  dependency_ref: string;
  available: boolean;
}

export interface EvidenceReviewInput {
  as_of: number;
  claim_ref: string;
  items: EvidenceItem[];
  snippets: EvidenceSnippet[];
  dependencies: EvidenceDependency[];
}

export interface EvidenceItemVerdict {
  item_ref: string;
  verdict: EvidenceVerdict;
}

export interface EvidenceReviewOutput {
  claim_ref: string;
  verdict: EvidenceVerdict;
  item_verdicts: EvidenceItemVerdict[];
  used_roots: string[];
}

export interface ExperienceComparison {
  task_ref: string;
  comparable: boolean;
  baseline_ref: string | null;
  outcome: ComparisonOutcome;
}

export interface ExperienceReduceInput {
  as_of: number;
  experience_ref: string;
  version: number;
  current_stage: ExperienceStage;
  scope_ref: string;
  comparisons: ExperienceComparison[];
  revocations: string[];
}

export interface ExperienceReduceOutput {
  experience_ref: string;
  suggested_stage: ExperienceStage;
  reason: ExperienceReason;
  used_roots: string[];
}

export interface TimingWindow {
  window_ref: string;
  start: number;
  end: number;
  activity: TimingActivity;
}

export interface TimingInvitation {
  invite_ref: string;
  window_ref: string;
  responded: boolean;
  accepted: boolean;
}

export interface TimingFeaturesInput {
  as_of: number;
  windows: TimingWindow[];
  invitations: TimingInvitation[];
}

export interface TimingWindowView {
  window_ref: string;
  start: number;
  end: number;
}

export interface TimingAcceptance {
  window_ref: string;
  responded: number;
  accepted: number;
}

export interface TimingFeaturesOutput {
  as_of: number;
  active_windows: TimingWindowView[];
  busy_windows: TimingWindowView[];
  acceptance: TimingAcceptance[];
  used_roots: string[];
}

export interface OperationInput {
  "interest.reduce": InterestReduceInput;
  "research.plan": ResearchPlanInput;
  "evidence.review": EvidenceReviewInput;
  "experience.reduce": ExperienceReduceInput;
  "timing.features": TimingFeaturesInput;
}

export interface OperationOutput {
  "interest.reduce": InterestReduceOutput;
  "research.plan": ResearchPlanOutput;
  "evidence.review": EvidenceReviewOutput;
  "experience.reduce": ExperienceReduceOutput;
  "timing.features": TimingFeaturesOutput;
}

class PayloadFailure extends Error {
  readonly reason: ComputeReason;

  constructor(reason: ComputeReason) {
    super(reason);
    this.name = "PayloadFailure";
    this.reason = reason;
  }
}

function fail(reason: ComputeReason): never {
  throw new PayloadFailure(reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(value)) fail("invalid_type");
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) fail("unknown_field");
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) fail("missing_field");
  }
  return value;
}

function list(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value)) fail("invalid_type");
  if (value.length > limit) fail("limit_exceeded");
  return value;
}

function integer(value: unknown, low: number, high: number): number {
  if (typeof value !== "number") fail("invalid_type");
  if (!Number.isSafeInteger(value)) fail("invalid_value");
  if (value < low || value > high) fail("invalid_value");
  return value;
}

function bool(value: unknown): boolean {
  if (typeof value !== "boolean") fail("invalid_type");
  return value;
}

function id(value: unknown, maxChars: number = MAX_ID_CHARS): string {
  if (typeof value !== "string") fail("invalid_type");
  if (value.length === 0 || value.length > maxChars || !ID_PATTERN.test(value)) fail("invalid_value");
  return value;
}

function oneOf<const T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string") fail("invalid_type");
  if (!(allowed as readonly string[]).includes(value)) fail("invalid_value");
  return value as T;
}

function epoch(value: unknown): number {
  return integer(value, 0, MAX_EPOCH_MS);
}

function addUnique(value: unknown, seen: Set<string>): string {
  const ref = id(value);
  if (seen.has(ref)) fail("invalid_value");
  seen.add(ref);
  return ref;
}

// ---------------------------------------------------------------------------
// Input validation

function validateInterest(value: unknown): void {
  const p = exact(value, ["as_of", "topic_ref", "stage", "signals"]);
  epoch(p.as_of);
  id(p.topic_ref);
  oneOf(p.stage, INTEREST_STAGES);
  for (const signal of list(p.signals, MAX_SIGNALS)) {
    const s = exact(signal, ["root", "kind", "day"]);
    id(s.root);
    oneOf(s.kind, INTEREST_KINDS);
    id(s.day, MAX_DAY_CHARS);
  }
}

function validateResearch(value: unknown): void {
  const p = exact(value, [
    "as_of", "question_ref", "claims", "gaps", "excluded", "attempts", "remaining_budget",
  ]);
  epoch(p.as_of);
  id(p.question_ref);
  const claims = list(p.claims, MAX_CLAIMS);
  const claimRefs = new Set<string>();
  for (const claim of claims) {
    const c = exact(claim, ["claim_ref", "status"]);
    addUnique(c.claim_ref, claimRefs);
    oneOf(c.status, CLAIM_STATUSES);
  }
  const gapRefs = new Set<string>();
  for (const gap of list(p.gaps, MAX_GAPS)) {
    const g = exact(gap, ["gap_ref", "claim_ref", "kind"]);
    id(g.gap_ref);
    if (gapRefs.has(g.gap_ref as string)) fail("invalid_value");
    gapRefs.add(g.gap_ref as string);
    if (!claimRefs.has(id(g.claim_ref))) fail("unknown_reference");
    oneOf(g.kind, GAP_KINDS);
  }
  const excludedRefs = new Set<string>();
  for (const ref of list(p.excluded, MAX_EXCLUDED)) {
    if (excludedRefs.has(id(ref))) fail("invalid_value");
    excludedRefs.add(ref as string);
  }
  for (const attempt of list(p.attempts, MAX_ATTEMPTS)) {
    const a = exact(attempt, ["tool_ref", "target_ref", "outcome"]);
    id(a.tool_ref);
    id(a.target_ref);
    oneOf(a.outcome, ATTEMPT_OUTCOMES);
  }
  const budget = exact(p.remaining_budget, ["external_read", "research_model"]);
  integer(budget.external_read, 0, MAX_BUDGET);
  integer(budget.research_model, 0, MAX_BUDGET);
}

function validateEvidence(value: unknown): void {
  const p = exact(value, ["as_of", "claim_ref", "items", "snippets", "dependencies"]);
  epoch(p.as_of);
  id(p.claim_ref);
  const itemRefs = new Set<string>();
  for (const item of list(p.items, MAX_ITEMS)) {
    const i = exact(item, ["item_ref", "snippet_ref", "verdict"]);
    addUnique(i.item_ref, itemRefs);
    id(i.snippet_ref);
    oneOf(i.verdict, EVIDENCE_VERDICTS);
  }
  const snippetRefs = new Set<string>();
  for (const snippet of list(p.snippets, MAX_SNIPPETS)) {
    const s = exact(snippet, ["snippet_ref", "found", "aligned"]);
    addUnique(s.snippet_ref, snippetRefs);
    bool(s.found);
    bool(s.aligned);
  }
  const dependencyRefs = new Set<string>();
  for (const dependency of list(p.dependencies, MAX_DEPENDENCIES)) {
    const d = exact(dependency, ["dependency_ref", "available"]);
    addUnique(d.dependency_ref, dependencyRefs);
    bool(d.available);
  }
}

function validateExperience(value: unknown): void {
  const p = exact(value, [
    "as_of", "experience_ref", "version", "current_stage", "scope_ref", "comparisons", "revocations",
  ]);
  epoch(p.as_of);
  id(p.experience_ref);
  integer(p.version, 0, MAX_SAFE_INT);
  oneOf(p.current_stage, EXPERIENCE_STAGES);
  id(p.scope_ref);
  const taskRefs = new Set<string>();
  for (const comparison of list(p.comparisons, MAX_COMPARISONS)) {
    const c = exact(comparison, ["task_ref", "comparable", "baseline_ref", "outcome"]);
    addUnique(c.task_ref, taskRefs);
    bool(c.comparable);
    if (c.baseline_ref !== null) id(c.baseline_ref);
    oneOf(c.outcome, COMPARISON_OUTCOMES);
  }
  const revoked = new Set<string>();
  for (const ref of list(p.revocations, MAX_REVOCATIONS)) {
    if (revoked.has(id(ref))) fail("invalid_value");
    revoked.add(ref as string);
  }
}

function validateTiming(value: unknown): void {
  const p = exact(value, ["as_of", "windows", "invitations"]);
  epoch(p.as_of);
  const windowRefs = new Set<string>();
  for (const window of list(p.windows, MAX_WINDOWS)) {
    const w = exact(window, ["window_ref", "start", "end", "activity"]);
    addUnique(w.window_ref, windowRefs);
    const start = epoch(w.start);
    const end = epoch(w.end);
    if (start >= end) fail("invalid_value");
    if (end - start > MAX_WINDOW_MS) fail("limit_exceeded");
    oneOf(w.activity, TIMING_ACTIVITIES);
  }
  const inviteRefs = new Set<string>();
  for (const invitation of list(p.invitations, MAX_INVITATIONS)) {
    const i = exact(invitation, ["invite_ref", "window_ref", "responded", "accepted"]);
    addUnique(i.invite_ref, inviteRefs);
    if (!windowRefs.has(id(i.window_ref))) fail("unknown_reference");
    const responded = bool(i.responded);
    const accepted = bool(i.accepted);
    if (accepted && !responded) fail("invalid_value");
  }
}

const VALIDATORS: Record<ComputeOperation, (value: unknown) => void> = {
  "interest.reduce": validateInterest,
  "research.plan": validateResearch,
  "evidence.review": validateEvidence,
  "experience.reduce": validateExperience,
  "timing.features": validateTiming,
};

export function validateOperationPayload(operation: ComputeOperation, value: unknown): ComputeReason | null {
  try {
    VALIDATORS[operation](value);
    return null;
  } catch (error) {
    return error instanceof PayloadFailure ? error.reason : "invalid_payload";
  }
}

export function operationSuppliedRoots(operation: ComputeOperation, payload: unknown): ReadonlySet<string> {
  const roots = new Set<string>();
  if (!isRecord(payload)) return roots;
  if (operation === "interest.reduce" && Array.isArray(payload.signals)) {
    for (const signal of payload.signals) {
      if (isRecord(signal) && typeof signal.root === "string") roots.add(signal.root);
    }
  } else if (operation === "evidence.review" && Array.isArray(payload.snippets)) {
    for (const snippet of payload.snippets) {
      if (isRecord(snippet) && typeof snippet.snippet_ref === "string") roots.add(snippet.snippet_ref);
    }
  } else if (operation === "experience.reduce" && Array.isArray(payload.comparisons)) {
    for (const comparison of payload.comparisons) {
      if (isRecord(comparison) && typeof comparison.task_ref === "string") roots.add(comparison.task_ref);
    }
  } else if (operation === "timing.features" && Array.isArray(payload.windows)) {
    for (const window of payload.windows) {
      if (isRecord(window) && typeof window.window_ref === "string") roots.add(window.window_ref);
    }
  }
  return roots;
}

function usedRoots(value: unknown, supplied: ReadonlySet<string>): string[] {
  if (!Array.isArray(value)) fail("used_roots_invalid");
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string" || !ID_PATTERN.test(entry) || entry.length > MAX_ID_CHARS) {
      fail("used_roots_invalid");
    }
    if (seen.has(entry) || !supplied.has(entry)) fail("used_roots_invalid");
    seen.add(entry);
  }
  return [...seen];
}

// ---------------------------------------------------------------------------
// Output validation against the validated input (scope, references, roots)

function validateInterestOutput(input: InterestReduceInput, value: unknown): void {
  const p = exact(value, ["topic_ref", "suggested_stage", "used_roots"]);
  if (id(p.topic_ref) !== input.topic_ref) fail("invalid_output");
  oneOf(p.suggested_stage, INTEREST_STAGES);
  usedRoots(p.used_roots, new Set(input.signals.map((signal) => signal.root)));
}

function validateResearchOutput(input: ResearchPlanInput, value: unknown): void {
  const p = exact(value, [
    "question_ref", "action", "gap_ref", "target_ref", "expected_gain", "exit_condition", "used_roots",
  ]);
  if (id(p.question_ref) !== input.question_ref) fail("invalid_output");
  const action = oneOf(p.action, RESEARCH_ACTIONS);
  if (p.gap_ref !== null) id(p.gap_ref);
  if (p.target_ref !== null) id(p.target_ref);
  oneOf(p.expected_gain, RESEARCH_GAINS);
  oneOf(p.exit_condition, RESEARCH_EXIT_CONDITIONS);
  if (p.gap_ref !== null && !input.gaps.some((gap) => gap.gap_ref === p.gap_ref)) fail("invalid_output");
  if (action === "pause" || action === "stop") {
    if (p.gap_ref !== null || p.target_ref !== null || p.expected_gain !== "none") fail("invalid_output");
  } else if (p.gap_ref === null || p.target_ref === null) {
    fail("invalid_output");
  }
  usedRoots(p.used_roots, new Set());
}

function validateEvidenceOutput(input: EvidenceReviewInput, value: unknown): void {
  const p = exact(value, ["claim_ref", "verdict", "item_verdicts", "used_roots"]);
  if (id(p.claim_ref) !== input.claim_ref) fail("invalid_output");
  oneOf(p.verdict, EVIDENCE_VERDICTS);
  const verdicts = list(p.item_verdicts, MAX_ITEMS);
  if (verdicts.length !== input.items.length) fail("invalid_output");
  verdicts.forEach((entry, index) => {
    const v = exact(entry, ["item_ref", "verdict"]);
    if (id(v.item_ref) !== input.items[index]!.item_ref) fail("invalid_output");
    oneOf(v.verdict, EVIDENCE_VERDICTS);
  });
  const supplied = new Set(input.snippets.map((snippet) => snippet.snippet_ref));
  const used = usedRoots(p.used_roots, supplied);
  for (const root of used) {
    const snippet = input.snippets.find((candidate) => candidate.snippet_ref === root);
    if (!snippet || !snippet.found || !snippet.aligned) fail("used_roots_invalid");
  }
}

function validateExperienceOutput(input: ExperienceReduceInput, value: unknown): void {
  const p = exact(value, ["experience_ref", "suggested_stage", "reason", "used_roots"]);
  if (id(p.experience_ref) !== input.experience_ref) fail("invalid_output");
  oneOf(p.suggested_stage, EXPERIENCE_STAGES);
  oneOf(p.reason, EXPERIENCE_REASONS);
  usedRoots(p.used_roots, new Set(input.comparisons.map((comparison) => comparison.task_ref)));
}

function validateTimingOutput(input: TimingFeaturesInput, value: unknown): void {
  const p = exact(value, ["as_of", "active_windows", "busy_windows", "acceptance", "used_roots"]);
  if (integer(p.as_of, 0, MAX_EPOCH_MS) !== input.as_of) fail("invalid_output");
  const byRef = new Map(input.windows.map((window) => [window.window_ref, window]));
  const checkWindows = (raw: unknown, activity: TimingActivity): void => {
    const entries = list(raw, MAX_WINDOWS);
    const expected = input.windows.filter((window) => window.activity === activity);
    if (entries.length !== expected.length) fail("invalid_output");
    const seen = new Set<string>();
    for (const entry of entries) {
      const w = exact(entry, ["window_ref", "start", "end"]);
      const ref = id(w.window_ref);
      const start = epoch(w.start);
      const end = epoch(w.end);
      const source = byRef.get(ref);
      if (!source || source.activity !== activity || source.start !== start || source.end !== end) {
        fail("invalid_output");
      }
      if (seen.has(ref)) fail("invalid_output");
      seen.add(ref);
    }
  };
  checkWindows(p.active_windows, "active");
  checkWindows(p.busy_windows, "busy");
  const expectedAcceptance = new Map<string, { responded: number; accepted: number }>();
  for (const invitation of input.invitations) {
    const entry = expectedAcceptance.get(invitation.window_ref) ?? { responded: 0, accepted: 0 };
    if (invitation.responded) {
      entry.responded++;
      if (invitation.accepted) entry.accepted++;
    }
    expectedAcceptance.set(invitation.window_ref, entry);
  }
  const seenAcceptance = new Set<string>();
  const acceptanceEntries = list(p.acceptance, MAX_WINDOWS);
  if (acceptanceEntries.length !== expectedAcceptance.size) fail("invalid_output");
  for (const entry of acceptanceEntries) {
    const a = exact(entry, ["window_ref", "responded", "accepted"]);
    const ref = id(a.window_ref);
    const expected = expectedAcceptance.get(ref);
    if (!expected || seenAcceptance.has(ref)) fail("invalid_output");
    seenAcceptance.add(ref);
    const responded = integer(a.responded, 0, MAX_INVITATIONS);
    const accepted = integer(a.accepted, 0, MAX_INVITATIONS);
    if (accepted > responded || responded !== expected.responded || accepted !== expected.accepted) {
      fail("invalid_output");
    }
  }
  usedRoots(p.used_roots, new Set(byRef.keys()));
}

export function validateOperationOutput(
  operation: ComputeOperation,
  input: OperationInput[ComputeOperation],
  value: unknown,
): ComputeReason | null {
  try {
    switch (operation) {
      case "interest.reduce":
        validateInterestOutput(input as InterestReduceInput, value);
        break;
      case "research.plan":
        validateResearchOutput(input as ResearchPlanInput, value);
        break;
      case "evidence.review":
        validateEvidenceOutput(input as EvidenceReviewInput, value);
        break;
      case "experience.reduce":
        validateExperienceOutput(input as ExperienceReduceInput, value);
        break;
      case "timing.features":
        validateTimingOutput(input as TimingFeaturesInput, value);
        break;
    }
    return null;
  } catch (error) {
    return error instanceof PayloadFailure ? error.reason : "invalid_output";
  }
}
