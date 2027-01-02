// Layer-10 W03: purpose, control, hold and clarification vocabulary.
//
// W03 owns the *meaning* of verified owner controls. W01 owns durable
// evidence/revocation and W02 owns admission/observation. A proposal here has
// already passed the owner-literal and catalog checks; this module still
// refuses anything it cannot bound to an explicit target, purpose and
// lifetime.
import type { LayerTx } from "../store/index.ts";

export const CONTROL_PURPOSES = ["opening", "research", "learning", "reflection", "all"] as const;
export type ControlPurpose = (typeof CONTROL_PURPOSES)[number];

/** Explicit reminders are deliberately outside this purpose matrix. */
export const REMINDER_PURPOSE = "reminder";

export const CONTROL_KINDS = [
  "watch", "followup", "correct", "pause", "stop", "forget", "resume", "skip_once",
] as const;
export type ControlKind = (typeof CONTROL_KINDS)[number];

/** C02 `delegate` purposes. A delegation is never valid for learning/reflection/all. */
export const DELEGATION_PURPOSES = ["research", "opening"] as const;
export type DelegationPurpose = (typeof DELEGATION_PURPOSES)[number];

export type DelegationTermKind = "fixed" | "until_cancelled" | "legacy";
export type DelegationTermSource = "explicit" | "default_short" | "until_cancelled" | "legacy";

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
  /** C02 v2 `requests` delegated to W03 in the same observation transaction. */
  delegations?: readonly DelegationInput[];
  /** `answer` requests handled with the same current-question checks as answerQuestion. */
  answers?: readonly QuestionAnswerInput[];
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
  /** W03→W12 write-ahead hook: called inside the forget transaction with the
   *  resolved scope before the commit can make the forget visible. Throwing
   *  aborts the whole observation commit. */
  beforeForgetCommit?: (forget: {
    readonly target: string; readonly purpose: string;
    readonly revokedRootIds: readonly string[]; readonly forgetTargets: readonly string[];
  }) => void;
}

export interface AppliedControlRecord {
  kind: string;
  target: string | null;
  purpose: string | null;
  result: "applied" | "duplicate" | "denied" | "held" | "stale" | "invalid" | "unavailable";
  reason: string | null;
  effectiveVersion?: number;
  decisionId?: string;
  registrationId?: string | null;
  termKind?: string;
  expiresAt?: number | null;
  nextReviewAt?: number | null;
  affected?: AffectedScopeCounts;
  /** For an applied forget: W01 evidence roots revoked wholesale at commit. */
  revokedRootIds?: readonly string[];
  /** For an applied forget: expanded targets actually removed by W03. */
  forgetTargets?: readonly string[];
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
  termKind: DelegationTermKind;
  termSource: DelegationTermSource;
  nextReviewAt: number | null;
  reviewIntervalMs: number | null;
  basis: string | null;
  decisionId: string | null;
}

/** C02/C03 `delegate`: verified owner-literal request for one purpose and term. */
export interface DelegationInput {
  kind?: "delegate";
  /** Catalog target id or an event-local slot listed in `catalog.newSlots`. */
  target: string;
  purpose: DelegationPurpose | string;
  /** Owner-literal, unique quote carrying the direct request. */
  quote: string;
  /** fixed|explicit, short|default_short, until_cancelled|ongoing, unclear or missing. */
  term: string;
  new_label?: string;
  /** Required for an explicit/fixed term; must be an owner-literal phrase. */
  time_quote?: string;
  /** Optional owner-literal source phrase; never expires or authorizes by itself. */
  source_quote?: string;
  /** For until_cancelled: owner-literal ongoing basis (runtime finds the marker if omitted). */
  basis?: string;
  /** Trusted scheduling policy input; only affects the independent review date. */
  review_interval_ms?: number;
  planRevision?: string;
  /** Set false by W02 when the scope has no public-research allowance. */
  policyAllowed?: boolean;
  /** Set false when the source was not verified as the owner's direct message. */
  evidenceTrusted?: boolean;
  eventId?: string;
  incidentId?: string;
  catalog?: ControlCatalog;
  text?: string;
  scopeRef?: string;
  bindingEpoch?: string;
}

export interface AffectedScopeCounts {
  grants: number;
  subscriptions: number;
  registrations: number;
}

export interface DelegationDecisionRecord {
  decisionId: string;
  decisionKey: string;
  eventId: string;
  incidentId: string | null;
  targetId: string;
  purpose: string;
  action: string;
  termKind: string | null;
  termSource: string | null;
  expiresAt: number | null;
  nextReviewAt: number | null;
  basis: string | null;
  timeQuote: string | null;
  sourceQuote: string | null;
  quoteSpan: string | null;
  meaningFingerprint: string;
  result: string;
  reason: string | null;
  grantId: string | null;
  grantRevision: number | null;
  registrationId: string | null;
  receivedAt: number;
  effectiveVersion: number;
  createdAt: number;
  updatedAt: number;
}

export type RegistrationState =
  | "pending" | "claimed" | "registered" | "blocked" | "failed" | "withdrawn" | "expired";

/** C03/C04 research registration todo. References only; never raw conversation. */
export interface RegistrationRecord {
  registrationId: string;
  registrationKey: string;
  scopeRef: string;
  bindingEpoch: string;
  decisionId: string;
  targetId: string;
  purpose: string;
  grantRevision: number;
  policyRevision: number;
  planRevision: string;
  questionId: string | null;
  state: RegistrationState;
  claimEpoch: number;
  claimedBy: string | null;
  claimExpiresAt: number | null;
  nextDue: number;
  attempts: number;
  reason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RegistrationClaimInput {
  registrationId?: string;
  target?: string;
  holder?: string;
  now?: number;
  claimTtlMs?: number;
}

export interface RegistrationClaimResult {
  outcome: "claimed" | "blocked" | "not_found" | "denied" | "invalid";
  reason: string | null;
  registration: RegistrationRecord | null;
}

export interface RegistrationSettleInput {
  registrationId: string;
  claimEpoch: number;
  state: "registered" | "failed" | "blocked" | "withdrawn" | "expired";
  questionId?: string;
  planRevision?: string;
  reason?: string;
  nextDue?: number;
  now?: number;
}

export interface RegistrationResult {
  outcome: "settled" | "duplicate" | "denied" | "invalid";
  reason: string | null;
  registration: RegistrationRecord | null;
}

export interface RegistrationRequeueInput {
  registrationId: string;
  claimEpoch: number;
  nextDue?: number;
  reason?: string;
  now?: number;
}

export interface RegistrationConsumeInput {
  registrationId?: string;
  target?: string;
  holder?: string;
  now?: number;
  claimTtlMs?: number;
  /**
   * Runs inside the same W01 transaction as claim/settle. Returning `ok:false`
   * settles the registration as failed; throwing rolls the whole transaction
   * (including the claim) back.
   */
  register: (tx: LayerTx, registration: RegistrationRecord) => {
    ok: boolean;
    questionId?: string;
    planRevision?: string;
    reason?: string;
    nextDue?: number;
  };
}

export interface RegistrationConsumeResult {
  outcome: "registered" | "blocked" | "failed" | "denied" | "not_found" | "invalid";
  reason: string | null;
  registration: RegistrationRecord | null;
  registerResult?: { ok: boolean; questionId?: string; planRevision?: string; reason?: string; nextDue?: number };
}

export interface DelegationReviewInput {
  target: string;
  purpose: string;
  action: "continue" | "downgrade";
  review_interval_ms?: number;
  reason?: string;
  now?: number;
}

export interface LostOriginalScopeRequest {
  eventId: string;
  expectedRevision?: number;
  /** Explicit affected targets supplied from the trusted partial observation. */
  targets?: string[];
  purposes?: string[];
  now?: number;
}

export interface LostOriginalScopePreview {
  ok: boolean;
  reason: string | null;
  eventId: string | null;
  revision: number | null;
  targets: string[];
  purposes: string[];
  wholeStore: boolean;
  grants: GrantRecord[];
  subscriptions: SubscriptionRecord[];
  registrationIds: string[];
  counts: AffectedScopeCounts;
  scopeVersion: string;
}

export interface RepairLostScopedInput extends LostOriginalScopeRequest {
  /** Must equal the preview's scopeVersion; a changed scope must be re-shown. */
  scopeVersion: string;
  ownerEventId: string;
  quote: string;
  ownerText?: string;
  scopeShown: boolean;
  decision?: GrantInput;
  now?: number;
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
  /** Current version of the question this button/reply was rendered for. */
  expectedVersion?: number;
  scopeRef?: string;
  bindingEpoch?: string;
  /** Input order of the owner's answer event; older than a newer decision is stale. */
  inputSeq?: number;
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
