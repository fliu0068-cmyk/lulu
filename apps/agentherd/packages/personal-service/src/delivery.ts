import type { Account } from "./inbox.ts";
import { matches } from "./inbox.ts";
import type { Reminders } from "./reminders.ts";
import type { PersonalStore } from "./store.ts";
import type { Timeline } from "./timeline.ts";
import type { Message } from "./types.ts";

export type DeliveryState =
  | "ready"
  | "submitting"
  | "accepted"
  | "unknown"
  | "rejected"
  | "cancelled";
export interface Part {
  owner: string;
  generation: number;
  message: string;
  seq: number;
  part: number;
  body: string;
  state: DeliveryState;
  attempts: number;
  serverId: string | null;
  seen: number;
}
export type Receipt = {
  state: "accepted" | "unknown" | "rejected";
  serverId?: string;
  credentialExpired?: boolean;
};
export type SendPart = (part: Readonly<Part>, signal: AbortSignal) => Promise<Receipt>;
type Choice = "send" | "skip" | "later";
export interface OpeningPolicy {
  eligible: (message: Message) => Choice;
  beginDelivery: (owner: string) => (message: Message) => Promise<Choice>;
}
export interface Route {
  available: () => boolean;
  send: SendPart;
  /** The personal adapter gates ordinary refusals on the captured reply context. */
  weixin?: boolean;
  /** A scheduled wake is allowed to submit only the newly published opening. */
  openingId?: string;
  /** An opening always needs a fresh, local check, including after lost context. */
  eligible?: (message: Message) => "send" | "skip" | "later";
  timeoutMs?: number;
}
export function validServerId(value: unknown) {
  return typeof value === "string" && /^[1-9]\d{0,19}$/u.test(value);
}
function normalize(result: Receipt): Receipt {
  if (
    result?.state === "accepted" &&
    (result.serverId === undefined || validServerId(result.serverId))
  )
    return result;
  if (result?.state === "rejected" && result.serverId === undefined) return result;
  return { state: "unknown" };
}

export class Delivery {
  readonly store: PersonalStore;
  readonly timeline: Timeline;
  private busy = new Set<string>();
  private readonly opening?: OpeningPolicy;
  private readonly reminders?: Reminders;
  constructor(
    store: PersonalStore,
    timeline: Timeline,
    opening?: OpeningPolicy,
    reminders?: Reminders,
  ) {
    this.store = store;
    this.timeline = timeline;
    this.opening = opening;
    this.reminders = reminders;
  }

  parts(owner: string, message: string) {
    return this.store.db
      .prepare(
        "SELECT * FROM personal_delivery WHERE owner=? AND message=? ORDER BY generation,part",
      )
      .all(owner, message) as unknown as Part[];
  }
  seen(owner: string, message: string) {
    this.store.write(() =>
      this.store.db
        .prepare("UPDATE personal_delivery SET seen=1 WHERE owner=? AND message=?")
        .run(owner, message),
    );
  }
  private claim(
    account: Account,
    route: Route,
    checked: Map<string, Choice>,
  ): Part | { check: Message } | undefined {
    const { owner, generation } = account;
    return this.store.write(() => {
      const { db } = this.store;
      const binding = this.store.binding(owner);
      if (
        !binding ||
        !matches(binding, account) ||
        binding.recovering ||
        binding.blocked ||
        !route.available()
      )
        return;
      this.reminders?.prepareDelivery(owner, route.openingId);
      const rows = db
        .prepare(`SELECT * FROM personal_delivery AS d WHERE owner=? AND generation=? AND state='ready'
        AND (? IS NULL OR message=?)
        AND NOT EXISTS(SELECT 1 FROM personal_delivery AS p WHERE p.owner=d.owner AND p.generation=d.generation
          AND p.message=d.message AND p.part<d.part AND p.state!='accepted')
        ORDER BY seq,part LIMIT 64`)
        .all(
          owner,
          generation,
          route.openingId ?? null,
          route.openingId ?? null,
        ) as unknown as Part[];
      for (const row of rows) {
        const message = this.timeline.get(owner, row.message);
        if (route.openingId !== undefined && message?.kind !== "opening") continue;
        let choice: "send" | "skip" | "later" = "send";
        if (!message || message.kind === "deleted" || row.seen) choice = "skip";
        else if (
          message.kind === "status" &&
          db
            .prepare(`SELECT 1 FROM personal_messages
          WHERE owner=? AND id=? AND eventKey GLOB 'assistant:appointment:*'`)
            .get(owner, row.message)
        ) {
          // A queued confirmation can be superseded by an unread cancellation.
          if (
            !this.reminders ||
            db
              .prepare(`SELECT 1 FROM personal_inbox WHERE owner=?
            AND status IN ('pending','held','processing') LIMIT 1`)
              .get(owner)
          )
            choice = "later";
        } else if (message.kind === "opening") {
          if (
            db
              .prepare(
                "SELECT 1 FROM personal_inbox WHERE owner=? AND status IN ('pending','held','processing') LIMIT 1",
              )
              .get(owner)
          )
            choice = "later";
          else if (
            db
              .prepare(`SELECT 1 FROM personal_messages WHERE owner=? AND id=?
            AND eventKey GLOB 'assistant:reminder:*'`)
              .get(owner, message.id)
          ) {
            // A transport override or a different profile cannot re-enable appointments.
            choice = route.eligible?.(message) ?? "send";
            if (choice === "send") choice = this.reminders?.eligible(message) ?? "later";
          } else {
            // A transport may narrow an owner's schedule. It cannot bypass a stale mandate.
            choice = this.opening?.eligible(message) ?? (route.eligible ? "send" : "later");
            if (choice === "send" && route.eligible) choice = route.eligible(message);
            if (choice === "send" && this.opening) {
              const result = checked.get(message.id);
              if (!result) return { check: message };
              choice = result;
            }
          }
        }
        if (choice === "skip") {
          db.prepare(
            "UPDATE personal_delivery SET state='cancelled' WHERE owner=? AND generation=? AND message=? AND state='ready'",
          ).run(owner, generation, row.message);
          continue;
        }
        if (choice !== "send") continue;
        const claimed = db
          .prepare(`UPDATE personal_delivery SET state='submitting',attempts=attempts+1,started=?
          WHERE owner=? AND generation=? AND message=? AND part=? AND state='ready'`)
          .run(this.store.now(), owner, generation, row.message, row.part);
        if (claimed.changes) return { ...row, state: "submitting", attempts: row.attempts + 1 };
      }
    });
  }
  private finish(part: Part, result: Receipt, expected: "submitting" | "unknown", weixin = false) {
    const { owner, generation, message } = part;
    return this.store.write(() => {
      const { db } = this.store;
      let receipt = normalize(result);
      if (
        receipt.serverId &&
        db
          .prepare("SELECT 1 FROM personal_delivery WHERE owner=? AND generation=? AND serverId=?")
          .get(owner, generation, receipt.serverId)
      )
        receipt = { state: "unknown" };
      const changed = db
        .prepare(`UPDATE personal_delivery SET state=?,serverId=?
        WHERE owner=? AND generation=? AND message=? AND part=? AND state=?`)
        .run(
          receipt.state,
          receipt.serverId ?? null,
          owner,
          generation,
          message,
          part.part,
          expected,
        );
      if (changed.changes && receipt.state === "rejected" && weixin && !receipt.credentialExpired) {
        this.reminders?.rejected(owner, generation, message);
      } else if (
        changed.changes &&
        receipt.state === "rejected" &&
        (expected === "submitting" || receipt.credentialExpired)
      ) {
        const blocked = db
          .prepare("UPDATE personal_bindings SET blocked=1 WHERE owner=? AND generation=?")
          .run(owner, generation);
        if (blocked.changes) this.store.changedFor(owner);
      }
      return receipt.state;
    });
  }

  async reconcile(
    account: Account,
    message: string,
    index: number,
    lookup: (part: Readonly<Part>) => Promise<Receipt>,
  ) {
    if (!matches(this.store.binding(account.owner), account)) throw Error("inactive binding");
    const part = this.parts(account.owner, message).find(
      (p) => p.generation === account.generation && p.part === index,
    );
    if (part?.state !== "unknown") return part?.state;
    return this.finish(part, await lookup(Object.freeze(part)), "unknown");
  }

  async flush(account: Account, route: Route, max = 32) {
    const { owner } = account;
    if (this.busy.has(owner)) return 0;
    this.busy.add(owner);
    let count = 0;
    try {
      const validate = this.opening?.beginDelivery(owner);
      const checked = new Map<string, Choice>();
      while (count < max) {
        const part = this.claim(account, route, checked);
        if (!part) break;
        if ("check" in part) {
          // Never hold SQLite across a page read. Reclaim from scratch after the await.
          const choice = validate ? await validate(part.check) : "later";
          if (!this.store.db.isOpen) break;
          checked.set(part.check.id, choice);
          continue;
        }
        count++;
        let response: Receipt;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeout = new Promise<Receipt>((resolve) => {
            timer = setTimeout(() => {
              controller.abort();
              resolve({ state: "unknown" });
            }, route.timeoutMs ?? 10_000);
          });
          response = await Promise.race([
            route.send(Object.freeze(part), controller.signal),
            timeout,
          ]);
        } catch {
          response = { state: "unknown" };
        } finally {
          clearTimeout(timer);
        }
        if (this.finish(part, response, "submitting", route.weixin) !== "accepted") break;
      }
    } finally {
      this.busy.delete(owner);
    }
    return count;
  }
}
