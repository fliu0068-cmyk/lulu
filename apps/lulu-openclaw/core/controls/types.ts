// Layer-10 W03: purpose, control, hold and clarification vocabulary.
//
// W03 owns the *meaning* of verified owner controls. W01 owns durable
// evidence/revocation and W02 owns admission/observation. A proposal here has
// already passed the owner-literal and catalog checks; this module still
// refuses anything it cannot bound to an explicit target, purpose and
// lifetime.

export const CONTROL_PURPOSES = ["opening", "research", "learning", "reflection", "all"] as const;
export type ControlPurpose = (typeof CONTROL_PURPOSES)[number];

/** Explicit reminders are deliberately outside this purpose matrix. */
export const REMINDER_PURPOSE = "reminder";

export const CONTROL_KINDS = [
  "watch", "followup", "correct", "pause", "stop", "forget", "resume", "skip_once",
] as const;
export type ControlKind = (typeof CONTROL_KINDS)[number];

export const UNRESOLVED_REASONS = ["direction", "duration", "object", "scope"] as const;
export type UnresolvedReason = (typeof UNRESOLVED_REASONS)[number];

export interface ControlCatalogEntry {
  id: string;
  label?: string;
}

/** Program-issued catalog. The model can only reference these ids. */
export interface ControlCatalog {
  targets: readonly ControlCatalogEntry[];
  globalTargets: readonly string[];
  newSlots: readonly string[];
}

export interface ControlEvidence {
  /** Opaque root id, normally the verified inbound event id. */
  eventId: string;
  /** Literal owner excerpt. Required; checked when ownerText is provided. */
  quote: string;
  factId?: string;
  rootVersion?: string;
}

export interface ControlProposalInput {
  kind: ControlKind;
  target: string;
  purpose: ControlPurpose;
  quote: string;
  until?: number;
  previous?: string;
  new_label?: string;
}

export interface UnresolvedInput {
  targets: string[];
  purpose: ControlPurpose;
  quote: string;
  reason: UnresolvedReason | string;
}

export interface AmendInput {
  prior_event: string;
  target: string;
  quote: string;
}

export interface QuestionContext {
  /** What an affirmative / negative answer does. */
  action: "close" | "skip" | "clarify";
  yesMeaning?: "apply" | "keep" | "clarify";
  noMeaning?: "apply" | "keep" | "clarify";
  /** Required for "skip": the content instance being shown. */
  contentKey?: string;
  /** Optional hard close for the reply entry; never a release of the hold. */
  expiresAt?: number;
  questionVersion?: number;
}

export interface ObservationControlInput {
  incidentId: string;
  eventId: string;
  inputSeq: number;
  receivedAt: number;
  sessionEpoch?: string;
  /** Verified owner text. When present, every quote is rechecked here. */
  text?: string;
  catalog?: ControlCatalog;
  controls?: readonly ControlProposalInput[];
  unresolved?: readonly UnresolvedInput[];
  amends?: readonly AmendInput[];
  /** Content instance for skip_once when the catalog/caller does not supply it. */
  contentKey?: string;
  contentInstance?: (target: string, purpose: string) => string | undefined;
  /** Context supplied for ambiguous items created by this event. */
  question?: QuestionContext;
  /** Automatic clarification policy for this event. */
  closing?: boolean;
  materialImpact?: boolean;
  naturalReminder?: boolean;
}

export interface AppliedControlRecord {
  kind: string;
  target: string | null;
  purpose: string | null;
  result: "applied" | "duplicate" | "denied" | "held" | "stale" | "invalid" | "unavailable";
  reason: string | null;
  effectiveVersion?: number;
}

export interface GrantInput {
  target: string;
  purpose: ControlPurpose;
  evidence: ControlEvidence;
  expiresAt?: number;
  incidentId?: string;
  /** If present, recheck the literal excerpt in the owner's original text. */
  ownerText?: string;
  /** Optional identity assertion; must match the opened store. */
  scopeRef?: string;
  bindingEpoch?: string;
}

export interface GrantRecord {
  targetId: string;
  purpose: string;
  state: "active" | "revoked" | "forgotten";
  version: number;
  eventId: string | null;
  quoteSpan: string | null;
  grantedAt: number;
  expiresAt: number | null;
  revokedReason: string | null;
}

export interface RestrictionRecord {
  id: string;
  incidentId: string;
  eventId: string | null;
  inputSeq: number | null;
  targetId: string;
  purpose: string;
  kind: "stop" | "pause";
  state: "active" | "released" | "expired";
  reason: string;
  version: number;
  effectiveAt: number;
  expiresAt: number | null;
}

export interface SubscriptionRecord {
  targetId: string;
  purpose: string;
  kind: "watch" | "followup";
  state: "active" | "stopped" | "forgotten" | "superseded";
  label: string | null;
  eventId: string | null;
  expiresAt: number | null;
  version: number;
}

export interface SkipRecord {
  targetId: string;
  purpose: string;
  contentKey: string;
  eventId: string | null;
  state: "active" | "forgotten";
}

export interface ContentRecord {
  targetId: string;
  purpose: string;
  contentKey: string;
  state: "current" | "invalidated";
  contentEventId: string | null;
  effectiveVersion: string | null;
  version: number;
}

export interface QuestionRecord {
  id: string;
  incidentId: string;
  eventId: string;
  targetId: string;
  purpose: string;
  reason: string;
  action: "close" | "skip" | "clarify";
  yesMeaning: "apply" | "keep" | "clarify";
  noMeaning: "apply" | "keep" | "clarify";
  contentKey: string | null;
  questionVersion: number;
  state: "pending" | "asked" | "answered" | "expired" | "closed";
  choice: string | null;
  ownerEventId: string | null;
  claimedAt: number | null;
  askedAt: number | null;
  expiresAt: number | null;
}

export interface ControlLogRecord {
  id: number;
  incidentId: string;
  eventId: string | null;
  inputSeq: number | null;
  ordinal: number;
  action: string;
  targetId: string | null;
  sourceTarget: string | null;
  purpose: string | null;
  effectiveVersion: number;
  result: string;
  reason: string | null;
  createdAt: number;
  forgotten: boolean;
}

export interface ControlAliasRecord {
  fromTarget: string;
  toTarget: string;
  kind: "alias" | "replace" | "slot";
  state: "active" | "revoked";
}

export interface PurposeCheckInput {
  target: string;
  purpose: ControlPurpose | string;
  contentKey?: string;
  now?: number;
  scopeRef?: string;
  bindingEpoch?: string;
}

export interface PurposeDecision {
  allowed: boolean;
  outcome: "applied" | "denied";
  reason: string | null;
  nextCondition: string | null;
  target: string;
  purpose: string;
  contentKey: string | null;
  grant: GrantRecord | null;
  holds: { targetId: string; purpose: string; reason: string; incidentId: string }[];
  restrictions: RestrictionRecord[];
}

export interface ClarificationRequest {
  incidentId: string;
  targetId: string;
  purpose: string;
  questionVersion?: number;
  closing?: boolean;
  materialImpact?: boolean;
  naturalReminder?: boolean;
  expiresAt?: number;
}

export interface QuestionAnswerInput {
  questionId?: string;
  incidentId?: string;
  targetId?: string;
  purpose?: string;
  choice: "yes" | "no" | "ambiguous" | "invalid";
  ownerEventId: string;
  quote: string;
  ownerText?: string;
  contentKey?: string;
  now?: number;
}

export interface OpenQuestionInput {
  incidentId: string;
  eventId: string;
  targetId: string;
  purpose: string;
  action: "close" | "skip" | "clarify";
  yesMeaning?: "apply" | "keep" | "clarify";
  noMeaning?: "apply" | "keep" | "clarify";
  contentKey?: string;
  questionVersion?: number;
  expiresAt?: number;
  reason?: string;
}

export interface RepairTrustedInput {
  eventId: string;
  text: string;
  source: string;
  expectedRevision?: number;
  fingerprint?: string;
}

export interface RepairLostInput {
  eventId: string;
  expectedRevision?: number;
  /** The owner's new explicit message and literal excerpt. */
  ownerEventId: string;
  quote: string;
  ownerText?: string;
  /** The explicit new decision (typically a fresh grant). */
  decision?: GrantInput;
  /** The owner saw the affected scope before deciding. */
  scopeShown: boolean;
  now?: number;
}

export interface ReleaseHoldInput {
  incidentId: string;
  targetId: string;
  purpose: string;
  ownerEventId: string;
  quote: string;
  ownerText?: string;
  scopeShown: boolean;
  now?: number;
}

export interface ControlStatus {
  unverified: { eventId: string; inputSeq: number; failureReason: string | null }[];
  activeHolds: { incidentId: string; targetId: string; purpose: string; reason: string; clarificationClaimed: boolean }[];
  pendingInputs: number;
}
