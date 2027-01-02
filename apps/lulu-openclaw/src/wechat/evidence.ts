// Lulu-side WeChat evidence rules (synthetic E1/E2 only).
//
// The locked OpenClaw 2026.12.23 `postSessionNotice` returns only
// `{status, delivered}`. Tencent 2.4.10's channel outbound returns only the
// client id. These helpers never upgrade a host boolean, client id, text or
// timestamp into channel acceptance, phone receipt or client visibility.
// Every unknown is explicit.

export type EvidenceBasis = "host" | "direct" | "derived" | "unknown";

export type Evidence<T> = {
  value: T | null;
  basis: EvidenceBasis;
  reason?: string;
};

export type HostReceipt = {
  status: "posted" | "failed" | "skipped";
  delivered?: boolean;
  stage?: "delivery" | "transcript";
  reason?: string;
  error?: string;
};

export type ChannelSegment = {
  index: number;
  platformMessageId: string | null;
};

export type DirectChannelEvidence = {
  attemptId: string;
  called: "yes" | "no";
  error?: { code?: string; message?: string; beforeTransport?: boolean };
  result?: {
    channel?: string;
    messageId?: string | null;
    serverMessageId?: string | null;
    receipt?: {
      primaryPlatformMessageId?: string | null;
      platformMessageIds?: string[];
      parts?: Array<{ index?: number; platformMessageId?: string | null; kind?: string }>;
    };
    suppressed?: boolean;
    suppression?: string;
  };
  hostPart?: { index: number; count: number };
  upstreamDropped?: { serverMessageId?: boolean; platformParts?: boolean };
};

export type ChannelEvidence = {
  called: Evidence<"yes" | "no">;
  accepted: Evidence<"yes" | "no" | "partial">;
  suppressed: Evidence<boolean>;
  receipt: Evidence<"complete" | "partial">;
  clientId: Evidence<string>;
  serverMessageId: Evidence<string>;
  segments: Evidence<ChannelSegment[]>;
  hostSegment: Evidence<{ index: number; count: number }>;
};

export type AttemptEvidence = {
  attemptId: string;
  host: {
    status: HostReceipt["status"];
    delivered: Evidence<boolean>;
    transcript: Evidence<"written" | "failed">;
    stage: HostReceipt["stage"] | null;
    reason: string | null;
    error: string | null;
  };
  route: {
    requested: boolean;
    channel: string | null;
    to: string | null;
    accountId: string | null;
    // The host channel context has a deliveryQueueId key with no value; the
    // attempt key is Lulu's own and is not proof of a host queue id.
    deliveryQueueId: Evidence<string>;
  };
  channel: ChannelEvidence;
  phone: Evidence<"received">;
  visibility: Evidence<"shown" | "not_shown">;
  attribution: Evidence<string>;
  unanswered: { counted: boolean; reason: string };
};

export type HostRequestFacts = {
  attemptId: string;
  deliverRequested: boolean;
  channel: string | null;
  to: string | null;
  accountId: string | null;
  idempotencyKey: string | null;
};

function unknown<T>(reason: string): Evidence<T> {
  return { value: null, basis: "unknown", reason };
}

function direct<T>(value: T, reason?: string): Evidence<T> {
  return reason === undefined ? { value, basis: "direct" } : { value, basis: "direct", reason };
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function partsOf(result: NonNullable<DirectChannelEvidence["result"]>): ChannelSegment[] | null {
  const parts = result.receipt?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return null;
  return parts.map((part, index) => ({
    index: Number.isInteger(part.index) ? Number(part.index) : index,
    platformMessageId: nonEmpty(part.platformMessageId) ? part.platformMessageId : null,
  }));
}

function serverIdsOf(result: NonNullable<DirectChannelEvidence["result"]>): string[] {
  const ids = new Set<string>();
  if (nonEmpty(result.serverMessageId)) ids.add(result.serverMessageId);
  if (nonEmpty(result.receipt?.primaryPlatformMessageId)) ids.add(result.receipt.primaryPlatformMessageId);
  for (const id of result.receipt?.platformMessageIds ?? []) if (nonEmpty(id)) ids.add(id);
  for (const part of partsOf(result) ?? []) if (part.platformMessageId) ids.add(part.platformMessageId);
  return [...ids];
}

export function evidenceFromHostReceipt(
  request: HostRequestFacts,
  receipt: HostReceipt,
  channel?: DirectChannelEvidence,
): AttemptEvidence {
  const directMatch = channel !== undefined && channel.attemptId === request.attemptId;

  const delivered: Evidence<boolean> = typeof receipt.delivered === "boolean"
    ? { value: receipt.delivered, basis: "host", reason: "host-routing-signal-only" }
    : unknown<boolean>("host-receipt-has-no-delivered-field");
  const transcript: Evidence<"written" | "failed"> = receipt.status === "posted"
    ? { value: "written", basis: "host", reason: "host-posted-transcript-write" }
    : receipt.status === "failed" && receipt.stage === "transcript"
      ? { value: "failed", basis: "host", reason: "host-reported-transcript-stage-failure" }
      : unknown<"written" | "failed">("host-receipt-does-not-prove-transcript-outcome");

  let called: Evidence<"yes" | "no">;
  if (directMatch && channel) {
    called = direct(channel.called, channel.called === "yes" ? "channel-adapter-invoked" : "channel-adapter-not-invoked");
  } else if (!request.deliverRequested) {
    called = { value: "no", basis: "host", reason: "deliver-not-requested" };
  } else {
    called = unknown<"yes" | "no">("host-receipt-has-no-channel-call-evidence");
  }

  const result = directMatch ? channel?.result : undefined;
  const upstreamDropped = directMatch ? channel?.upstreamDropped : undefined;
  let accepted: Evidence<"yes" | "no" | "partial">;
  let suppressed: Evidence<boolean>;
  let receiptState: Evidence<"complete" | "partial">;
  let clientId: Evidence<string>;
  let serverMessageId: Evidence<string>;
  let segments: Evidence<ChannelSegment[]>;

  if (!directMatch) {
    accepted = unknown<"yes" | "no" | "partial">("no-direct-channel-evidence");
    suppressed = unknown<boolean>("no-direct-channel-evidence");
    receiptState = unknown<"complete" | "partial">("no-direct-channel-evidence");
    clientId = unknown<string>("no-direct-channel-evidence");
    serverMessageId = unknown<string>("no-direct-channel-evidence");
    segments = unknown<ChannelSegment[]>("no-direct-channel-evidence");
  } else if (channel?.called === "no") {
    accepted = direct("no", "channel-adapter-not-called-before-transport");
    suppressed = unknown<boolean>("channel-adapter-not-called");
    receiptState = unknown<"complete" | "partial">("channel-adapter-not-called");
    clientId = unknown<string>("channel-adapter-not-called");
    serverMessageId = unknown<string>("channel-adapter-not-called");
    segments = unknown<ChannelSegment[]>("channel-adapter-not-called");
  } else if (channel?.error && result === undefined) {
    // The adapter was invoked but no result is available. A thrown transport
    // error can be ambiguous (the transport may have received the request).
    accepted = unknown<"yes" | "no" | "partial">("channel-result-unavailable");
    suppressed = unknown<boolean>("channel-result-unavailable");
    receiptState = unknown<"complete" | "partial">("channel-result-unavailable");
    clientId = unknown<string>("channel-result-unavailable");
    serverMessageId = unknown<string>("channel-result-unavailable");
    segments = unknown<ChannelSegment[]>("channel-result-unavailable");
  } else if (result === undefined) {
    accepted = unknown<"yes" | "no" | "partial">("channel-result-missing");
    suppressed = unknown<boolean>("channel-result-missing");
    receiptState = unknown<"complete" | "partial">("channel-result-missing");
    clientId = unknown<string>("channel-result-missing");
    serverMessageId = unknown<string>("channel-result-missing");
    segments = unknown<ChannelSegment[]>("channel-result-missing");
  } else {
    const suppressedValue = typeof result.suppressed === "boolean"
      ? result.suppressed
      : nonEmpty(result.suppression) ? true : undefined;
    suppressed = suppressedValue === undefined
      ? unknown<boolean>("channel-result-has-no-suppression-flag")
      : direct(suppressedValue, suppressedValue ? "channel-reported-suppression" : "channel-reported-not-suppressed");

    const parts = partsOf(result);
    const serverIds = serverIdsOf(result);
    if (suppressedValue === true) {
      accepted = direct("no", "channel-reported-suppression");
    } else if (parts) {
      const missing = parts.filter((part) => part.platformMessageId === null);
      accepted = missing.length === 0
        ? direct("yes", "every-returned-segment-has-a-server-id")
        : missing.length === parts.length
          ? unknown<"yes" | "no" | "partial">("segments-have-no-server-id")
          : direct("partial", "some-returned-segments-have-a-server-id");
    } else if (serverIds.length > 0) {
      accepted = direct("yes", "server-message-id-returned");
    } else {
      accepted = unknown<"yes" | "no" | "partial">(
        nonEmpty(result.messageId) ? "client-id-is-not-server-receipt" : "no-delivery-identity");
    }

    if (parts) {
      const missing = parts.filter((part) => part.platformMessageId === null);
      receiptState = missing.length === 0 ? direct("complete", "all-returned-parts-have-ids")
        : missing.length === parts.length ? unknown<"complete" | "partial">("no-part-has-a-server-id")
          : direct("partial", "some-returned-parts-lack-an-id");
      segments = direct(parts, missing.length > 0 ? "missing-part-ids-stay-null" : undefined);
    } else {
      receiptState = unknown<"complete" | "partial">(
        upstreamDropped?.platformParts ? "upstream-dropped-platform-parts" : "channel-returned-no-part-receipt");
      segments = unknown<ChannelSegment[]>(
        upstreamDropped?.platformParts ? "upstream-dropped-platform-parts"
          : channel?.hostPart ? "only-host-part-counter-available" : "channel-returned-no-segments");
    }

    clientId = nonEmpty(result.messageId)
      ? direct(result.messageId, "client-id-only-opaque")
      : unknown<string>("channel-returned-no-client-id");
    serverMessageId = serverIds.length === 1
      ? direct(serverIds[0]!, "server-message-id-returned")
      : serverIds.length > 1
        ? unknown<string>("multiple-server-ids-conflict-unattributed")
        : unknown<string>(upstreamDropped?.serverMessageId
          ? "upstream-dropped-server-message-id" : "channel-returned-no-server-message-id");
  }

  const hostSegment: Evidence<{ index: number; count: number }> = directMatch && channel?.hostPart
    ? direct(channel.hostPart, "host-channel-context-part-counter")
    : unknown<{ index: number; count: number }>("no-host-part-counter");

  const unanswered = countUnanswered({
    visibility: unknown<"shown" | "not_shown">("no-display-evidence"),
    windowClosed: false,
    ownerBusy: false,
    validReply: false,
  });

  return {
    attemptId: request.attemptId,
    host: {
      status: receipt.status,
      delivered,
      transcript,
      stage: receipt.stage ?? null,
      reason: receipt.reason ?? null,
      error: receipt.error ?? null,
    },
    route: {
      requested: request.deliverRequested,
      channel: request.channel,
      to: request.to,
      accountId: request.accountId,
      deliveryQueueId: unknown<string>("host-channel-context-lacks-queue-id-value"),
    },
    channel: {
      called,
      accepted,
      suppressed,
      receipt: receiptState,
      clientId,
      serverMessageId,
      segments,
      hostSegment,
    },
    phone: unknown<"received">("no-phone-evidence"),
    visibility: unknown<"shown" | "not_shown">("no-display-evidence"),
    attribution: unknown<string>("requires-exact-attempt-and-segment-id-mapping"),
    unanswered,
  };
}

export function countUnanswered(input: {
  visibility: Evidence<"shown" | "not_shown">;
  windowClosed: boolean;
  ownerBusy: boolean;
  validReply: boolean;
}): { counted: boolean; reason: string } {
  if (input.visibility.value !== "shown" || input.visibility.basis !== "direct") {
    return { counted: false, reason: "no-reliable-display-evidence" };
  }
  if (input.validReply) return { counted: false, reason: "valid-reply-replaces-unanswered" };
  if (input.ownerBusy) return { counted: false, reason: "owner-busy-or-unavailable" };
  if (!input.windowClosed) return { counted: false, reason: "observation-window-not-closed" };
  return { counted: true, reason: "reliable-display-window-closed-not-busy-no-reply" };
}

// X13/J3 exact reference attribution. Text and timestamps are intentionally
// not inputs: duplicate copy and timing can never create a mapping.
export type OutboundIdentity = {
  attemptId: string;
  serverMessageIds: string[];
  clientMessageIds: string[];
};

export type InboundReference = {
  // The value the host forwarded as replyToId (from Tencent ReplyToId).
  replyToId?: string;
  replyToIsQuote?: boolean;
  // Raw upstream candidates when a later adapter can provide both.
  svrId?: string;
  itemMsgId?: string;
};

export type ReferenceDecision =
  | { kind: "matched"; attemptId: string; candidate: "server" | "client" | "forwarded"; basis: "exact-id" }
  | { kind: "conflict"; candidates: string[]; reason: string }
  | { kind: "unmatched"; reason: string }
  | { kind: "unknown"; reason: string };

export function attributeReference(outbounds: OutboundIdentity[], inbound: InboundReference): ReferenceDecision {
  const explicit = [inbound.svrId, inbound.itemMsgId].filter(nonEmpty);
  if (explicit.length > 1 && new Set(explicit).size > 1) {
    return { kind: "conflict", candidates: explicit, reason: "svr-id-and-item-msg-id-disagree" };
  }
  const ids = new Set<string>();
  if (nonEmpty(inbound.replyToId)) ids.add(inbound.replyToId);
  for (const id of explicit) ids.add(id);
  if (ids.size === 0) {
    return inbound.replyToIsQuote
      ? { kind: "unmatched", reason: "quote-without-trusted-id" }
      : { kind: "unmatched", reason: "no-quote-id" };
  }
  if (ids.size > 1) {
    return { kind: "conflict", candidates: [...ids], reason: "forwarded-and-upstream-ids-disagree" };
  }
  const [id] = [...ids];
  const hits: Array<{ attemptId: string; candidate: "server" | "client" }> = [];
  for (const outbound of outbounds) {
    if (outbound.serverMessageIds.includes(id!)) hits.push({ attemptId: outbound.attemptId, candidate: "server" });
    if (outbound.clientMessageIds.includes(id!)) hits.push({ attemptId: outbound.attemptId, candidate: "client" });
  }
  if (hits.length === 0) return { kind: "unmatched", reason: "id-not-known-for-any-attempt" };
  if (hits.length > 1) {
    return { kind: "conflict", candidates: [...new Set(hits.map((hit) => hit.attemptId))], reason: "one-id-maps-to-multiple-attempts" };
  }
  const hit = hits[0]!;
  return {
    kind: "matched",
    attemptId: hit.attemptId,
    candidate: hit.candidate,
    basis: "exact-id",
  };
}
