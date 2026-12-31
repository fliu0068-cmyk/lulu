// W12: owner-only explanation view and redacted diagnostics.
export { ownerQuery } from "./owner.ts";
export type {
  OwnerQueryOptions, OwnerQueryResult, OwnerView, OwnerTargetView, OwnerUsageMeter, OwnerUsageView,
  OwnerAttemptView, OwnerResearchView, OwnerNextStep, OwnerCondition, OwnerFailureView,
} from "./owner.ts";
export { redactedDiagnostics, assertRedacted } from "./diagnostics.ts";
export type { RedactedDiagnostics } from "./diagnostics.ts";
export {
  classifyFailure, registerFailure, failureRecord, failureNotices, recoverFailure, planFailureRetry,
  authorizeFailureRetry, claimFailureNotice, confirmFailureNotice, releaseFailureNotice,
} from "./failure.ts";
export type {
  FailureClassification, FailureRecord, RegisterFailureInput, RegisterFailureResult, RetryPlan,
  NoticeEntry, NoticeClaimResult, FailureUrgency, DeadlineRisk, FailureNoticeState, FailureHandoff,
} from "./failure.ts";
export {
  lostOriginalScope, lostOriginalImpact, repairTrustedOriginalFromSnapshot, disposeLostOriginal,
} from "./lost-original.ts";
export type {
  LostOriginalScope, LostOriginalScopeResult, LostOriginalGrant, LostOriginalSubscription, LostOriginalHold,
  LostOriginalDisposition, DisposeLostOriginalInput, RepairTrustedFromSnapshotInput, LostOriginalCoreResult,
} from "./lost-original.ts";
export {
  channelStatusQuery, notificationDedupeQuery, CHANNEL_STATUS_SCHEMA, NOTIFICATION_DEDUPE_SCHEMA,
  DEFAULT_CHANNEL_FRESHNESS_MS,
} from "./channel.ts";
export type {
  ChannelStatusOptions, ChannelStatusSnapshot, ChannelReadinessView, ChannelDecisionView,
  ChannelDeliveryView, NotificationDedupe, NotificationDedupeGroup, NotificationDedupeVersion,
} from "./channel.ts";
