import { buildJsonPluginConfigSchema } from "openclaw/plugin-sdk/plugin-entry";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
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

export const layer10Capabilities = [
  "observation", "learning", "research", "reflection", "opening", "weixin_delivery",
] as const;
export type Layer10Capability = (typeof layer10Capabilities)[number];

/** W02 C01/C02: restricted main-session tools that accompany observation.v2. */
export const layer10ObservationTools = [
  "lulu_request_delegation", "lulu_answer_clarification", "lulu_owner_status",
] as const;
/** The only model observation protocol the layer-10 controller speaks. */
export const layer10ObservationFormat = "observation.v2" as const;

/** Plugin-declared opening attempts per local day. The core planned model
 * total (100) is a separate number and is never mixed with this limit. */
export const pluginOpeningAttempts = [0, 2, 10] as const;
export const layer10ConfigVersion = 1;
export const layer10BudgetVersion = 1;
export const layer10BudgetDefaults = {
  researchModel: 60, openingModel: 40, plannedModelTotal: 100, externalRead: 12,
  observationModel: null as number | null,
} as const;
export const layer10RetentionDefaults = {
  interestExcerptDays: 7, feedbackDays: 30, researchExcerptDays: 30, draftDays: 30, suggestionDays: 30,
} as const;
export const layer10QueryDefaults = {
  publicScope: [] as readonly string[],
  timeWindows: [] as readonly { startHour: number; endHour: number }[],
} as const;

export interface Layer10BudgetConfig {
  version?: 1;
  plannedModelTotal?: number;
  researchModel?: number;
  openingModel?: number;
  externalRead?: number;
  openingAttempt?: 0 | 2 | 10;
  observationModel?: number | null;
}

export interface Layer10TimeWindow {
  startHour: number;
  endHour: number;
}

export interface Layer10QueryConfig {
  publicScope?: readonly string[];
  timeWindows?: readonly Layer10TimeWindow[];
}

export interface Layer10RetentionConfig {
  interestExcerptDays?: number;
  feedbackDays?: number;
  researchExcerptDays?: number;
  draftDays?: number;
  suggestionDays?: number;
}

export interface Layer10StoreConfig {
  root?: string;
  provision?: boolean;
}

export interface Layer10Config {
  version?: 1;
  observation?: boolean;
  learning?: boolean;
  research?: boolean;
  reflection?: boolean;
  opening?: boolean;
  weixin_delivery?: boolean;
  budget?: Layer10BudgetConfig;
  query?: Layer10QueryConfig;
  retention?: Layer10RetentionConfig;
  store?: Layer10StoreConfig;
}

/** Effective layer-10 policy. New capabilities default off; constraints are
 * never truncated. The preview opening `dailyLimit` stays the stricter legacy
 * attempt limit when it is set or when no new opening limit was configured. */
export interface Layer10Effective {
  readonly enabled: boolean;
  readonly capabilities: Readonly<Record<Layer10Capability, boolean>>;
  readonly budget: {
    readonly version: number;
    readonly researchModel: number;
    readonly openingModel: number;
    readonly plannedModelTotal: number;
    readonly externalRead: number;
    readonly observationModel: number | null;
    /** Limit passed to the W04 budget ledger (the configured 0/2/10 or 10). */
    readonly openingAttempt: number;
    /** Stricter preview allowance kept as W04 `legacyDailyAttempts`, if any. */
    readonly legacyDailyAttempts: number | null;
    /** The limit that actually applies: min(openingAttempt, legacyDailyAttempts). */
    readonly effectiveOpeningAttempt: number;
  };
  readonly query: {
    readonly publicScope: readonly string[];
    readonly timeWindows: readonly Layer10TimeWindow[];
  };
  readonly retention: {
    readonly interestExcerptDays: number;
    readonly feedbackDays: number;
    readonly researchExcerptDays: number;
    readonly draftDays: number;
    readonly suggestionDays: number;
  };
  readonly store: { readonly root: string | null; readonly provision: boolean };
  /** Current observation protocol and the host tools that belong to it. */
  readonly observation: {
    readonly format: typeof layer10ObservationFormat;
    readonly hostTools: readonly string[];
  };
  readonly timeZone: string;
  /** Stable non-negative revision of the effective config (not a timestamp). */
  readonly revision: number;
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
  layer10?: Layer10Config;
}

function invalidConfig(message: string): never {
  throw Error(message);
}

function safeCount(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    invalidConfig(`Invalid Lulu layer-10 ${name}`);
  }
  return value;
}

const publicScopePattern = /^[\p{L}\p{N}][\p{L}\p{N} +._-]{0,79}$/u;

/** Validate and resolve the layer-10 configuration. Missing new fields are
 * safe defaults; invalid, out-of-range or truncated values are rejected. */
export function layer10Policy(c: Pick<Config, "layer10" | "policy">): Layer10Effective {
  const l = c.layer10;
  if (l !== undefined) {
    if (!l || typeof l !== "object" || Array.isArray(l)) invalidConfig("Invalid Lulu layer-10 configuration");
    const allowed = new Set([
      "version", "observation", "learning", "research", "reflection", "opening", "weixin_delivery",
      "budget", "query", "retention", "store",
    ]);
    if (Object.keys(l).some((key) => !allowed.has(key))) invalidConfig("Unknown Lulu layer-10 configuration field");
    if (l.version !== undefined && l.version !== layer10ConfigVersion) {
      invalidConfig("Unsupported Lulu layer-10 configuration major version");
    }
    for (const capability of layer10Capabilities) {
      if (l[capability] !== undefined && typeof l[capability] !== "boolean") {
        invalidConfig("Invalid Lulu layer-10 capability switch");
      }
    }
  }
  const capabilities = Object.fromEntries(layer10Capabilities.map((name) => [name, l?.[name] === true])) as Record<
    Layer10Capability, boolean>;

  const b = l?.budget;
  if (b !== undefined) {
    if (!b || typeof b !== "object" || Array.isArray(b)) invalidConfig("Invalid Lulu layer-10 budget");
    const allowed = new Set([
      "version", "plannedModelTotal", "researchModel", "openingModel", "externalRead", "openingAttempt", "observationModel",
    ]);
    if (Object.keys(b).some((key) => !allowed.has(key))) invalidConfig("Unknown Lulu layer-10 budget field");
    if (b.version !== undefined && b.version !== layer10BudgetVersion) {
      invalidConfig("Unsupported Lulu layer-10 budget major version");
    }
  }
  const researchModel = b?.researchModel === undefined
    ? layer10BudgetDefaults.researchModel : safeCount(b.researchModel, 0, 60, "researchModel");
  const openingModel = b?.openingModel === undefined
    ? layer10BudgetDefaults.openingModel : safeCount(b.openingModel, 0, 40, "openingModel");
  const plannedModelTotal = b?.plannedModelTotal === undefined
    ? layer10BudgetDefaults.plannedModelTotal : safeCount(b.plannedModelTotal, 0, 100, "plannedModelTotal");
  const externalRead = b?.externalRead === undefined
    ? layer10BudgetDefaults.externalRead : safeCount(b.externalRead, 0, 12, "externalRead");
  let observationModel = layer10BudgetDefaults.observationModel;
  if (b?.observationModel !== undefined) {
    observationModel = b.observationModel === null ? null
      : safeCount(b.observationModel, 0, 100_000, "observationModel");
  }
  let configuredAttempt: number | undefined;
  if (b?.openingAttempt !== undefined) {
    if (!(pluginOpeningAttempts as readonly number[]).includes(b.openingAttempt)) {
      invalidConfig("Lulu opening attempts per day must be 0, 2 or 10");
    }
    configuredAttempt = b.openingAttempt;
  }
  const legacy = c.policy?.dailyLimit;
  if (legacy !== undefined) {
    // The preview policy accepted up to 100 in the core only. The plugin entry
    // (manifest, generator, parser and effective policy) accepts 0..10; an
    // older stricter value such as 3 or 5 stays in force and is never widened.
    safeCount(legacy, 0, 10, "policy.dailyLimit");
  }
  const openingAttempt = configuredAttempt ?? 10;
  const legacyDailyAttempts = legacy !== undefined ? legacy : (configuredAttempt === undefined ? 2 : null);
  const effectiveOpeningAttempt = Math.min(openingAttempt, legacyDailyAttempts ?? openingAttempt);

  const q = l?.query;
  if (q !== undefined) {
    if (!q || typeof q !== "object" || Array.isArray(q)) invalidConfig("Invalid Lulu layer-10 query scope");
    const allowed = new Set(["publicScope", "timeWindows"]);
    if (Object.keys(q).some((key) => !allowed.has(key))) invalidConfig("Unknown Lulu layer-10 query field");
    if (q.publicScope !== undefined && !Array.isArray(q.publicScope)) invalidConfig("Invalid Lulu public query scope");
  }
  const publicScope: string[] = [];
  for (const term of q?.publicScope ?? []) {
    if (typeof term !== "string" || !publicScopePattern.test(term) || term.trim() !== term
      || /\d{7}/u.test(term.normalize("NFKC").replace(/\D/gu, "")) || publicScope.includes(term)) {
      invalidConfig("Invalid or duplicate Lulu public query scope");
    }
    publicScope.push(term);
  }
  if (publicScope.length > 24) invalidConfig("Too many Lulu public query scope entries");
  const timeWindows: Layer10TimeWindow[] = [];
  for (const window of q?.timeWindows ?? []) {
    if (!window || typeof window !== "object" || Array.isArray(window)) invalidConfig("Invalid Lulu read window");
    if (Object.keys(window).some((key) => key !== "startHour" && key !== "endHour")) {
      invalidConfig("Unknown Lulu read window field");
    }
    timeWindows.push({
      startHour: safeCount(window.startHour, 0, 23, "read window startHour"),
      endHour: safeCount(window.endHour, 0, 23, "read window endHour"),
    });
  }
  if (timeWindows.length > 8) invalidConfig("Too many Lulu read windows");

  const r = l?.retention;
  if (r !== undefined) {
    if (!r || typeof r !== "object" || Array.isArray(r)) invalidConfig("Invalid Lulu layer-10 retention");
    const allowed = new Set(Object.keys(layer10RetentionDefaults));
    if (Object.keys(r).some((key) => !allowed.has(key))) invalidConfig("Unknown Lulu layer-10 retention field");
  }
  const retention = {
    interestExcerptDays: r?.interestExcerptDays === undefined
      ? layer10RetentionDefaults.interestExcerptDays : safeCount(r.interestExcerptDays, 0, 7, "interestExcerptDays"),
    feedbackDays: r?.feedbackDays === undefined
      ? layer10RetentionDefaults.feedbackDays : safeCount(r.feedbackDays, 0, 30, "feedbackDays"),
    researchExcerptDays: r?.researchExcerptDays === undefined
      ? layer10RetentionDefaults.researchExcerptDays : safeCount(r.researchExcerptDays, 0, 30, "researchExcerptDays"),
    draftDays: r?.draftDays === undefined
      ? layer10RetentionDefaults.draftDays : safeCount(r.draftDays, 0, 30, "draftDays"),
    suggestionDays: r?.suggestionDays === undefined
      ? layer10RetentionDefaults.suggestionDays : safeCount(r.suggestionDays, 0, 30, "suggestionDays"),
  };

  const s = l?.store;
  if (s !== undefined) {
    if (!s || typeof s !== "object" || Array.isArray(s)) invalidConfig("Invalid Lulu layer-10 store");
    const allowed = new Set(["root", "provision"]);
    if (Object.keys(s).some((key) => !allowed.has(key))) invalidConfig("Unknown Lulu layer-10 store field");
    if (s.root !== undefined) {
      if (typeof s.root !== "string" || s.root.length === 0 || s.root.length > 1024 || s.root.includes("\u0000")
        || !isAbsolute(s.root) || s.root.trim() !== s.root
        || /(?:\bBearer\s+\S+|(?:secret|token|password|api[_-]?key)\s*["']?\s*[:=]|\b(?:sk-|gh[pous]_|github_pat_|xox[abpr]-)[\w-]{10,})/iu.test(s.root)) {
        invalidConfig("Lulu layer-10 store root must be an absolute private path");
      }
    }
    if (s.provision !== undefined && typeof s.provision !== "boolean") {
      invalidConfig("Lulu layer-10 store provision must be explicit");
    }
  }

  const effective = {
    enabled: layer10Capabilities.some((name) => capabilities[name]),
    capabilities,
    budget: {
      version: layer10BudgetVersion, researchModel, openingModel, plannedModelTotal, externalRead, observationModel,
      openingAttempt, legacyDailyAttempts, effectiveOpeningAttempt,
    },
    query: { publicScope, timeWindows },
    retention,
    store: { root: s?.root ?? null, provision: s?.provision === true },
    observation: {
      format: layer10ObservationFormat,
      hostTools: capabilities.observation ? [...layer10ObservationTools] : [],
    },
    timeZone: c.policy?.timeZone ?? "Asia/Shanghai",
  };
  const revision = Number.parseInt(
    createHash("sha256").update(JSON.stringify(effective)).digest("hex").slice(0, 8), 16,
  );
  return { ...effective, revision };
}

/** Apply the layer-10 budget into W04's configure input. `plannedModel` is
 * the aggregate cap; `legacyDailyAttempts` keeps an older stricter preview
 * allowance. The two are never substituted for one another. */
export function layer10BudgetLimits(effective: Layer10Effective) {
  return {
    researchModel: effective.budget.researchModel,
    openingModel: effective.budget.openingModel,
    plannedModel: effective.budget.plannedModelTotal,
    externalRead: effective.budget.externalRead,
    openingAttempt: effective.budget.openingAttempt,
    observationModel: effective.budget.observationModel,
    legacyDailyAttempts: effective.budget.legacyDailyAttempts,
  } as const;
}

export function config(input: unknown): Config | undefined {
  const result = configSchema.safeParse?.(input ?? {});
  if (!result?.success) throw Error("Invalid Lulu configuration");
  const c = result.data as Partial<Config>;
  if (c.enabled !== true) return;
  calendar(policy(c.policy));
  layer10Policy(c as Config);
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
