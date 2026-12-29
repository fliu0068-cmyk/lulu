import type { DatabaseSync } from "node:sqlite";
import type { Receipt } from "./delivery.ts";
import type { Account } from "./inbox.ts";
import { digest, type PersonalStore } from "./store.ts";

export const replyPeriod = 86_400_000;
// These are advisory thresholds for a warning, never provider quotas or send gates.
const nearDeadline = 15 * 60_000;
const highVolume = 8;
// The existing gate is monotonic per event: 0 permits, 1 is a refusal, 2 seals expiry.
const expiredGate = 2;
type Evidence = { at: number; id: string; checkpoint: number };
type WindowKey = { owner: string; scope: string; seq: number };
type Live = WindowKey & Evidence & { expiry?: "observed" | "saved" };
type Row = WindowKey & {
  at: number;
  accepted: number;
  uncertain: number;
  limited: number;
  lastCode: number | null;
  outcomeAt: number | null;
};
export interface ReplyStatus {
  state: "waiting" | "open" | "elapsed" | "limited" | "unknown";
  asOf: number;
  lastInboundAt: number | null;
  expiresAt: number | null;
  accepted: number;
  uncertain: number;
}

// Additive and optional. A detached copy or a database alone has no authority to send.
export function installReplyWindow(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS personal_reply_window (
    owner TEXT PRIMARY KEY, scope TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL,
    accepted INTEGER NOT NULL DEFAULT 0, uncertain INTEGER NOT NULL DEFAULT 0,
    limited INTEGER NOT NULL DEFAULT 0, lastCode INTEGER, outcomeAt INTEGER)`);
}

function scopeOf({ owner, sender, bot, generation }: Account) {
  return digest(JSON.stringify([owner, sender, bot, generation]));
}

/** The listener holds the credential. This ledger contains only evidence and counts. */
export class ReplyWindow {
  private readonly store: PersonalStore;
  private readonly live = new Map<string, Live>();
  private readonly pending = new WeakSet<WindowKey>();
  private readonly zone: string;
  private readonly listeners = new Map<string, { scope: string; ready: () => boolean }>();

  observe(account: Account, ready: () => boolean) {
    const view = { scope: scopeOf(account), ready };
    this.listeners.set(account.owner, view);
    return () => {
      if (this.listeners.get(account.owner) === view) this.listeners.delete(account.owner);
    };
  }

  /** Expose a read-only capability only to a turn on this active owner connection. */
  reader(owner: string, through: number) {
    const listener = this.listeners.get(owner);
    const current = () => {
      if (!listener || !this.store.db.isOpen || this.listeners.get(owner) !== listener)
        return false;
      const binding = this.store.binding(owner);
      return (
        !!binding &&
        scopeOf(binding) === listener.scope &&
        !binding.blocked &&
        !binding.recovering &&
        this.store.head(owner).latest === through
      );
    };
    if (!listener || !current()) return;
    return () => {
      if (!current()) throw Error("Weixin status unavailable");
      const view = this.snapshot(owner);
      const remainingMs =
        view.expiresAt === null || view.state === "unknown"
          ? null
          : Math.max(0, view.expiresAt - view.asOf);
      return {
        ...view,
        remainingMs,
        zone: this.zone,
        canAttempt: view.state === "open" && listener.ready(),
      };
    };
  }

  constructor(store: PersonalStore, zone: string) {
    this.store = store;
    this.zone = zone;
  }

  private row(owner: string) {
    return this.store.db
      .prepare("SELECT * FROM personal_reply_window WHERE owner=?")
      .get(owner) as unknown as Row | undefined;
  }

  // Status reads may notice expiry but never write to the database. Checkpoint
  // that observation on the next poll, submission check or listener transition.
  checkpointTime(owner: string, now: number) {
    const current = this.live.get(owner);
    if (
      !current ||
      current.expiry === "saved" ||
      (!current.expiry && now < current.at + replyPeriod)
    )
      return;
    current.expiry = "observed";
    this.store.write(() => {
      this.store.db
        .prepare(`UPDATE personal_reply_window SET limited=?
          WHERE owner=? AND scope=? AND seq=? AND limited<?`)
        .run(expiredGate, owner, current.scope, current.seq, expiredGate);
    });
    // A surrounding receive transaction may still roll back. A later check can
    // confirm the durable gate after commit or retry the same conditional update.
    if (!this.store.db.isTransaction) current.expiry = "saved";
  }

  detach(account: Account) {
    if (this.live.get(account.owner)?.scope !== scopeOf(account)) return;
    try {
      this.checkpointTime(account.owner, this.store.now());
    } finally {
      this.live.delete(account.owner);
    }
  }

  attach(account: Account, evidence: Evidence): boolean {
    const { owner, generation } = account;
    const { at, id, checkpoint } = evidence;
    const scope = scopeOf(account);
    const binding = this.store.binding(owner);
    if (
      !binding ||
      binding.blocked ||
      scopeOf(binding) !== scope ||
      !Number.isSafeInteger(at) ||
      !Number.isSafeInteger(at + replyPeriod) ||
      at < binding.since ||
      at > this.store.now() ||
      !Number.isSafeInteger(checkpoint) ||
      checkpoint < 1 ||
      typeof id !== "string" ||
      !/^[1-9]\d{0,19}$/u.test(id)
    )
      return false;
    const { db } = this.store;
    const event = `weixin:${generation}:${digest(JSON.stringify(["id", id]))}`;
    const actual = db
      .prepare(`SELECT m.seq FROM personal_messages m JOIN personal_inbox i USING(owner,seq)
      WHERE m.owner=? AND i.generation=? AND m.eventKey=? AND m.at=? AND m.source='weixin' AND m.kind='chat' AND i.status!='held'
      AND (i.reason IS NULL OR i.reason IN ('recovered','superseded','interrupted'))
      AND (SELECT MAX(seq) FROM personal_inbox WHERE owner=? AND generation=?)=?`)
      .get(owner, generation, event, at, owner, generation, checkpoint);
    if (!actual) return false;
    const seq = Number(actual.seq);
    this.checkpointTime(owner, this.store.now());
    const admitted = this.store.write(() => {
      installReplyWindow(db);
      const row = this.row(owner);
      if (row?.scope === scope) {
        if (row.at > at || (row.at === at && row.seq > seq)) return false;
        if (row.seq === seq) return row.at === at;
        // A delayed owner event can have a later local sequence than the true latest message.
        if (row.at === at) {
          const order = db
            .prepare("SELECT at,id FROM personal_receive_order WHERE owner=? AND generation=?")
            .get(owner, generation);
          if (!order || order.at !== at || order.id !== id) return false;
        }
      }
      if (!row || row.scope !== scope || row.limited || row.at + replyPeriod <= this.store.now()) {
        // Never drain stale desktop echoes and replies ahead of the fresh owner turn.
        // Openings have their own validity, cancellation and late-delivery policy.
        db.prepare(`UPDATE personal_delivery SET state='cancelled'
            WHERE owner=? AND generation=? AND state='ready' AND seq<? AND message IN
            (SELECT id FROM personal_messages WHERE owner=? AND kind!='opening')`).run(
          owner,
          generation,
          seq,
          owner,
        );
      }
      // Reset the gate and counts. Keep one refusal code and its time only for
      // this binding, separate from the public projection and the send decision.
      const refusal = row?.scope === scope && row.lastCode !== null ? row : undefined;
      db.prepare(`INSERT OR REPLACE INTO personal_reply_window
        (owner,scope,seq,at,lastCode,outcomeAt) VALUES(?,?,?,?,?,?)`).run(
        owner,
        scope,
        seq,
        at,
        refusal?.lastCode ?? null,
        refusal?.outcomeAt ?? null,
      );
      return true;
    });
    if (!admitted) return false;
    this.live.set(owner, { owner, scope, seq, id, at, checkpoint });
    this.checkpointTime(owner, Math.max(binding.checked, this.store.now()));
    return true;
  }

  snapshot(owner: string): ReplyStatus {
    const asOf = this.store.now();
    const current = this.live.get(owner);
    const binding = this.store.binding(owner);
    const empty: ReplyStatus = {
      state: "waiting",
      asOf,
      lastInboundAt: null,
      expiresAt: null,
      accepted: 0,
      uncertain: 0,
    };
    if (!current || !binding || binding.blocked || scopeOf(binding) !== current.scope) return empty;
    const row = this.row(owner);
    if (!row || row.scope !== current.scope || row.seq !== current.seq || row.at !== current.at)
      return { ...empty, state: "unknown" };
    const expiresAt = row.at + replyPeriod;
    if (row.limited === expiredGate)
      current.expiry = this.store.db.isTransaction ? "observed" : "saved";
    if (asOf >= expiresAt) current.expiry ??= "observed";
    const state =
      asOf >= expiresAt
        ? "elapsed"
        : asOf < row.at || current.expiry
          ? "unknown"
          : row.limited
            ? "limited"
            : "open";
    return {
      state,
      asOf,
      lastInboundAt: row.at,
      expiresAt,
      accepted: row.accepted,
      uncertain: row.uncertain,
    };
  }

  allows(account: Account, evidence: Evidence) {
    const live = this.live.get(account.owner);
    if (
      !live ||
      live.scope !== scopeOf(account) ||
      live.at !== evidence.at ||
      live.id !== evidence.id ||
      live.checkpoint !== evidence.checkpoint
    )
      return false;
    this.checkpointTime(account.owner, this.store.now());
    return (
      !this.store.binding(account.owner)?.recovering &&
      this.snapshot(account.owner).state === "open"
    );
  }

  begin(account: Account, evidence: Evidence) {
    return this.store.write(() => {
      if (!this.allows(account, evidence)) return;
      const live = this.live.get(account.owner);
      if (!live) return;
      const { owner, scope, seq } = live;
      const changed = this.store.db
        .prepare(`UPDATE personal_reply_window SET uncertain=uncertain+1
        WHERE owner=? AND scope=? AND seq=? AND limited=0`)
        .run(owner, scope, seq);
      if (!changed.changes) return;
      const ticket = Object.freeze({ owner, scope, seq, generation: account.generation });
      this.pending.add(ticket);
      return ticket;
    });
  }

  finish(ticket: WindowKey & { generation: number }, receipt: Receipt, code?: number) {
    if (!this.pending.delete(ticket) || !this.store.db.isOpen || receipt.state === "unknown")
      return;
    const { owner, scope, seq, generation } = ticket;
    this.store.write(() => {
      const { db } = this.store;
      if (
        receipt.serverId &&
        db
          .prepare(`SELECT 1 FROM personal_delivery
        WHERE owner=? AND generation=? AND serverId=?`)
          .get(owner, generation, receipt.serverId)
      )
        return;
      const refused = receipt.state === "rejected";
      db.prepare(`UPDATE personal_reply_window SET uncertain=uncertain-1, accepted=accepted+?,
        limited=MAX(limited,?), lastCode=CASE WHEN ? THEN ? ELSE lastCode END,
        outcomeAt=CASE WHEN ? THEN ? ELSE outcomeAt END
        WHERE owner=? AND scope=? AND seq=? AND uncertain>0`).run(
        refused ? 0 : 1,
        refused ? 1 : 0,
        refused ? 1 : 0,
        Number.isSafeInteger(code) ? (code ?? null) : null,
        refused ? 1 : 0,
        this.store.now(),
        owner,
        scope,
        seq,
      );
    });
  }

  warning(owner: string, due: number, planned?: (remaining: number) => boolean) {
    const view = this.snapshot(owner);
    if (view.state === "limited")
      return "微信刚拒收了消息，到时可能发不出去。请在提醒前 24 小时内从微信给我发一句话。";
    if (view.state === "elapsed")
      return "微信回复窗口已过，到时可能收不到提醒。请在提醒前 24 小时内从微信给我发一句话。";
    if (view.state !== "open" || view.expiresAt === null)
      return "目前无法确认微信能否送达。请在提醒前 24 小时内从微信给我发一句话。";
    if (due >= view.expiresAt - nearDeadline) {
      const end = new Intl.DateTimeFormat("zh-CN", {
        timeZone: this.zone,
        dateStyle: "medium",
        timeStyle: "short",
      }).format(view.expiresAt);
      const risk = due >= view.expiresAt ? "超出" : "接近";
      return `微信回复窗口预计到 ${end}（${this.zone}），提醒时间${risk}这个期限，可能收不到。请在提醒前 24 小时内从微信给我发一句话。`;
    }
    const listener = this.listeners.get(owner);
    if (listener && !listener.ready())
      return "目前微信还不能发送，到时可能收不到提醒。请在设置中查看微信状态。";
    const remaining = highVolume - view.accepted - view.uncertain;
    if (remaining <= 0) return "这轮连续发出的微信较多，到时可能受限。你可以先在微信里给我发句话。";
    if (planned?.(remaining))
      return "算上待发消息和提醒，这轮预计要发的微信较多，到时可能受限。你可以在提醒前从微信给我发句话。";
    return "";
  }
}
