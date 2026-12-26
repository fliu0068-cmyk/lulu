// One current change per subject. Outbox acceptance and phone delivery have separate lifetimes.
import { createHash, randomUUID } from "node:crypto";
import type { MessageRef, View } from "@agentherd/protocol";
import type { Clock } from "./clock.ts";
import type { Outbox } from "./outbox.ts";
import type { OutboxRow, Store } from "./store.ts";

export interface Change {
  id: string;
  turn: string;
  change: string;
  summary: string;
  taskId?: string;
}
export interface Update extends Change {
  key: string;
  at: number;
  status: "pending" | "sending" | "accepted" | "unknown" | "resolved";
  attempt?: string;
  pageVersion?: string;
}
interface Journal {
  turns: Record<string, string>;
  updates: Record<string, Update>;
}
export class FollowUps {
  private readonly slot: string;
  private stopped = false;
  // Delivery clears the durable pickup proof. A same-process edit can still
  // recognize the subject, but only after rechecking the exact page version.
  private readonly acceptedPages = new Map<string, string>();
  private readonly store: Store;
  private readonly outbox: Outbox;
  private readonly clock: Clock;
  constructor(store: Store, outbox: Outbox, clock: Clock, binding: string) {
    this.store = store;
    this.outbox = outbox;
    this.clock = clock;
    if (!binding) throw Error("Missing follow-up binding");
    this.slot = "lulu.follow.v1:" + binding;
    this.write((j) => {
      for (const u of Object.values(j.updates)) {
        if (u.status === "sending") u.status = "unknown";
        if (u.status !== "pending") delete u.pageVersion;
      }
    });
  }
  private read(): Journal {
    return this.store.getState<Journal>(this.slot) ?? { turns: {}, updates: {} };
  }
  private write(fn: (journal: Journal) => void) {
    this.store.followTransaction(() => {
      const j = this.read();
      fn(j);
      // Keep only recent, settled task references. Never evict an outstanding delivery.
      const settled = Object.values(j.updates)
        .filter((u) => u.taskId && (u.status === "accepted" || u.status === "resolved"))
        .sort((a, b) => b.at - a.at);
      for (const u of settled.slice(128)) {
        delete j.updates[u.id];
        delete j.turns[u.id];
      }
      this.store.setState(this.slot, j);
    });
  }
  begin(taskId: string): string {
    const turn = randomUUID();
    this.write((j) => {
      const id = "task:" + taskId;
      j.turns[id] = turn;
      delete j.updates[id];
    });
    return turn;
  }
  cancel(taskId: string) {
    this.write((j) => {
      const id = "task:" + taskId;
      delete j.turns[id];
      delete j.updates[id];
    });
  }
  resolve(id: string, key?: string) {
    this.write((j) => {
      const u = j.updates[id];
      if (u && (!key || u.key === key)) {
        u.status = "resolved";
        u.summary = "";
        delete u.pageVersion;
      }
    });
  }
  current(): Update[] {
    if (this.stopped) return [];
    return Object.values(this.read().updates)
      .filter((u) => u.status !== "resolved")
      .sort((a, b) => b.at - a.at);
  }
  reference(ref: string) {
    return this.current().find((u) => createHash("sha256").update(u.key).digest("hex") === ref)?.id;
  }
  pending() {
    const pending = this.current().filter((u) => u.status === "pending");
    if (!pending.length) return [];
    const queued = new Set(
      this.store.outbox(new Set(pending.map((u) => u.key))).map((row) => row.id),
    );
    return pending.filter((u) => !queued.has(u.key));
  }
  // The paired adapter can bind one approved write to a completion. Do not
  // keep page contents, paths, transport credentials or a redeemable code.
  pageVersionFor?: (taskId: string) => string | undefined;
  pageEvidence(quotedKey?: string): Update[] {
    if (!this.pageVersionFor) return [];
    for (const u of this.current()) {
      if (quotedKey && u.key !== quotedKey) continue;
      if (!u.taskId || u.id !== "task:" + u.taskId || u.change !== "done") continue;
      const version =
        u.status === "accepted"
          ? this.acceptedPages.get(u.key)
          : u.status === "pending"
            ? u.pageVersion
            : undefined;
      if (version && this.pageVersionFor(u.taskId) === version)
        return [{ ...u, pageVersion: version }];
    }
    return [];
  }
  async publish(
    change: Change,
    view: View,
    advance?: () => boolean,
  ): Promise<MessageRef | undefined> {
    let row: OutboxRow | undefined;
    if (this.stopped) return;
    this.write((j) => {
      if (change.taskId && j.turns[change.id] !== change.turn) return;
      if (advance && !advance()) return;
      const previous = j.updates[change.id];
      if (
        previous?.status !== "resolved" &&
        previous?.turn === change.turn &&
        previous.change === change.change
      )
        return;
      let version: string | undefined;
      if (
        view.kind === "report" &&
        view.result === "done" &&
        change.change === "done" &&
        change.taskId &&
        change.taskId === view.taskId &&
        change.id === `task:${change.taskId}`
      ) {
        try {
          const proof = this.pageVersionFor?.(change.taskId);
          if (typeof proof === "string" && /^[a-f0-9]{64}$/.test(proof)) version = proof;
        } catch {
          // A missing or unreadable artifact must not discard the task result.
        }
      }
      row = this.outbox.prepare(view, change.taskId);
      row.id = "follow:" + row.id;
      j.updates[change.id] = {
        ...change,
        ...(version ? { pageVersion: version } : {}),
        summary: this.store.followSummary(change.summary),
        key: row.id,
        status: "pending",
        at: this.clock.now().getTime(),
      };
      this.store.addOutbox(row);
    });
    if (row) return this.outbox.attempt(row);
  }
  // Called inside the native send queue, immediately before the first network write.
  claim(key: string): string | undefined {
    if (this.stopped) return;
    let attempt: string | undefined;
    this.write((j) => {
      const u = Object.values(j.updates).find((x) => x.key === key);
      if (!u || u.status !== "pending") return;
      attempt = randomUUID();
      u.status = "sending";
      u.attempt = attempt;
    });
    return attempt;
  }
  owns(key: string, attempt: string) {
    return (
      !this.stopped &&
      this.current().some((u) => u.key === key && u.status === "sending" && u.attempt === attempt)
    );
  }
  settle(key: string, attempt: string, status: "accepted" | "pending" | "unknown") {
    if (this.stopped) return;
    this.write((j) => {
      const u = Object.values(j.updates).find((x) => x.key === key);
      if (
        !u ||
        u.attempt !== attempt ||
        (u.status !== "sending" && !(u.status === "unknown" && status === "accepted"))
      )
        return;
      u.status = status;
      if (status === "accepted") {
        u.summary = "";
        if (u.pageVersion) {
          this.acceptedPages.set(u.key, u.pageVersion);
          if (this.acceptedPages.size > 128) {
            const oldest = this.acceptedPages.keys().next().value;
            if (oldest) this.acceptedPages.delete(oldest);
          }
        }
      }
      if (status !== "pending") delete u.pageVersion;
      if (status === "pending") delete u.attempt;
    });
  }
  beforeRecovery?: () => Promise<void>;
  refreshPr?: (id: string) => Promise<boolean>;
  async recover(send: (u: Update) => void) {
    if (this.stopped || !this.pending().length) return;
    await this.beforeRecovery?.();
    for (const u of this.pending()) {
      if (this.stopped) return;
      if (u.id.startsWith("pr:")) {
        try {
          if (!(await this.refreshPr?.(u.id))) continue;
        } catch {
          continue;
        } // One unavailable repository cannot stall independent tasks.
      }
      if (this.stopped) return;
      const current = this.read().updates[u.id];
      if (current?.key === u.key && current.status === "pending") send(u);
    }
  }
  stop() {
    this.stopped = true;
    this.acceptedPages.clear();
    delete this.pageVersionFor;
  }
}
