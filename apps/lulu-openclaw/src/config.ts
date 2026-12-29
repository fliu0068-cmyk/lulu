import { buildJsonPluginConfigSchema } from "openclaw/plugin-sdk/plugin-entry";
import manifest from "../openclaw.plugin.json" with { type: "json" };
import type { Policy } from "../core/types.ts";
import { calendar, policy } from "../core/policy.ts";

export const configSchema = buildJsonPluginConfigSchema(manifest.configSchema);
export const sessionKey = "agent:main:main";
export const main = { agentId: "main", sessionKey } as const;
export const version = "2026.12.23";

export interface Source {
  topic: string;
  origin: string;
  query?: string;
}

export interface Config {
  enabled: true;
  ownerId: string;
  sessionKey: typeof sessionKey;
  deviceId?: string;
  weixin?: { channel: "openclaw-weixin"; accountId: string; senderId: string };
  macNodeId?: string;
  proactive?: boolean;
  deliver?: boolean;
  intervalMinutes?: number;
  publicSources?: readonly Source[];
  persona?: string;
  policy?: Partial<Policy>;
}

export function config(input: unknown): Config | undefined {
  const result = configSchema.safeParse?.(input ?? {});
  if (!result?.success) throw Error("Invalid Lulu configuration");
  const c = result.data as Partial<Config>;
  if (c.enabled !== true) return;
  calendar(policy(c.policy));
  if (!c.ownerId || c.sessionKey !== sessionKey || !(c.deviceId || c.weixin)) {
    throw Error("Lulu needs one isolated main session with an explicit owner and a paired input");
  }
  if (c.deliver && !(c.proactive && c.weixin)) throw Error("Lulu delivery needs a selected Weixin recipient");
  const topics = new Set<string>();
  for (const source of c.publicSources ?? []) {
    if (!/^[\p{L}\p{N}][\p{L}\p{N} +._-]{0,79}$/u.test(source.query ?? source.topic)
      || /\d{7}/u.test((source.query ?? source.topic).normalize("NFKC").replace(/\D/gu, ""))
      || source.topic.trim() !== source.topic || topics.has(source.topic)
      || !/^https:\/\/(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/u.test(source.origin)
      || /\.(?:internal|local|localhost|home|arpa|lan|onion|invalid)$/u.test(source.origin)) {
      throw Error("Invalid Lulu public source or duplicate topic");
    }
    topics.add(source.topic);
  }
  return c as Config;
}

// Only the Gateway authenticates people. Prompt text, job names and model
// annotations must never be used to infer a channel identity.
export interface TurnContext {
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
  jobId?: string;
  trigger?: string;
  channel?: string;
  accountId?: string;
  senderId?: string;
  chatId?: string;
  messageProvider?: string;
  channelContext?: {
    sender?: { id?: string };
    chat?: { id?: string; luluMessageId?: unknown };
  };
  requesterDeviceId?: string;
  inputProvenance?: { kind: string };
  readOnly?: boolean;
}

export function ownerSource(c: Config, ctx: TurnContext): "pet" | "weixin" | undefined {
  if (ctx.agentId !== main.agentId || ctx.sessionKey !== sessionKey || !ctx.sessionId
    || !ctx.runId || ctx.jobId || ctx.readOnly || (ctx.trigger && ctx.trigger !== "user")
    || (ctx.inputProvenance && ctx.inputProvenance.kind !== "external_user")) return;
  if (c.deviceId && ctx.requesterDeviceId === c.deviceId && (!ctx.channel || ctx.channel === "webchat")
    && (!ctx.messageProvider || ctx.messageProvider === "webchat")) return "pet";
  const w = c.weixin;
  if (w && ctx.trigger === "user" && !ctx.requesterDeviceId && ctx.channel === w.channel
    && (!ctx.messageProvider || ctx.messageProvider === w.channel)
    && ctx.accountId === w.accountId && ctx.senderId === w.senderId
    && ctx.chatId === w.senderId && ctx.channelContext?.chat?.id === w.senderId
    && ctx.channelContext?.sender?.id === w.senderId) return "weixin";
}

export function weixinMessageId(ctx: TurnContext): string | undefined {
  const id = ctx.channelContext?.chat?.luluMessageId;
  return typeof id === "string" && /^[\w.-]{1,160}$/u.test(id) ? id : undefined;
}
