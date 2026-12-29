import type { PersonalClient } from "./personal.ts";

/** Service clock and observations for one reply context. No account or provider identifiers. */
export interface ReplyWindow {
  state: "waiting" | "open" | "elapsed" | "limited" | "unknown";
  asOf: number;
  lastInboundAt: number | null;
  expiresAt: number | null;
  accepted: number;
  uncertain: number;
}

export interface ServiceStatus {
  service: "stopped" | "starting" | "running" | "failed";
  model: "missing" | "configured" | "exhausted" | "unavailable";
  modelRoute?: "deepseek-flash" | "deepseek-v4.1-flash-1214";
  weixin: "unbound" | "scanning" | "recovering" | "polling" | "offline" | "expired";
  canSend: boolean;
  attempts: number | null;
  limit: number | null;
  remainingSends: number | null;
  /** Absent on the original six-part controller. */
  usagePolicy?: "pilot" | "ongoing" | "unavailable";
  submissions?: number | null;
  replyWindow?: ReplyWindow;
}

export const actions = [
  "choose",
  "refresh",
  "model",
  "tokenPlan",
  "restoreDeepSeek",
  "login",
  "connect",
  "pause",
  "revoke",
  "forget",
  "cancel",
] as const;
export type OwnerAction = (typeof actions)[number];
export const failures = [
  "invalid",
  "busy",
  "unconfigured",
  "expired",
  "identity",
  "cancelled",
  "login",
  "storage",
  "startup",
  "stopped",
  "device",
  "unavailable",
  "folder",
  "pair",
  "prompt",
] as const;
export type OwnerError = (typeof failures)[number];

export interface OwnerState {
  revision: number;
  scope: number;
  configured: boolean;
  paired: boolean;
  legacy?: boolean;
  revoked?: boolean;
  status?: ServiceStatus;
  checked?: number;
  error?: OwnerError;
  busy?: OwnerAction;
}

export interface OwnerBridge {
  read(): Promise<OwnerState>;
  watch(listener: (state: OwnerState) => void): () => void;
  act(scope: number, action: OwnerAction): Promise<OwnerState>;
  chat(scope: number): PersonalClient;
}
declare global {
  interface Window {
    readonly luluOwner: OwnerBridge;
  }
}
