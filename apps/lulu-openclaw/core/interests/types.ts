import type { Outcome } from "../store/types.ts";

export type InterestSubject = "owner" | "lulu";
export type InterestStage = "tentative" | "active" | "fading" | "archived";
export type InterestSignal = "explicit" | "practice" | "question" | "mention";
export type FeedbackAxis = "content" | "style" | "timing" | "frequency" | "accuracy";
export type FeedbackValue = "positive" | "negative" | "correction" | "unclear";
export type RelationKind = "synonym" | "parent" | "child" | "sibling";
export type Attribution = "owner" | "clue";
export type PersonalizationMode = "live" | "reset" | "new_binding";

export interface InterestRules {
  /** Opaque rule version recorded with every derived state. */
  version: string;
  /** D02 upper bound for inferred interest/feedback excerpts. */
  evidenceRetentionMs: number;
  /** C07 trial window for weak inferred interests. */
  trialWindowMs: number;
  /** D02 rolling window for raw feedback statistics. */
  feedbackStatWindowMs: number;
  /** Distinct local dates needed before inferred evidence can promote. */
  promotionMinDates: number;
  timeZone: string;
}

export const DEFAULT_INTEREST_RULES: Readonly<InterestRules> = Object.freeze({
  version: "c07@1.0",
  evidenceRetentionMs: 7 * 86_400_000,
  trialWindowMs: 30 * 86_400_000,
  feedbackStatWindowMs: 30 * 86_400_000,
  promotionMinDates: 2,
  timeZone: "Asia/Shanghai",
});

export interface InterestTopicRecord {
  topicId: string;
  subject: InterestSubject;
  label: string;
  origin: string;
  createdAt: number;
  updatedAt: number;
}

export interface InterestRelationRecord {
  id: string;
  subject: InterestSubject;
  fromTopicId: string;
  toTopicId: string;
  kind: RelationKind;
  state: "active" | "revoked";
  sourceRoot: string | null;
  createdAt: number;
  updatedAt: number;
  revokedAt: number | null;
}

export interface InterestView {
  subject: InterestSubject;
  topicId: string;
  label: string;
  origin: string;
  state: InterestStage;
  confirmed: boolean;
  confidence: number;
  supportCount: number;
  supportRootIds: string[];
  supportDates: string[];
  lastIndependentAt: number | null;
  reviewAt: number | null;
  ruleVersion: string;
  aliases: string[];
  version: number;
}

export interface InterestSupportView {
  rootType: string;
  rootId: string;
  rootVersion: string;
  purpose: string;
  factId: string;
  signal: string;
  attribution: Attribution;
  counted: boolean;
  occurredAt: number;
  localDate: string;
  evidenceId: string | null;
  evidenceRevision: number | null;
  evidenceExpiresAt: number;
  statExpiresAt: number;
  delegationId: string | null;
  state: "current" | "expired" | "invalid";
  excerptAvailable: boolean;
  excerpt: string | null;
  excerptReason: string | null;
}

export interface InterestDetailView extends InterestView {
  supports: InterestSupportView[];
}

export interface InterestContributionRecord {
  id: string;
  subject: InterestSubject;
  topicId: string;
  rootType: string;
  rootId: string;
  rootVersion: string;
  purpose: string;
  factId: string;
  /** Structured experience group; null for legacy single-contribution inputs. */
  experienceId: string | null;
  signal: string;
  attribution: Attribution;
  counted: boolean;
  quoteSpan: string | null;
  evidenceId: string | null;
  evidenceRevision: number | null;
  occurredAt: number;
  localDate: string;
  evidenceExpiresAt: number;
  statExpiresAt: number;
  delegationId: string | null;
  ruleVersion: string;
  state: "current" | "expired" | "invalid";
  createdAt: number;
  updatedAt: number;
}

export interface FeedbackContributionRecord {
  id: string;
  subject: InterestSubject;
  targetId: string;
  axis: FeedbackAxis;
  value: FeedbackValue;
  rootType: string;
  rootId: string;
  rootVersion: string;
  purpose: string;
  evidenceId: string | null;
  evidenceRevision: number | null;
  occurredAt: number;
  localDate: string;
  evidenceExpiresAt: number;
  statExpiresAt: number;
  ruleVersion: string;
  state: "current" | "expired" | "invalid";
  createdAt: number;
  updatedAt: number;
}

export interface FeedbackAggregate {
  subject: InterestSubject;
  targetId: string;
  axis: FeedbackAxis;
  value: FeedbackValue;
  count: number;
  rootIds: string[];
  lastAt: number | null;
}

export interface ClueView {
  subject: InterestSubject;
  topicId: string;
  label: string;
  rootId: string;
  signal: string;
  purpose: string;
  occurredAt: number;
  localDate: string;
  evidenceId: string | null;
  evidenceExpiresAt: number;
  statExpiresAt: number;
  excerptAvailable: boolean;
  excerpt: string | null;
}

export interface OwnIdeaRecord {
  ideaId: string;
  subject: "lulu";
  topicId: string | null;
  label: string;
  origin: string;
  novelty: number;
  support: string[];
  state: "active" | "fading" | "archived";
  expiresAt: number;
  version: number;
  materialRefs: readonly OwnIdeaMaterialRef[];
  gaps: readonly string[];
  supportEvidence: readonly OwnIdeaEvidenceRecord[];
  lastProgressAt: number | null;
  reviewAt: number | null;
  nextReviewCondition: string | null;
  catalogId: string | null;
  catalogVersion: string | null;
  entryId: string | null;
  ruleVersion: string;
  createdAt: number;
  updatedAt: number;
}

export interface OwnIdeaInput {
  ideaId?: string;
  label: string;
  origin: string;
  novelty: number;
  support?: readonly string[];
  expiresAt: number;
  materialRefs?: readonly OwnIdeaMaterialRef[];
  gaps?: readonly string[];
  reviewAt?: number;
  nextReviewCondition?: string;
}

export interface OwnIdeaMaterialRef {
  readonly id: string;
  readonly version: string;
}

/** Progress kinds that may extend an own idea's basis. A fresh title, a
 *  repeated delivery or a mere model call is not progress. */
export type OwnIdeaProgressKind = "gap_filled" | "counter_evidence" | "new_question";

export interface OwnIdeaEvidenceInput {
  readonly ideaId: string;
  readonly kind: OwnIdeaProgressKind;
  readonly evidenceId: string;
  readonly evidenceRevision?: number;
  readonly detail?: string;
  readonly occurredAt?: number;
}

export interface OwnIdeaEvidenceRecord {
  readonly id: string;
  readonly ideaId: string;
  readonly kind: OwnIdeaProgressKind;
  readonly evidenceId: string;
  readonly evidenceRevision: number;
  readonly rootType: string;
  readonly rootId: string;
  readonly rootVersion: string;
  readonly purpose: string;
  readonly factId: string;
  readonly signal: string;
  readonly detail: string | null;
  readonly occurredAt: number;
  readonly state: "current" | "invalid";
  readonly current: boolean;
  readonly createdAt: number;
}

export interface OwnIdeaEvidenceResult {
  readonly outcome: Outcome;
  readonly reason: string | null;
  readonly idea: OwnIdeaRecord | null;
  readonly evidence: OwnIdeaEvidenceRecord | null;
}

export interface OwnIdeaRevokeResult {
  readonly outcome: Outcome;
  readonly reason: string | null;
  readonly idea: OwnIdeaRecord | null;
}

/** One entry of a host-approved public research catalog. Entries only carry
 *  public questions/terms and the allowed origins; they never carry owner
 *  messages, permissions or external addresses. */
export interface ApprovedOwnCatalogEntry {
  readonly entryId: string;
  readonly label: string;
  readonly hypothesis?: string;
  readonly claims?: readonly { readonly claimRef: string; readonly text: string }[];
  readonly publicTerms?: readonly string[];
  readonly origins?: readonly string[];
  readonly sourceIds?: readonly string[];
  readonly novelty?: number;
  readonly expiresAt: number;
  readonly reviewAt?: number;
  readonly gaps?: readonly string[];
  readonly nextReviewCondition?: string;
  readonly materialRef?: OwnIdeaMaterialRef;
}

export interface ApprovedOwnCatalogInput {
  readonly catalogId: string;
  readonly version: string;
  readonly approved: true;
  readonly entries: readonly ApprovedOwnCatalogEntry[];
  readonly maxHorizonMs?: number;
}

export interface CatalogIdeaOutcome {
  readonly entryId: string;
  readonly ideaId: string;
  readonly outcome: "applied" | "duplicate" | "invalid" | "stopped" | "expired";
  readonly reason: string | null;
  readonly idea: OwnIdeaRecord | null;
}

export interface CatalogImportResult {
  readonly catalogId: string;
  readonly version: string;
  readonly revision: number;
  readonly outcomes: readonly CatalogIdeaOutcome[];
}

export interface DelegationRecord {
  delegationId: string;
  subject: InterestSubject;
  purpose: string;
  endAt: number;
  state: "active" | "ended" | "revoked";
  revokedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RegisterDelegationInput {
  delegationId: string;
  subject?: InterestSubject;
  purpose?: string;
  endAt: number;
}

export interface RecordDelegatedInterestInput {
  delegationId: string;
  eventId: string;
  text: string;
  label: string;
  signal: InterestSignal;
  quote: string;
}

export interface InterestProposalInput {
  label: string;
  signal: InterestSignal;
  quote: string;
  /** Optional W02-verified experience association. Missing = legacy input. */
  experience?: InterestExperienceInput;
}

export type InterestExperienceMode = "new" | "continue" | "merge" | "split";

export interface InterestExperienceInput {
  readonly mode: InterestExperienceMode;
  /** Candidate experience id supplied by the program for continue/merge/split. */
  readonly ref?: string;
  /** Existing experience to merge/split for an explicit correction. */
  readonly corrects?: string;
}

export interface InterestExperienceCandidate {
  readonly experienceId: string;
  readonly topicId: string;
  readonly label: string;
  readonly basisDate: string;
  readonly state: "current" | "merged";
  readonly mergedInto: string | null;
}

export interface FeedbackProposalInput {
  target: string;
  axis: FeedbackAxis;
  value: FeedbackValue;
  quote: string;
}

export interface ObservationInterestInput {
  incidentId?: string;
  eventId: string;
  text: string;
  interests: readonly InterestProposalInput[];
  feedback: readonly FeedbackProposalInput[];
}

export interface IngestOutcome {
  kind: "interest" | "feedback";
  subject: InterestSubject;
  outcome: Outcome;
  reason: string | null;
  topicId?: string;
  label?: string;
  targetId?: string;
  axis?: FeedbackAxis;
  value?: FeedbackValue;
  signal?: string;
  counted?: boolean;
  attribution?: Attribution;
  contributionId?: string;
  experienceId?: string | null;
  experienceMode?: InterestExperienceMode;
  evidenceId?: string;
  evidenceExpiresAt?: number;
  statExpiresAt?: number;
}

export interface ObservationInterestResult {
  interests: IngestOutcome[];
  feedback: IngestOutcome[];
}

export interface RecallTopic {
  topicId: string;
  subject: InterestSubject;
  label: string;
  relation: "self" | RelationKind;
  viaTopicId: string | null;
  state: InterestStage | null;
  confirmed: boolean;
}

export interface RecallView {
  subject: InterestSubject;
  topicId: string;
  label: string;
  topics: RecallTopic[];
  labels: string[];
}

export interface PersonalizationView {
  mode: PersonalizationMode;
  subject: "owner";
  interests: InterestView[];
  luluGrowth: OwnIdeaRecord[];
  feedback: FeedbackAggregate[];
  /** W06 never returns or creates action authority. */
  authority: null;
  categories: string[];
  generatedAt: number;
}

export interface SweepResult {
  at: number;
  expiredEvidence: number;
  expiredContributions: number;
  expiredFeedback: number;
  archivedIdeas: number;
  endedDelegations: number;
  recalculated: number;
  revision: number;
}

export interface RecalculateResult {
  at: number;
  recalculated: number;
  changed: number;
  revision: number;
}

export interface ResetResult {
  sessionEpoch: string;
  archivedTopics: number;
  invalidatedContributions: number;
  invalidatedFeedback: number;
  revokedDelegations: number;
  revokedGrants: number;
  stoppedSubscriptions: number;
  closedQuestions: number;
  invalidatedContent: number;
  rejectedPendingResults: number;
  revision: number;
}

export interface InterestStatus {
  ruleVersion: string;
  revision: number;
  topics: number;
  ownerInterests: { active: number; tentative: number; fading: number; archived: number; confirmed: number };
  clues: number;
  contributions: number;
  feedback: number;
  ownIdeas: number;
  relations: number;
  delegations: number;
}

export interface ExcerptResult {
  allowed: boolean;
  reason: string | null;
  evidenceId: string;
  purpose: string | null;
  expiresAt: number | null;
  excerpt: string | null;
}
