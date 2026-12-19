// Messages for the owner are stored before they are sent and kept until the channel took them
// (docs/spec/04-herder.md "Delivery"). A failed send is retried with a growing delay, and what a
// crash or stop left unsent goes out after the next start.

import { randomUUID } from "node:crypto";
import type { Channel, MessageRef, View } from "@agentherd/protocol";
import type { Clock, Timer } from "./clock.ts";
import type { OutboxRow, Store } from "./store.ts";

/** First retry delay; it doubles up to OUTBOX_MAX_DELAY_MS. */
export const OUTBOX_FIRST_DELAY_MS = 2_000;
export const OUTBOX_MAX_DELAY_MS = 60_000;
/** A message the channel did not take for this long is dropped (and audited). */
export const OUTBOX_GIVE_UP_MS = 24 * 60 * 60 * 1000;

export function retryDelay(attempts: number): number {
  return Math.min(OUTBOX_FIRST_DELAY_MS * 2 ** Math.max(0, attempts - 1), OUTBOX_MAX_DELAY_MS);
}

export class Outbox {
  private timer: Timer | undefined;
  private timerAt = Number.POSITIVE_INFINITY;
  private readonly sending = new Set<string>();
  private readonly localIds?: Set<string>;
  // null means accepted without a channel reference. Keep a copy if SQLite cannot write.
  private readonly accepted = new Map<
    string,
    { ref: MessageRef | null; failures: number; taskId: string | undefined }
  >();
  private running = false;

  private readonly channel: Channel;
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly sent: ((view: View, ref: MessageRef) => void) | undefined;

  /** @param sent told each time the channel took a message, now or on a later try. */
  constructor(
    channel: Channel,
    store: Store,
    clock: Clock,
    sent?: (view: View, ref: MessageRef) => void,
    scope: "shared" | "local" = "shared",
  ) {
    if (scope === "local") this.localIds = new Set();
    this.channel = channel;
    this.store = store;
    this.clock = clock;
    this.sent = sent;
  }

  /** Sends what an earlier run left unsent and retries from now on. */
  start(): void {
    this.running = true;
    void this.flush(true);
  }

  stop(): void {
    this.running = false;
    this.timer?.cancel();
    this.timer = undefined;
    this.timerAt = Number.POSITIVE_INFINITY;
  }

  /** Build a row so a caller can stage it in the same transaction as its source. */
  prepare(view: View, taskId?: string): OutboxRow {
    const now = this.clock.now().toISOString();
    const id = randomUUID();
    this.localIds?.add(id);
    return {
      id,
      view,
      ...(taskId === undefined ? {} : { taskId }),
      attempts: 0,
      nextAt: now,
      createdAt: now,
    };
  }

  /**
   * Stores the view, then sends it. Returns the channel's reference once it took the message;
   * `undefined` when it did not (yet): the message is retried later and never thrown.
   */
  async send(view: View, taskId?: string): Promise<MessageRef | undefined> {
    const row = this.prepare(view, taskId);
    try {
      this.store.addOutbox(row);
    } catch (error) {
      // herd.db is not writable: still try to send once.
      this.store.audit("send.error", { kind: view.kind, message: (error as Error).message });
      return this.deliver(row, false);
    }
    return this.deliver(row, true);
  }

  /** Messages still waiting for the channel. */
  pending(): number {
    return this.store.outbox(this.localIds).length;
  }

  /**
   * Drops the unsent messages `match` picks, so they never go out: they are no longer true.
   * One the channel is taking right now cannot be stopped. Returns how many were dropped.
   */
  drop(match: (view: View) => boolean): number {
    let dropped = 0;
    for (const row of this.store.outbox(this.localIds)) {
      if (this.sending.has(row.id) || !match(row.view) || this.receipt(row.id) !== undefined)
        continue;
      if (!this.store.updatePendingOutbox(row)) continue;
      this.localIds?.delete(row.id);
      dropped++;
    }
    return dropped;
  }

  async attempt(row: OutboxRow): Promise<MessageRef | undefined> {
    if (this.localIds && !this.localIds.has(row.id)) return undefined;
    if (this.sending.has(row.id)) return undefined;
    // A flush snapshot may predate a withdrawal, another sender's success or a new backoff.
    let current: OutboxRow | undefined;
    try {
      [current] = this.store.outbox(new Set([row.id]));
    } catch {
      this.schedule(this.clock.now().getTime() + OUTBOX_FIRST_DELAY_MS);
      return undefined;
    }
    if (!current) {
      this.localIds?.delete(row.id);
      return undefined;
    }
    if (current.attempts !== row.attempts || current.nextAt !== row.nextAt) {
      this.schedule(Date.parse(current.nextAt));
      return undefined;
    }
    return this.deliver(current, true);
  }

  private async deliver(row: OutboxRow, stored: boolean): Promise<MessageRef | undefined> {
    this.sending.add(row.id);
    try {
      let receipt: MessageRef | null | undefined;
      try {
        receipt = this.receipt(row.id);
      } catch {
        // Never assume a failed receipt lookup means the message is unsent.
        this.schedule(this.clock.now().getTime() + OUTBOX_FIRST_DELAY_MS);
        return undefined;
      }
      if (receipt !== undefined) {
        this.confirm(row, receipt);
        return receipt ?? undefined;
      }
      let ref: MessageRef | undefined;
      try {
        ref = await this.channel.send(row.view, { key: row.id });
      } catch (error) {
        this.failed(row, (error as Error).message, stored);
        return undefined;
      }
      this.confirm(row, ref ?? null);
      if (ref !== undefined) {
        try {
          this.sent?.(row.view, ref);
        } catch {
          // Only bookkeeping: the message went out.
        }
      }
      return ref;
    } finally {
      this.sending.delete(row.id);
    }
  }

  /** A reply can arrive while even the receipt fallback is still unwritable. */
  taskOfReply(ref: MessageRef): string | undefined {
    for (const entry of this.accepted.values()) {
      if (entry.ref?.channelId === ref.channelId && entry.ref.id === ref.id) return entry.taskId;
    }
    return this.store.taskOfMessage(ref.id);
  }

  private receipt(id: string): MessageRef | null | undefined {
    const known = this.accepted.get(id);
    if (known) return known.ref;
    return this.store.getState<MessageRef | null>(`outbox.receipt:${id}`);
  }

  private confirm(row: OutboxRow, ref: MessageRef | null): void {
    try {
      this.store.confirmOutbox(row, ref);
    } catch {
      const failures = (this.accepted.get(row.id)?.failures ?? 0) + 1;
      this.accepted.set(row.id, { ref, failures, taskId: row.taskId });
      try {
        this.store.setState(`outbox.receipt:${row.id}`, ref);
        if (failures === 1)
          this.store.audit("send.receipt.error", { id: row.id, kind: row.view.kind });
      } catch {
        // Same-process retries still know the channel took it.
      }
      this.schedule(this.clock.now().getTime() + retryDelay(failures));
      return;
    }
    this.accepted.delete(row.id);
    this.localIds?.delete(row.id);
    if (row.attempts > 0) {
      try {
        this.store.audit("send.retried", { kind: row.view.kind, attempts: row.attempts });
      } catch {
        // An audit failure cannot undo delivery.
      }
    }
  }

  private failed(row: OutboxRow, message: string, stored: boolean): void {
    const now = this.clock.now().getTime();
    const attempts = row.attempts + 1;
    this.store.audit("send.error", { kind: row.view.kind, attempts, message });
    if (now - Date.parse(row.createdAt) >= OUTBOX_GIVE_UP_MS) {
      if (!this.store.updatePendingOutbox(row)) return;
      this.localIds?.delete(row.id);
      this.store.audit("send.dropped", { kind: row.view.kind, attempts, message });
      return;
    }
    const nextAt = now + retryDelay(attempts);
    try {
      const next = new Date(nextAt).toISOString();
      if (!stored) this.store.addOutbox({ ...row, attempts, nextAt: next, error: message });
      else this.store.updatePendingOutbox(row, { error: message, nextAt: next });
    } catch {
      return;
    }
    this.schedule(nextAt);
  }

  private schedule(at: number): void {
    if (!this.running || at >= this.timerAt) return;
    this.timer?.cancel();
    this.timerAt = at;
    const delay = Math.max(0, at - this.clock.now().getTime());
    this.timer = this.clock.after(delay, () => {
      this.timer = undefined;
      this.timerAt = Number.POSITIVE_INFINITY;
      void this.flush();
    });
  }

  /** Sends every due message (with `all`, every message) in order; schedules the next retry. */
  private async flush(all = false): Promise<void> {
    if (!this.running) return;
    let rows: OutboxRow[];
    try {
      rows = this.store.outbox(this.localIds);
    } catch {
      return;
    }
    const now = this.clock.now().getTime();
    let next = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      if (!this.running) return;
      const at = Date.parse(row.nextAt);
      if (!all && at > now) {
        next = Math.min(next, at);
        continue;
      }
      await this.attempt(row);
    }
    if (next !== Number.POSITIVE_INFINITY) this.schedule(next);
  }
}
