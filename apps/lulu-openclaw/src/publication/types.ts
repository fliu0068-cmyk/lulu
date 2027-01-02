// Layer-10 W11: unique publication, layered receipts and cross-end references
// (C11). Everything here is explicit opt-in. The preview `Initiative` publish
// path and the plugin defaults are unchanged.

import type { BudgetConfig } from "../../core/budget/index.ts";
import type { ControlBook } from "../../core/controls/index.ts";
import type {
  OpeningBook, OpeningFeedbackInput, OpeningFeedbackOutcome, OpeningInvitationOutcome, OpeningProposal,
  OpeningReadRef, OpeningTimingInput,
} from "../../core/openings/index.ts";
import type { AttemptRecord, LayerStore } from "../../core/store/index.ts";
import type { Model } from "../model.ts";
import type { SourceRecord, SourceRecheckResult } from "../sources/index.ts";

export type { AttemptRecord, OpeningProposal, OpeningReadRef, OpeningTimingInput };

/** The W10 methods W11 is allowed to use. W10 stays the competition owner. */
export type PublicationOpenings = Pick<
  OpeningBook,
  "proposal" | "proposals" | "candidates" | "checkVerification" | "recordAttempt" | "withdrawProposal"
  | "checkPreCallTiming" | "sweepExpired" | "observeInvitation" | "recordFeedback" | "feedback" | "timing"
>;

export interface PublicationRecheckRequest {
  readonly known: SourceRecord;
  readonly roundId: string;
  readonly requiredQuotes: readonly string[];
  readonly target: string;
  readonly contentKey: string;
}

/** W07 authoritative re-read (usually `prePublicationRecheck(runtime)`). */
export type PublicationRecheck = (
  request: PublicationRecheckRequest, signal: AbortSignal,
) => Promise<SourceRecheckResult>;

export type HostPostReceipt =
  | { readonly status: "skipped"; readonly reason?: string }
  | { readonly status: "posted"; readonly delivered?: boolean; readonly messageId?: string }
  | { readonly status: "failed"; readonly stage: "transcript" | "delivery"; readonly reason?: string };

export interface PublicationHostRequest {
  readonly attemptId: string;
  readonly idempotencyKey: string;
  readonly text: string;
  readonly notice: {
    readonly type: string;
    readonly text: string;
    readonly data: Record<string, unknown>;
  };
  /** True only when external channel delivery was separately proven. */
  readonly deliver: boolean;
  readonly routeRef: string | null;
  readonly generationRef: string | null;
  readonly sessionId: string | null;
  readonly contentEventId: string;
  readonly effectiveVersion: string;
  readonly origin: string;
  readonly target: string;
}

export interface PublicationHostSession {
  /** Opaque host generation reference; equality is the only comparison. */
  readonly generationRef: string;
  readonly sessionId: string;
  /** Approved external route reference, or null when no route is proven. */
  readonly routeRef: string | null;
  readonly deliveryApproved: boolean;
  /** Verified channel/account identity used to scope platform id mappings. */
  readonly channel?: string;
  readonly accountId?: string;
}

export interface HostInspection {
  readonly hostCall?: "posted" | "failed" | "skipped" | "unknown";
  readonly transcript?: "written" | "failed" | "skipped" | "unknown";
  readonly channel?: "submitted" | "accepted" | "failed" | "unknown" | "not_requested";
  readonly delivered?: boolean;
  readonly evidenceRef?: string;
}

/** Injected host port. `post` is called at most once per claimed attempt. */
export interface PublicationHost {
  /** Current host session/generation/route. Null means unknown, never idle. */
  current(signal: AbortSignal): Promise<PublicationHostSession | null> | PublicationHostSession | null;
  /** One irreversible host publication call (OpenClaw `postSessionNotice`). */
  post(request: PublicationHostRequest, signal: AbortSignal): Promise<HostPostReceipt> | HostPostReceipt;
  /** Optional trusted probe used only for reconciliation; never resubmits. */
  inspect?(attempt: AttemptRecord, signal: AbortSignal): Promise<HostInspection | null> | HostInspection | null;
}

export interface PublicationOptions {
  readonly store: LayerStore;
  readonly now?: () => number;
  readonly openings: PublicationOpenings;
  readonly controls: Pick<ControlBook, "evaluate">;
  readonly host: PublicationHost;
  /** Existing host model port used for the one independent review call. */
  readonly model: Model;
  /** W07 re-read hook. Required when the candidate has required reads. */
  readonly recheck?: PublicationRecheck;
  /** Resolve the known W07 record for each candidate read reference. */
  readonly resolveSource?: (read: OpeningReadRef) => SourceRecord | null | undefined;
  /**
   * Optional W08 revalidation hook. Defaults to applying the fresh record to
   * `research_document` rows in the same store (claim/finding/evidence
   * recomputation). Never called for an unchanged recheck.
   */
  readonly revalidateSource?: (record: SourceRecord, previous: SourceRecord) => void;
  /** Optional quotes that must remain locatable in each re-read original. */
  readonly requiredQuotes?: (
    proposal: OpeningProposal, reads: readonly OpeningReadRef[],
  ) => Readonly<Record<string, readonly string[]>>;
  /**
   * Fresh host-verified attention/timing port. It is read before verification
   * and again after the independent review and immediately before the
   * irreversible host call. Absent or failing => publication fails closed.
   * A caller-supplied `publish({ timing })` snapshot is only the initial
   * pre-check and is never reused for the post-review gates.
   */
  readonly timing?: (signal?: AbortSignal) => OpeningTimingInput | Promise<OpeningTimingInput>;
  readonly budget?: BudgetConfig;
  /** External delivery is closed unless explicitly enabled for a proven host. */
  readonly externalDelivery?: "closed" | "enabled";
  readonly timeZone?: string;
  readonly referenceTtlMs?: number;
  /** Owner identity for trusted inbound reference checks. */
  readonly owner?: { readonly senderId?: string; readonly channel?: string; readonly accountId?: string };
  /** Optional W03/W06/W09 attribution hook; called at most once per correction. */
  readonly onCorrection?: (input: PublicationCorrectionRecord) => void | Promise<void>;
}

export type PublicationOutcome =
  | "published" | "skipped" | "failed" | "unknown" | "cancelled_before_call"
  | "discarded" | "blocked" | "duplicate";

export interface AttemptLayers {
  readonly hostCall: string;
  readonly transcript: string;
  readonly channel: string;
  readonly phone: string;
  readonly attribution: string;
}

export interface PublicationResult {
  readonly outcome: PublicationOutcome;
  readonly reason: string | null;
  readonly proposalId: string;
  readonly attemptId: string | null;
  readonly attempt: AttemptRecord | null;
  readonly receipt: HostPostReceipt | null;
  readonly layers: AttemptLayers | null;
  /** Number of host publication calls made by this operation (0 or 1). */
  readonly hostCalls: number;
  /** Number of W07 re-reads performed. */
  readonly reads: number;
  /** Number of independent opening_model review calls performed. */
  readonly verifyModelCalls: number;
  readonly externalRequested: boolean;
  readonly delivered: boolean;
  readonly externalSubmitted: boolean;
  /** True when external delivery was requested but not proven; opening stayed in the main session. */
  readonly externalFallback: boolean;
}

export interface PublicationPublishInput {
  readonly signal?: AbortSignal;
  /** Initial pre-check snapshot only; fresh timing always comes from the `timing` port. */
  readonly timing?: OpeningTimingInput;
  /** Ask for external delivery; still requires proven route and enabled policy. */
  readonly external?: boolean;
}

export interface PublicationEvidenceInput {
  readonly attemptId: string;
  readonly trusted: boolean;
  readonly evidenceRef?: string;
  readonly source?: "host_receipt" | "host_probe" | "channel_evidence" | "phone_evidence" | "late_receipt";
  readonly hostCall?: "posted" | "failed" | "skipped" | "unknown";
  readonly transcript?: "written" | "failed" | "skipped" | "unknown";
  readonly channel?: "submitted" | "accepted" | "failed" | "unknown" | "not_requested";
  readonly delivered?: boolean;
  /** Only explicit trusted phone evidence may advance this layer. */
  readonly phone?: "confirmed" | "not_confirmed";
  readonly attribution?: "none" | "exact" | "unmapped" | "unknown";
  readonly at?: number;
}

export interface PublicationEvidenceResult {
  readonly outcome: "applied" | "duplicate" | "denied" | "invalid";
  readonly reason: string | null;
  readonly attempt: AttemptRecord | null;
}

export interface PublicationReconcileResult {
  readonly inspected: number;
  readonly advanced: number;
  readonly unknown: number;
  readonly attempts: readonly AttemptRecord[];
}

export type ReferenceProvenance = "host_notice" | "host_transcript" | "verified_channel" | "explicit_pointer";

export interface ReferenceRecord {
  readonly referenceId: string;
  readonly attemptId: string;
  readonly contentEventId: string;
  readonly effectiveVersion: string;
  readonly platformMessageId: string;
  readonly channel: string | null;
  readonly accountId: string | null;
  readonly senderRef: string | null;
  readonly provenance: ReferenceProvenance;
  readonly trusted: boolean;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
}

export interface RecordReferenceInput {
  readonly attemptId: string;
  /** Opaque platform id. Numbers are refused: no lossy numeric conversion. */
  readonly platformMessageId: unknown;
  readonly channel?: string;
  readonly accountId?: string;
  /** Recorded sender of the opening message when the host provides one. */
  readonly senderRef?: string;
  readonly provenance: Exclude<ReferenceProvenance, "explicit_pointer">;
  readonly trusted: boolean;
  readonly expiresAt?: number;
}

export interface ReferenceRecordResult {
  readonly outcome: "applied" | "duplicate" | "denied" | "invalid";
  readonly reason: string | null;
  readonly reference: ReferenceRecord | null;
}

/** Trusted inbound reference metadata. The caller authenticates the sender. */
export interface ResolveReferenceInput {
  /** Quoted/replied platform message id exactly as the host supplied it. */
  readonly quotedMessageId?: unknown;
  /** Quoted message sender id when the host supplies it. */
  readonly quotedSenderId?: unknown;
  /** Independent explicit pointer from a trusted client (not text matching). */
  readonly explicitAttemptId?: unknown;
  readonly explicitMessageId?: unknown;
  readonly source?: "pet" | "weixin";
  /** Inbound sender as authenticated by the host. */
  readonly senderId?: string;
  readonly channel?: string;
  readonly accountId?: string;
}

export type ReferenceTier = "exact" | "unmapped" | "none";

export interface ReferenceResolution {
  readonly tier: ReferenceTier;
  /** True for exact and none: ordinary chat may always continue. */
  readonly naturalReply: boolean;
  readonly reason: string;
  readonly attemptId: string | null;
  readonly contentEventId: string | null;
  readonly effectiveVersion: string | null;
  readonly referenceId: string | null;
  readonly matchedBy: "message-id" | "explicit-attempt" | "explicit-message" | null;
  /** True only when a trusted mapping or explicit pointer proves the exact opening. */
  readonly attributable: boolean;
}

export type CorrectionKind = "content" | "timing" | "acceptance";

export interface RecordCorrectionInput {
  readonly rootId: string;
  readonly kind: CorrectionKind;
  readonly value: string;
  readonly timingWindow?: "morning" | "afternoon" | "evening" | "night";
  readonly taskId?: string;
  /** Trusted inbound metadata used to prove which original opening is meant. */
  readonly reference?: ResolveReferenceInput;
  /** Direct explicit pointer from a trusted host (independent of text similarity). */
  readonly attemptId?: string;
  readonly explicitPointer?: boolean;
  readonly at?: number;
}

export interface PublicationCorrectionRecord {
  readonly correctionId: string;
  readonly attemptId: string;
  readonly rootId: string;
  readonly kind: CorrectionKind;
  readonly value: string;
  readonly applied: boolean;
  readonly at: number;
}

export interface RecordCorrectionResult {
  readonly outcome: "applied" | "duplicate" | "denied" | "invalid";
  readonly reason: string | null;
  readonly correction: PublicationCorrectionRecord | null;
  readonly feedback: OpeningFeedbackOutcome | null;
}

export interface PublicationReceiptRecord {
  readonly id: number;
  readonly attemptId: string;
  readonly layer: string;
  readonly value: string;
  readonly source: string;
  readonly evidenceRef: string | null;
  readonly trusted: boolean;
  readonly at: number;
}

export interface PublicationReferenceRevokeResult {
  readonly outcome: "applied" | "denied" | "invalid";
  readonly reason: string | null;
  readonly revoked: number;
}

export interface PublicationStatus {
  readonly ruleVersion: string;
  readonly schemaVersion: number;
  readonly attempts: number;
  readonly unknownAttempts: number;
  readonly references: number;
  readonly corrections: number;
  readonly receipts: number;
}

export type { OpeningFeedbackInput, OpeningInvitationOutcome };
