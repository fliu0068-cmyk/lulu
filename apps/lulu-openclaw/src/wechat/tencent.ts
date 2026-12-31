// Lulu-side Tencent 2.4.10 boundary adapter.
//
// Wraps the official channel outbound without changing what the host receives:
// the raw upstream result is returned unchanged. A Lulu-side observer gets a
// capture only when an explicit attempt context is active, so channel results
// can never be attributed by matching text, time or a client id alone.
//
// The real Tencent 2.4.10 compiled modules were observed (see wechat-d tests) to
// return `{channel, messageId}` from `channel.outbound.sendText`, dropping the
// trusted `serverMessageId` that `send.js` computed, and to expose only one
// `ReplyToId` (svr_id preferred over message_item.msg_id). This adapter
// preserves any field the upstream actually returns and marks the rest unknown.
import { AsyncLocalStorage } from "node:async_hooks";
import type { DirectChannelEvidence } from "./evidence.ts";
import type { InboundReference } from "./evidence.ts";

export type TencentProfile = {
  name: string;
  dropsServerMessageIdInOuter: boolean;
  dropsPlatformPartsInOuter: boolean;
};

// Locked package in this worktree: @tencent-weixin/openclaw-weixin 2.4.10.
export const TENCENT_2_4_10: TencentProfile = {
  name: "tencent-2.4.10",
  dropsServerMessageIdInOuter: true,
  dropsPlatformPartsInOuter: true,
};

// A direct `send.js` result is not the outer channel boundary; nothing is
// known to be dropped there.
export const TENCENT_DIRECT_SEND: TencentProfile = {
  name: "tencent-direct-send",
  dropsServerMessageIdInOuter: false,
  dropsPlatformPartsInOuter: false,
};

export type OutboundResult = {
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
  [key: string]: unknown;
};

export type OutboundCtx = {
  deliveryPartIndex?: number;
  deliveryPartCount?: number;
  [key: string]: unknown;
};

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function hasServerIdentity(result: OutboundResult): boolean {
  if (nonEmpty(result.serverMessageId)) return true;
  if (nonEmpty(result.receipt?.primaryPlatformMessageId)) return true;
  if ((result.receipt?.platformMessageIds ?? []).some(nonEmpty)) return true;
  return (result.receipt?.parts ?? []).some((part) => nonEmpty(part.platformMessageId));
}

export function tencentOutboundEvidence(
  result: OutboundResult,
  ctx: OutboundCtx,
  attemptId: string,
  profile: TencentProfile = TENCENT_2_4_10,
): DirectChannelEvidence {
  const hostPart = Number.isInteger(ctx.deliveryPartIndex) && Number.isInteger(ctx.deliveryPartCount)
    ? { index: Number(ctx.deliveryPartIndex), count: Number(ctx.deliveryPartCount) }
    : undefined;
  const upstreamDropped: { serverMessageId?: boolean; platformParts?: boolean } = {};
  if (profile.dropsServerMessageIdInOuter && !hasServerIdentity(result)) upstreamDropped.serverMessageId = true;
  if (profile.dropsPlatformPartsInOuter && !Array.isArray(result.receipt?.parts)) upstreamDropped.platformParts = true;
  return {
    attemptId,
    called: "yes",
    // Preserve the complete raw upstream shape (all own fields) for inspection.
    result: structuredClone(result),
    ...(hostPart ? { hostPart } : {}),
    ...(Object.keys(upstreamDropped).length > 0 ? { upstreamDropped } : {}),
  };
}

const attemptContext = new AsyncLocalStorage<{ attemptId: string }>();

export function withAttemptContext<T>(attemptId: string, fn: () => T): T {
  return attemptContext.run({ attemptId }, fn);
}

export function currentAttemptId(): string | undefined {
  return attemptContext.getStore()?.attemptId;
}

export type ChannelCapture = {
  attemptId: string | null;
  result: unknown;
  evidence: DirectChannelEvidence | null;
};

export type OutboundObserver = (capture: ChannelCapture) => void;

export type WrappableOutbound = {
  sendText: (ctx: never) => Promise<unknown>;
  sendMedia: (ctx: never) => Promise<unknown>;
};

export function wrapTencentChannelOutbound<O extends WrappableOutbound>(
  outbound: O,
  options: {
    observer?: OutboundObserver;
    profile?: TencentProfile;
    resolveAttemptId?: () => string | undefined;
  } = {},
): O {
  const profile = options.profile ?? TENCENT_2_4_10;
  const resolveAttemptId = options.resolveAttemptId ?? currentAttemptId;
  const wrap = <K extends "sendText" | "sendMedia">(method: K) => {
    const original = outbound[method] as (ctx: unknown) => Promise<OutboundResult>;
    return async (ctx: unknown): Promise<OutboundResult> => {
      const attemptId = resolveAttemptId() ?? null;
      try {
        const result = await original(ctx);
        if (options.observer) {
          options.observer({
            attemptId,
            result,
            evidence: attemptId === null ? null
              : tencentOutboundEvidence(result, (ctx ?? {}) as OutboundCtx, attemptId, profile),
          });
        }
        // Preserve the exact upstream result and extra fields for the host.
        return result;
      } catch (error) {
        if (options.observer) {
          const code = (error as { code?: unknown } | undefined)?.code;
          options.observer({
            attemptId,
            result: undefined,
            evidence: attemptId === null ? null : {
              attemptId,
              called: "yes",
              error: {
                ...(typeof code === "string" ? { code } : {}),
                message: String((error as { message?: unknown } | undefined)?.message ?? error),
              },
            },
          });
        }
        throw error;
      }
    };
  };
  return { ...outbound, sendText: wrap("sendText"), sendMedia: wrap("sendMedia") } as O;
}

export type RawTencentReference = { svrId?: string; itemMsgId?: string };

// Reads the two candidate ids from the raw Tencent inbound item BEFORE the
// compiled inbound mapper collapses them. Only usable when a caller actually
// has the raw event; product Lulu currently receives the mapped context only.
export function tencentRawReference(event: {
  item_list?: Array<{ ref_msg?: { svr_id?: string; message_item?: { msg_id?: string } } }>;
}): RawTencentReference {
  const ref = event.item_list?.[0]?.ref_msg;
  return {
    ...(nonEmpty(ref?.svr_id) ? { svrId: ref.svr_id } : {}),
    ...(nonEmpty(ref?.message_item?.msg_id) ? { itemMsgId: ref.message_item.msg_id } : {}),
  };
}

export type InboundReferenceCapture = {
  forwardedReplyToId: string | null;
  svrId: string | null;
  itemMsgId: string | null;
  candidatesAvailable: { svrId: boolean; itemMsgId: boolean };
  conflict: boolean;
  unknown: string[];
  attributeAs: InboundReference;
};

export function normalizeInboundReference(input: {
  forwardedReplyToId?: string;
  raw?: RawTencentReference;
  replyToIsQuote?: boolean;
}): InboundReferenceCapture {
  const forwarded = nonEmpty(input.forwardedReplyToId) ? input.forwardedReplyToId : null;
  const svrId = nonEmpty(input.raw?.svrId) ? input.raw.svrId : null;
  const itemMsgId = nonEmpty(input.raw?.itemMsgId) ? input.raw.itemMsgId : null;
  const candidatesAvailable = { svrId: input.raw !== undefined && svrId !== null, itemMsgId: input.raw !== undefined && itemMsgId !== null };
  const conflict = svrId !== null && itemMsgId !== null && svrId !== itemMsgId;
  const unknown: string[] = [];
  if (input.raw === undefined) unknown.push("reference-candidates-not-available-from-host");
  if (input.raw !== undefined && svrId === null && itemMsgId === null && forwarded !== null) {
    unknown.push("forwarded-id-has-no-matching-raw-candidate");
  }
  return {
    forwardedReplyToId: forwarded,
    svrId,
    itemMsgId,
    candidatesAvailable,
    conflict,
    unknown,
    attributeAs: {
      ...(forwarded !== null ? { replyToId: forwarded } : {}),
      ...(svrId !== null ? { svrId } : {}),
      ...(itemMsgId !== null ? { itemMsgId } : {}),
      ...(input.replyToIsQuote !== undefined ? { replyToIsQuote: input.replyToIsQuote } : {}),
    },
  };
}
