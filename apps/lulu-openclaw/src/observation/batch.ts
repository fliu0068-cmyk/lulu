// Layer-10 W02: deterministic batching and scheduling rules.
//
// A batch is built from contiguous `ready` inputs of the same binding and
// session generation. The first ready input opens a 1.5 s silence window; a
// third ready input triggers immediately; the window never exceeds 5 s after
// the first ready input. A host-injected urgency signal may end the window
// early, but it never reorders inputs.
import { MAX_BATCH_EVENTS } from "./protocol.ts";

export const READY_SILENCE_MS = 1_500;
export const READY_MAX_WAIT_MS = 5_000;
export const DEFAULT_MAX_BATCH_CHARS = 8_192;

export interface ReadyInbound {
  id: string;
  inputSeq: number;
  updatedAt: number;
  sessionEpoch: string;
  contentFingerprint: string;
  sourceNamespace: string;
  status: string;
}

export interface TimedReady {
  updatedAt: number;
  urgent?: boolean;
}

export function orderInbound<T extends ReadyInbound>(events: readonly T[]): T[] {
  return [...events].sort((a, b) => a.inputSeq - b.inputSeq);
}

/** The oldest input that has not been applied, in admission order. */
export function headUnresolved<T extends ReadyInbound>(events: readonly T[]): T | undefined {
  return orderInbound(events).find((event) => event.status !== "applied");
}

/**
 * Contiguous `ready` inputs beginning at `head` with the same session epoch.
 * At most MAX_BATCH_EVENTS are returned so a trailing withdrawal is never
 * folded into an oversized request: later inputs stay ready and protected.
 */
export function readyRun<T extends ReadyInbound>(events: readonly T[], head: T): T[] {
  const sorted = orderInbound(events);
  const start = sorted.findIndex((event) => event.id === head.id);
  if (start < 0) return [];
  const run: T[] = [];
  for (let index = start; index < sorted.length && run.length < MAX_BATCH_EVENTS; index++) {
    const event = sorted[index]!;
    if (index > start && event.inputSeq !== sorted[index - 1]!.inputSeq + 1) break;
    if (event.status !== "ready" || event.sessionEpoch !== head.sessionEpoch) break;
    run.push(event);
  }
  return run;
}

/**
 * Absolute time at which the run may be submitted.
 * - any urgent ready input ends the accumulation window at its ready time;
 * - three accumulated inputs trigger at the third ready time;
 * - otherwise 1.5 s after the last ready input, capped at 5 s after the first.
 */
export function eligibilityAt(run: readonly TimedReady[]): number {
  if (!run.length) throw Error("A batch needs at least one ready input");
  const first = run[0]!.updatedAt;
  const last = run[run.length - 1]!.updatedAt;
  const urgent = run.filter((event) => event.urgent === true).map((event) => event.updatedAt);
  if (urgent.length) return Math.max(...urgent);
  if (run.length >= 3) return run[2]!.updatedAt;
  return Math.min(last + READY_SILENCE_MS, first + READY_MAX_WAIT_MS);
}

/**
 * Choose a prefix of `lengths` whose total stays within `maxChars`.
 * Returns 0 when even the first input is too large; that input is moved to
 * pending verification instead of being truncated. Never shortens any text
 * and never drops a later input silently: excluded inputs stay ready.
 */
export function fitBatch(texts: readonly string[], maxChars: number): number {
  if (!texts.length || maxChars < 0) return 0;
  if (texts[0]!.length > maxChars) return 0;
  let total = 0;
  let count = 0;
  for (const text of texts.slice(0, MAX_BATCH_EVENTS)) {
    if (total + text.length > maxChars) break;
    total += text.length;
    count++;
  }
  return count;
}
