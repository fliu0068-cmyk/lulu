// Synthetic host + channel harness for W11 E1 tests.
//
// It models the fixed OpenClaw 2026.12.23 `postSessionNotice` behavior that
// matters to C11: when external delivery is enabled the channel call can
// happen BEFORE the transcript append, the return value contains no WeChat
// message id, the host owns a persistent queue, and a connection cut can lose
// the receipt after the irreversible work was done. It also provides fault
// points at enqueue, channel accept, transcript append and receipt return,
// plus a restart that keeps host state. It never opens a socket and never
// touches real WeChat, a phone or personal data.

import type {
  HostInspection, HostPostReceipt, PublicationHost, PublicationHostRequest, PublicationHostSession,
} from "./types.ts";
import type { AttemptRecord } from "../../core/store/index.ts";

export type SyntheticHostFaultPoint = "enqueue" | "channel_accept" | "transcript_append" | "receipt_return";
export type SyntheticHostFaultBehavior = "throw" | "timeout" | "skip" | "reject" | "cut";

export interface SyntheticHostCall {
  readonly attemptId: string;
  readonly idempotencyKey: string;
  readonly deliver: boolean;
  readonly at: number;
}

export interface SyntheticQueueItem {
  readonly queueId: string;
  readonly attemptId: string;
  readonly idempotencyKey: string;
  readonly text: string;
  readonly deliver: boolean;
  state: "enqueued" | "channel_submitted" | "transcript_written" | "done" | "failed";
  readonly enqueuedAt: number;
  channelSubmittedAt: number | null;
  transcriptWrittenAt: number | null;
  completedAt: number | null;
  failure: string | null;
}

export interface SyntheticHostState {
  readonly calls: SyntheticHostCall[];
  readonly queue: SyntheticQueueItem[];
  readonly channelCalls: { readonly attemptId: string; readonly at: number }[];
  readonly channelAccepted: { readonly attemptId: string; readonly at: number; readonly messageId: string | null }[];
  readonly transcripts: { readonly attemptId: string; readonly entryId: string; readonly text: string; readonly at: number }[];
  readonly receipts: { readonly attemptId: string; readonly receipt: HostPostReceipt; readonly at: number }[];
  readonly faults: Partial<Record<SyntheticHostFaultPoint, SyntheticHostFaultBehavior[]>>;
  readonly stageLog: { readonly attemptId: string; readonly stage: string; readonly at: number }[];
  sessionId: string;
  generationRef: string;
  routeRef: string | null;
  /** Opaque host route revision; helps exercise the recovery last-look gate. */
  routeRevision: string | null;
  deliveryApproved: boolean;
  channel: string;
  accountId: string;
  /** A synthetic channel that provides a message id. Fixed OpenClaw does not. */
  messageIds: boolean;
  /** Optional override for a `posted` receipt's delivered flag (injected host behavior). */
  deliveredOverride: boolean | null;
  /** Optional direct channel evidence: a complete accepted segment or a
   * partial (accepted segment 0 + unknown segment 1) receipt. */
  segmentEvidence: "single" | "partial" | null;
  /** Host reports suppression; `delivered` may still be true in that case. */
  suppressed: boolean;
  /** Reconciliation probe visibility: available, unknown (lost receipt), off. */
  probe: "available" | "unknown" | "off";
  restarts: number;
  inspections: number;
  sequence: number;
}

export interface SyntheticHostOptions {
  readonly now?: () => number;
  readonly state?: SyntheticHostState;
  readonly sessionId?: string;
  readonly generationRef?: string;
  readonly routeRef?: string | null;
  readonly routeRevision?: string | null;
  readonly deliveryApproved?: boolean;
  readonly messageIds?: boolean;
  readonly deliveredOverride?: boolean | null;
  readonly segmentEvidence?: SyntheticHostState["segmentEvidence"];
  readonly suppressed?: boolean;
  readonly probe?: SyntheticHostState["probe"];
  readonly channel?: string;
  readonly accountId?: string;
  /** Test hook: called on every `current()` snapshot with the 1-based call number. */
  readonly onCurrent?: (call: number) => void;
}

export function syntheticHostState(options: SyntheticHostOptions = {}): SyntheticHostState {
  return {
    calls: [], queue: [], channelCalls: [], channelAccepted: [], transcripts: [], receipts: [],
    faults: {}, stageLog: [],
    sessionId: options.sessionId ?? "g1",
    generationRef: options.generationRef ?? "gen-1",
    routeRef: options.routeRef === undefined ? "route-weixin-1" : options.routeRef,
    routeRevision: options.routeRevision === undefined ? "rev-1" : options.routeRevision,
    deliveryApproved: options.deliveryApproved ?? true,
    channel: options.channel ?? "openclaw-weixin",
    accountId: options.accountId ?? "bot",
    messageIds: options.messageIds ?? false,
    deliveredOverride: options.deliveredOverride ?? null,
    segmentEvidence: options.segmentEvidence ?? null,
    suppressed: options.suppressed ?? false,
    probe: options.probe ?? "unknown",
    restarts: 0, inspections: 0, sequence: 0,
  };
}

export class SyntheticHost implements PublicationHost {
  readonly state: SyntheticHostState;
  readonly #now: () => number;
  #faults: SyntheticHostState["faults"];
  readonly #onCurrent?: (call: number) => void;
  #currentCalls = 0;

  constructor(options: SyntheticHostOptions = {}) {
    this.state = options.state ?? syntheticHostState(options);
    this.#now = options.now ?? (() => Date.now());
    this.#faults = this.state.faults;
    this.#onCurrent = options.onCurrent;
  }

  /** A fresh host object over the same persistent state (process restart). */
  restart(): SyntheticHost {
    this.state.restarts += 1;
    return new SyntheticHost({ state: this.state, now: this.#now });
  }

  fault(point: SyntheticHostFaultPoint, ...behaviors: SyntheticHostFaultBehavior[]): this {
    const list = this.#faults[point] ?? [];
    list.push(...behaviors);
    this.#faults[point] = list;
    return this;
  }

  #take(point: SyntheticHostFaultPoint): SyntheticHostFaultBehavior | undefined {
    return this.#faults[point]?.shift();
  }

  #log(attemptId: string, stage: string): void {
    this.state.stageLog.push({ attemptId, stage, at: this.#now() });
  }

  setSession(sessionId: string, generationRef?: string): void {
    this.state.sessionId = sessionId;
    this.state.generationRef = generationRef ?? this.state.generationRef;
  }

  setRoute(routeRef: string | null, deliveryApproved = this.state.deliveryApproved): void {
    this.state.routeRef = routeRef;
    this.state.deliveryApproved = deliveryApproved;
  }

  current(_signal: AbortSignal): PublicationHostSession {
    this.#currentCalls += 1;
    this.#onCurrent?.(this.#currentCalls);
    return {
      sessionId: this.state.sessionId,
      generationRef: this.state.generationRef,
      routeRef: this.state.routeRef,
      ...(this.state.routeRevision !== null ? { routeRevision: this.state.routeRevision } : {}),
      deliveryApproved: this.state.deliveryApproved,
      channel: this.state.channel,
      accountId: this.state.accountId,
    };
  }

  post(request: PublicationHostRequest, signal: AbortSignal): HostPostReceipt {
    signal.throwIfAborted();
    const at = this.#now();
    this.state.calls.push({
      attemptId: request.attemptId, idempotencyKey: request.idempotencyKey, deliver: request.deliver, at,
    });
    this.state.sequence += 1;
    const queueId = "q-" + this.state.sequence;

    // Stage 1: enqueue into the host's persistent queue.
    const enqueueFault = this.#take("enqueue");
    this.#log(request.attemptId, "enqueue:" + (enqueueFault ?? "ok"));
    if (enqueueFault === "throw" || enqueueFault === "timeout") throw Error("host_enqueue_" + enqueueFault);
    if (enqueueFault === "reject") return { status: "failed", stage: "delivery", reason: "enqueue_rejected" };
    if (enqueueFault === "skip") return { status: "skipped", reason: "session-changed" };
    const item: SyntheticQueueItem = {
      queueId, attemptId: request.attemptId, idempotencyKey: request.idempotencyKey, text: request.text,
      deliver: request.deliver, state: "enqueued", enqueuedAt: at,
      channelSubmittedAt: null, transcriptWrittenAt: null, completedAt: null, failure: null,
    };
    this.state.queue.push(item);
    const messageId = this.state.messageIds ? "wxmsg-" + queueId : undefined;
    const segments = this.state.segmentEvidence === "single"
      ? [{ seq: 0, state: "accepted" as const, ...(messageId ? { messageId } : {}) }]
      : this.state.segmentEvidence === "partial"
        ? [{ seq: 0, state: "accepted" as const, ...(messageId ? { messageId } : {}) }, { seq: 1, state: "unknown" as const }]
        : undefined;
    let channelAccepted = false;

    // Fixed host with delivery: channel call may happen BEFORE transcript.
    if (request.deliver) {
      const channelFault = this.#take("channel_accept");
      this.#log(request.attemptId, "channel:" + (channelFault ?? "ok"));
      this.state.channelCalls.push({ attemptId: request.attemptId, at });
      item.channelSubmittedAt = at;
      if (channelFault === "reject" || channelFault === "throw" || channelFault === "timeout") {
        item.state = "failed";
        item.failure = "channel_" + channelFault;
        item.completedAt = this.#now();
        return { status: "failed", stage: "delivery", reason: item.failure, queueId };
      }
      item.state = "channel_submitted";
      this.state.channelAccepted.push({ attemptId: request.attemptId, at, messageId: messageId ?? null });
      channelAccepted = true;
      if (channelFault === "cut") {
        // Channel accepted, then the connection was cut before the transcript.
        item.failure = "cut_after_channel";
        throw Error("connection_timeout_after_channel");
      }
    }

    // Stage 3: append the native assistant opening to the transcript.
    const transcriptFault = this.#take("transcript_append");
    this.#log(request.attemptId, "transcript:" + (transcriptFault ?? "ok"));
    if (transcriptFault === "reject" || transcriptFault === "throw" || transcriptFault === "timeout") {
      item.state = "failed";
      item.failure = "transcript_" + transcriptFault;
      item.completedAt = this.#now();
      return {
        status: "failed", stage: "transcript", reason: item.failure, queueId,
        ...(request.deliver && channelAccepted ? { channel: "accepted" as const } : {}),
        ...(request.deliver && channelAccepted && segments ? { segments } : {}),
      };
    }
    this.state.transcripts.push({
      attemptId: request.attemptId, entryId: "entry-" + queueId, text: request.text, at: this.#now(),
    });
    item.transcriptWrittenAt = this.#now();
    item.state = "transcript_written";
    if (transcriptFault === "cut") {
      item.failure = "cut_after_transcript";
      throw Error("connection_timeout_after_transcript");
    }

    // Stage 4: return the receipt to Lulu.
    const receiptFault = this.#take("receipt_return");
    this.#log(request.attemptId, "receipt:" + (receiptFault ?? "ok"));
    item.state = "done";
    item.completedAt = this.#now();
    const deliveredAccepted = request.deliver && channelAccepted;
    const receipt: HostPostReceipt = {
      status: "posted", delivered: this.state.deliveredOverride ?? deliveredAccepted,
      queueId,
      ...(this.state.suppressed ? { suppressed: true, suppressionReason: "synthetic_suppressed" } : {}),
      ...(messageId ? { messageId, serverMessageId: messageId } : {}),
      ...(segments ? { segments } : {}),
    };
    this.state.receipts.push({ attemptId: request.attemptId, receipt, at: this.#now() });
    if (receiptFault === "cut" || receiptFault === "throw" || receiptFault === "timeout") {
      throw Error("connection_timeout_after_submit");
    }
    if (receiptFault === "skip") return { status: "skipped", reason: "session-changed" };
    if (receiptFault === "reject") return { status: "failed", stage: "transcript", reason: "receipt_rejected" };
    return receipt;
  }

  inspect(attempt: AttemptRecord, _signal: AbortSignal): HostInspection | null {
    this.state.inspections += 1;
    if (this.state.probe === "off" || this.state.probe === "unknown") return null;
    const called = this.state.calls.some((entry) => entry.attemptId === attempt.attemptId);
    const item = this.state.queue.find((entry) => entry.attemptId === attempt.attemptId);
    const channelAccepted = this.state.channelAccepted.some((entry) => entry.attemptId === attempt.attemptId);
    const channelSubmitted = this.state.channelCalls.some((entry) => entry.attemptId === attempt.attemptId);
    const transcript = this.state.transcripts.some((entry) => entry.attemptId === attempt.attemptId);
    if (!called && !item) return null;
    const accepted = this.state.channelAccepted.find((entry) => entry.attemptId === attempt.attemptId);
    return {
      hostCall: channelAccepted || transcript ? "posted" : item ? "unknown" : "unknown",
      transcript: transcript ? "written" : item && item.state === "failed" ? "failed" : "unknown",
      channel: channelAccepted ? "accepted" : channelSubmitted ? "submitted" : "unknown",
      delivered: channelAccepted,
      evidenceRef: "synthetic-probe:" + attempt.attemptId,
      ...(item ? { queueId: item.queueId } : {}),
      ...(accepted?.messageId ? { serverMessageId: accepted.messageId } : {}),
    };
  }
}
