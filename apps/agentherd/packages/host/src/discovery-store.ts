import { createHash } from "node:crypto";
import type { Store } from "@agentherd/core";
import type { DiscoveryCheck, DiscoveryItem, DiscoveryView } from "./api.ts";

type Journal = Pick<DiscoveryView, "enabled" | "nextAt" | "paused" | "items" | "last" | "studies">;
const ACTIVE = "lulu.discovery.v1.active";
const KEEP = 64;

/** A different channel can append to the same legacy, unscoped history. */
export function leaveDiscoveryProfile(db: Store) {
  db.setState(ACTIVE, { scope: "other-channel", since: Date.now() });
}

/** Host owns one writer per running profile. Each change is one SQLite upsert.
 * Keep the binding out of the renderer and keep past profiles out of a new check. */
export class DiscoveryStore {
  private readonly db: Store;
  private readonly key: string;
  readonly since: number;
  state: Journal;

  constructor(db: Store, identity: string) {
    this.db = db;
    const scope = createHash("sha256").update(identity).digest("hex");
    this.key = `lulu.discovery.v1:${scope}`;
    const active = db.getState<{ scope: string; since: number }>(ACTIVE);
    this.since = !active ? 0 : active.scope === scope ? active.since : Date.now() + 1;
    const saved = db.getState<Journal>(this.key);
    if (
      saved !== undefined &&
      (!Array.isArray(saved?.items) ||
        (saved.studies !== undefined && !Array.isArray(saved.studies)) ||
        !Array.isArray(saved?.paused) ||
        !saved.items.every(
          (item) => item && typeof item.id === "string" && Array.isArray(item.basis),
        ) ||
        !saved.paused.every((p) => p && typeof p.topic === "string"))
    )
      throw Error("invalid discovery history");
    // Treat only a literal opt-in with an intact schedule as enabled.
    this.state = saved
      ? {
          ...saved,
          enabled:
            saved.enabled === true &&
            typeof saved.nextAt === "string" &&
            Number.isFinite(Date.parse(saved.nextAt)),
        }
      : { enabled: false, paused: [], items: [] };
    if (active?.scope !== scope) {
      // Old turns and notes have no binding field. After a change, do not
      // consume the other profile's history or silently restart discoveries.
      if (this.state.enabled) this.save({ enabled: false, nextAt: undefined });
      db.setState(ACTIVE, { scope, since: this.since });
    }
  }

  save(patch: Partial<Journal>): void {
    const next = { ...this.state, ...patch };
    this.db.setState(this.key, next);
    this.state = next;
  }

  paused(topic: string): boolean {
    return this.state.paused.some((p) => p.topic === topic);
  }

  item(id: string) {
    return this.state.items.find((item) => item.id === id);
  }

  finish(last: DiscoveryCheck, item?: DiscoveryItem): void {
    const items = item
      ? [item, ...this.state.items.filter((row) => row.id !== item.id)]
      : this.state.items;
    // Do not evict an explicit resolution to make room for ordinary history.
    let kept = 0;
    this.save({ last, items: items.filter((row) => row.resolved || ++kept <= KEEP) });
  }
}
