// Live sessions and their state (docs/spec/03-agents.md "Session states"). Every change is
// stored and emitted.

import type { SessionState } from "@agentherd/protocol";
import type { Clock } from "./clock.ts";
import type { SessionRow, Store } from "./store.ts";

export type SessionListener = (row: SessionRow, previous: SessionState | null) => void;

export class Registry {
  private readonly sessions = new Map<string, SessionRow>();
  private readonly listeners = new Set<SessionListener>();

  private readonly store: Store;
  private readonly clock: Clock;

  private readonly owner: string | undefined;

  constructor(store: Store, clock: Clock, owner?: string) {
    this.owner = owner;
    this.store = store;
    this.clock = clock;
  }

  add(id: string, profileId: string, cwd: string): SessionRow {
    const now = this.clock.now().toISOString();
    const row: SessionRow = {
      id,
      profileId,
      cwd,
      state: "starting",
      createdAt: now,
      updatedAt: now,
    };
    if (!this.store.upsertSession(row, this.owner)) throw Error("session runner ownership changed");
    this.sessions.set(id, row);
    for (const l of this.listeners) l(row, null);
    return row;
  }

  set(id: string, state: SessionState): void {
    const row = this.sessions.get(id);
    if (row === undefined || row.state === state) return;
    // `ended` is final.
    if (row.state === "ended") return;
    const previous = row.state;
    const updatedAt = this.clock.now().toISOString();
    if (!this.store.upsertSession({ ...row, state, updatedAt }, this.owner)) return;
    row.state = state;
    row.updatedAt = updatedAt;
    for (const l of this.listeners) l({ ...row }, previous);
  }

  get(id: string): SessionRow | undefined {
    const row = this.sessions.get(id);
    return row === undefined ? undefined : { ...row };
  }

  list(): SessionRow[] {
    return [...this.sessions.values()].map((r) => ({ ...r }));
  }

  onChange(listener: SessionListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
