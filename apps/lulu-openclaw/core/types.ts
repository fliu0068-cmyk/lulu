// All times and intervals are milliseconds. Callers authenticate the owner and
// supply their original, unwrapped text. No transcript or account key is stored.
export interface Turn {
  owner: string;
  sessionKey: string;
  id: string;
  at: number;
  text: string;
  source: string;
}

export interface Change {
  action: "watch" | "followup" | "correct" | "pause" | "stop" | "forget" | "resume";
  topic: string;
  /** A unique, literal, unquoted span of this turn. */
  excerpt: string;
  /** For a correction, the existing label replaced by topic. */
  previous?: string;
  dueAt?: number;
  until?: number;
}

export type TurnResult = "ignored" | "duplicate" | "pending" | "queued" | "applied" | "invalid" | "stale";

export interface Interest {
  topic: string;
  kind: "update" | "followup";
  state: "active" | "paused" | "stopped" | "expired" | "resolved";
  /** Opaque reference to the admitted owner turn. */
  source: string;
  excerpt: string;
  at: number;
  dueAt: number;
  until: number;
  revision: number;
}

/** Assistant-owned expression only. These fields cannot authorize research. */
export interface Persona {
  mood: string;
  interests: string[];
  reflection: string;
}

export interface Policy {
  updates: boolean;
  followups: boolean;
  social: boolean;
  timeZone: string;
  quietStart: number;
  quietEnd: number;
  dailyLimit: number;
  idleMs: number;
  cooldownMs: number;
  reviewIntervalMs: number;
  socialCooldownMs: number;
  maxSourceAgeMs: number;
  timeoutMs: number;
}

export interface InitiativeOptions {
  file: string;
  owner: string;
  sessionKey: string;
  policy?: Partial<Policy>;
  now?: () => number;
}

export interface Original {
  url: string;
  title: string;
  version: string;
  excerpt: string;
  fetchedAt: number;
}

export type Kind = "update" | "followup" | "social";

export interface View {
  kind: Kind;
  now: number;
  interest?: Interest;
  original?: Original;
  persona: Persona;
}

export type Decision =
  | { action: "say"; text: string }
  | { action: "skip" }
  | { action: "defer"; until: number };

export interface Opening {
  id: string;
  kind: Kind;
  text: string;
  owner: string;
  sessionKey: string;
  original?: Original;
}

export type Receipt = "accepted" | "rejected" | "unknown";
export type Attention = "idle" | "busy" | "unknown";
export type CycleResult = Receipt | "idle" | "deferred" | "skipped" | "changed" | "failed" | "cancelled";
type MaybeAsync<T> = T | Promise<T>;

export interface Host {
  attention(signal: AbortSignal): MaybeAsync<Attention>;
  /** A verified original from an authorized source, never a search snippet. */
  research?(interest: Interest, signal: AbortSignal): MaybeAsync<Original | null>;
  /** Read the same authoritative source again. No cached search results. */
  recheck?(original: Original, signal: AbortSignal): MaybeAsync<Original | null>;
  decide(view: View, signal: AbortSignal): MaybeAsync<Decision>;
  /** Optional independent check of the wording against the evidence. */
  verify?(view: View, text: string, signal: AbortSignal): MaybeAsync<boolean>;
  /** One irreversible attempt. Respect cancellation before starting delivery. */
  publish(opening: Opening, signal: AbortSignal): MaybeAsync<Receipt>;
}

export interface LastOpening {
  id: string;
  text: string;
  at: number;
  kind: Kind;
}

export interface Attempt {
  id: string;
  at: number;
  kind: Kind;
  receipt: Receipt;
}
