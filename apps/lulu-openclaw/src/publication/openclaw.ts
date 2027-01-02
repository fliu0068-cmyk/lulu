// OpenClaw 2026.12.23 host adapter for W11.
//
// It reuses the same `captureSessionGeneration`, `getSessionEntryAsync` and
// `postSessionNotice` ports as the preview publish path. The fixed host may
// call the channel before appending the transcript and returns no WeChat
// message id, so the adapter never claims a platform mapping or phone receipt.
// External delivery stays behind the caller's `deliveryApproved` decision.

import { createHash } from "node:crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { OpeningTimingInput } from "../../core/openings/index.ts";
import type { Config } from "../config.ts";
import { main } from "../config.ts";
import type {
  HostPostReceipt, PublicationHost, PublicationHostRequest, PublicationHostSession,
} from "./types.ts";

type Runtime = OpenClawPluginApi["runtime"];
type System = Runtime["system"];
type Generation = NonNullable<Awaited<ReturnType<System["captureSessionGeneration"]>>>;
type ReadSession = Runtime["agent"]["session"]["getSessionEntryAsync"];
type Session = Awaited<ReturnType<ReadSession>>;

export interface OpenClawPublicationPorts {
  readonly config: Config;
  readonly now: () => number;
  readonly capture: System["captureSessionGeneration"];
  readonly session: ReadSession;
  readonly post: System["postSessionNotice"];
  readonly approvedRoute: (config: Config, row: Session) => boolean;
  readonly idleMs?: number;
}

export interface OpenClawPublicationBindings {
  readonly host: PublicationHost;
  readonly timing: () => Promise<OpeningTimingInput>;
  readonly route: () => Promise<{ readonly routeRef: string } | undefined>;
}

function sameGeneration(g: Generation, row: Session): boolean {
  return !!row && row.sessionId === g.sessionId
    && (row.lifecycleRevision ?? null) === g.lifecycleRevision
    && !row.incognito && !row.archivedAt && !row.parentSessionKey && !row.spawnedBy;
}

function routeRef(config: Config): string | null {
  const w = config.weixin;
  if (!w) return null;
  return "wx:" + createHash("sha256").update(JSON.stringify([w.channel, w.accountId, w.senderId])).digest("hex").slice(0, 24);
}

export function openClawPublication(ports: OpenClawPublicationPorts): OpenClawPublicationBindings {
  const generations = new Map<string, Generation>();
  const read = async () => {
    const g = await ports.capture(main);
    if (!g) return null;
    const row = await ports.session({ ...main, readConsistency: "latest" });
    if (!row || !sameGeneration(g, row)) return null;
    return { g, row };
  };
  const current = async (_signal: AbortSignal): Promise<PublicationHostSession | null> => {
    const snapshot = await read();
    if (!snapshot) return null;
    const approved = ports.approvedRoute(ports.config, snapshot.row);
    const generationRef = JSON.stringify([snapshot.g.sessionId, snapshot.g.lifecycleRevision ?? null]);
    generations.set(generationRef, snapshot.g);
    const w = ports.config.weixin;
    return {
      sessionId: snapshot.g.sessionId,
      generationRef,
      routeRef: approved ? routeRef(ports.config) : null,
      deliveryApproved: approved,
      ...(w ? { channel: w.channel, accountId: w.accountId } : {}),
    };
  };
  const host: PublicationHost = {
    current,
    async post(request: PublicationHostRequest, _signal: AbortSignal): Promise<HostPostReceipt> {
      const generation = request.generationRef ? generations.get(request.generationRef) : undefined;
      if (!generation) return { status: "failed", stage: "transcript", reason: "generation_unavailable" };
      const receipt = await ports.post({
        generation,
        idempotencyKey: request.idempotencyKey,
        notice: { type: request.notice.type, text: request.notice.text, data: request.notice.data },
        ...(request.deliver ? { deliver: {} } : {}),
      });
      if (receipt.status === "posted") return { status: "posted", delivered: receipt.delivered };
      if (receipt.status === "skipped") {
        return { status: "skipped", ...(receipt.reason ? { reason: receipt.reason } : {}) };
      }
      return { status: "failed", stage: receipt.stage, reason: receipt.error };
    },
  };
  const timing = async (): Promise<OpeningTimingInput> => {
    const snapshot = await read();
    if (!snapshot) return { attention: "unknown" };
    const row = snapshot.row;
    const at = ports.now();
    if (row.abortedLastRun || (row.status && row.status !== "done") || row.initializationPending
      || !Number.isSafeInteger(row.updatedAt)
      || at - row.updatedAt < (ports.idleMs ?? 600_000)
      || (row.snoozedUntil ?? 0) > at) {
      return {
        attention: "busy",
        ...(Number.isSafeInteger(row.updatedAt) ? { lastOwnerActivityAt: row.updatedAt } : {}),
      };
    }
    return { attention: "idle", lastOwnerActivityAt: row.updatedAt };
  };
  const route = async () => {
    const session = await current(new AbortController().signal);
    return session?.routeRef ? { routeRef: session.routeRef } : undefined;
  };
  return { host, timing, route };
}
