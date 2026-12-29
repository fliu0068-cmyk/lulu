import { waitForLulu } from "./readiness.mjs";

export const channel = "openclaw-weixin";
export const mainSession = "agent:main:main";
const inboundFields = new Set([
  "Body", "From", "To", "AccountId", "OriginatingChannel", "OriginatingTo", "MessageSid", "MessageSidFull",
  "Timestamp", "Provider", "ChatType", "SessionKey", "context_token", "CommandBody", "CommandAuthorized",
  "MediaUrl", "MediaPath", "MediaType", "MediaPaths", "MediaTypes", "media", "ChannelPromptContext",
  "ReplyToId", "ReplyToBody", "ReplyToQuoteText", "ReplyToIsQuote",
]);

function selected(binding) {
  if (typeof binding?.accountId !== "string" || binding.accountId === "default"
    || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(binding.accountId)
    || typeof binding.senderId !== "string" || !/^[a-zA-Z0-9._-]{1,128}@im\.wechat$/u.test(binding.senderId)) {
    throw Error("A single confirmed Weixin account and owner are required.");
  }
  return { accountId: binding.accountId, senderId: binding.senderId };
}

// Tencent 2.4.10 calls finalizeInboundContext after its own authorization
// and route resolution. This adapter never accepts chat input over an API.
export function bindWeixinInput(ctx, binding) {
  const { accountId, senderId } = selected(binding);
  if (!ctx || Object.getPrototypeOf(ctx) !== Object.prototype || Object.keys(ctx).some((k) => !inboundFields.has(k))
    || ctx.Provider !== channel || ctx.OriginatingChannel !== channel
    || ctx.ChatType !== "direct" || ctx.AccountId !== accountId || ctx.SessionKey !== mainSession
    || ctx.From !== senderId || ctx.To !== senderId || ctx.OriginatingTo !== senderId
    || typeof ctx.Body !== "string" || ctx.CommandBody !== ctx.Body.trim()
    || !Object.hasOwn(ctx, "CommandAuthorized") || typeof ctx.MessageSid !== "string" || !ctx.MessageSid
    || (ctx.CommandAuthorized !== undefined && typeof ctx.CommandAuthorized !== "boolean")) {
    throw Error("Refusing an unbound Weixin input.");
  }
  // Preserve the original Body and separate ReplyTo* fields. Never treat a
  // quote, media label or local randomly generated MessageSid as evidence.
  const id = ctx.MessageSidFull;
  const supported = typeof id === "string" && /^[\w.-]{1,160}$/u.test(id) && id !== ctx.MessageSid
    && ctx.Body.trim() && !ctx.MediaPath && !ctx.MediaUrl && !ctx.media?.length
    && !["[图片]", "[视频]", "[文件]", "[语音]"].includes(ctx.Body.trim());
  return {
    ...ctx, SenderId: senderId, ChatId: senderId,
    ChannelContext: { sender: { id: senderId }, chat: { id: senderId, ...(supported ? { luluMessageId: id } : {}) } },
  };
}

function overlay(original, name, value) {
  return Object.create(original, { [name]: { value, enumerable: true } });
}

export function bindWeixinRuntime(runtime, binding) {
  const owner = Object.freeze(selected(binding));
  const original = runtime?.reply;
  if (typeof original?.finalizeInboundContext !== "function") throw Error("Weixin inbound SDK unavailable.");
  const reply = overlay(original, "finalizeInboundContext", (ctx, ...args) =>
    original.finalizeInboundContext(bindWeixinInput(ctx, owner), ...args));
  return overlay(runtime, "reply", reply);
}

function receiver(cfg) {
  const entry = cfg?.plugins?.entries?.lulu;
  const settings = entry?.config;
  if (!entry?.enabled || settings?.enabled !== true || settings.sessionKey !== mainSession
    || cfg.session?.dmScope !== "main" || cfg.channels?.[channel]?.enabled !== true
    || settings.weixin?.channel !== channel) throw Error("Weixin is not enabled for this profile.");
  return selected(settings.weixin);
}

function scopedChannel(plugin, cfg, waitForReady) {
  const gateway = plugin?.gateway;
  const outbound = plugin?.outbound;
  if (plugin?.id !== channel || typeof gateway?.startAccount !== "function"
    || typeof outbound?.sendText !== "function" || typeof outbound?.sendMedia !== "function") {
    throw Error("Unexpected Weixin channel contract.");
  }
  // A stale registration cannot silently follow a later owner's route.
  const initial = cfg?.plugins?.entries?.lulu?.config?.weixin;
  const pinned = initial?.channel === channel ? selected(initial) : undefined;
  const current = (ctx) => {
    const binding = receiver(ctx.cfg);
    if (binding.accountId !== pinned?.accountId || binding.senderId !== pinned?.senderId
      || binding.accountId !== ctx.accountId) throw Error("Weixin account mismatch.");
    return binding;
  };
  const deliver = (method) => async (ctx) => {
    const binding = current(ctx);
    if (ctx.to !== binding.senderId || ctx.threadId != null) throw Error("Weixin recipient mismatch.");
    return outbound[method](ctx);
  };
  const starting = (ctx) => {
    ctx.abortSignal?.throwIfAborted();
    const binding = current(ctx);
    if (ctx.account?.accountId !== binding.accountId || ctx.account.configured !== true
      || ctx.account.enabled !== true) throw Error("Weixin account is not ready.");
    return binding;
  };
  return {
    ...plugin,
    gateway: {
      ...gateway,
      async startAccount(ctx) {
        await waitForReady(starting(ctx), ctx.abortSignal);
        // The account may have been disabled or replaced while waiting.
        const binding = starting(ctx);
        return gateway.startAccount({ ...ctx, channelRuntime: bindWeixinRuntime(ctx.channelRuntime, binding) });
      },
    },
    outbound: { ...outbound, sendText: deliver("sendText"), sendMedia: deliver("sendMedia") },
  };
}

export function registerBoundChannel(api, official, waitForReady = waitForLulu) {
  let channelEntry;
  const register = (entry) => {
    if (channelEntry) throw Error("Unexpected duplicate Weixin channel.");
    channelEntry = { ...entry, plugin: scopedChannel(entry?.plugin, api.config, waitForReady) };
  };
  official.register(overlay(api, "registerChannel", register));
  if (!channelEntry) throw Error("Weixin channel did not register.");
  api.registerChannel(channelEntry);
}
