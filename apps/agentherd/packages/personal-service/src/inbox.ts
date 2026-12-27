import type { Actions } from "./actions.ts";
import { digest, key, type PersonalStore } from "./store.ts";
import type { Timeline } from "./timeline.ts";
import type { Message } from "./types.ts";

export type Account = { owner: string; bot: string; sender: string; generation: number };
export type Inbound = {
  id?: string;
  at: number;
  sender: string;
  bot: string;
  direct: boolean;
  text: string;
  quote?: string;
  media?: boolean;
  transcribed?: boolean;
};
export type Batch = Account & {
  previous: string;
  next: string;
  continuous: boolean;
  messages: readonly Inbound[];
  /** True only after the poller has drained all available pages. */
  more?: boolean;
};

export function matches(binding: Account | undefined, account: Account) {
  return (
    binding &&
    binding.owner === account.owner &&
    binding.bot === account.bot &&
    binding.generation === account.generation &&
    binding.sender === account.sender
  );
}

// Only standalone controls take a model-free fast path. A quotation or longer sentence
// goes through interpretation, with external actions already on hold.
const stopLine =
  /^(?:请)?(?:算了[，, ]*)?(?:停下|停止|取消|先停一下|(?:先)?(?:别|不要)发(?:了|那封邮件|这封邮件)?|取消发送)[。！!\s]*$/u;
const maxInput = { desktop: 8000, weixin: 3000 };
type Input = {
  text: string;
  source: "desktop" | "weixin";
  eventKey: string;
  at: number;
  replyTo?: string;
  generation?: number;
  reason?: string;
  stop?: boolean;
  originalRef?: string;
};
export class Inbox {
  readonly store: PersonalStore;
  readonly timeline: Timeline;
  readonly actions: Actions;
  constructor(store: PersonalStore, timeline: Timeline, actions: Actions) {
    this.store = store;
    this.timeline = timeline;
    this.actions = actions;
  }

  bind(account: Account, since = this.store.now()) {
    const { owner, generation, sender, bot } = account;
    for (const v of [owner, sender, bot]) key(v);
    if (
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      !Number.isSafeInteger(since) ||
      since > this.store.now()
    )
      throw Error("invalid binding");
    this.store.write(() => {
      this.store.ensure(owner);
      if (matches(this.binding(owner), account)) return;
      if (generation <= this.store.head(owner).generation) throw Error("obsolete binding");
      const { db } = this.store;
      const prior = db
        .prepare("SELECT owner FROM personal_bindings WHERE bot=? OR owner=?")
        .all(bot, owner);
      for (const { owner: former } of prior) {
        const old = String(former);
        db.prepare("DELETE FROM personal_bindings WHERE owner=?").run(old);
        db.prepare(
          "UPDATE personal_delivery SET state='cancelled' WHERE owner=? AND state='ready'",
        ).run(old);
        db.prepare(
          "UPDATE personal_inbox SET status='stopped',actionable=0 WHERE owner=? AND generation IS NOT NULL AND status IN ('pending','processing','held')",
        ).run(old);
        this.actions.stop(old, this.store.head(old).latest);
        db.prepare("DELETE FROM personal_devices WHERE owner=?").run(old);
        db.prepare("DELETE FROM personal_pairs WHERE owner=?").run(old);
        this.store.changedFor(old);
      }
      db.prepare("UPDATE personal_owners SET generation=? WHERE owner=?").run(generation, owner);
      db.prepare(`INSERT INTO personal_bindings(owner,bot,sender,generation,since,checked)
        VALUES(?,?,?,?,?,?)`).run(owner, bot, sender, generation, since, since);
      this.store.changedFor(owner);
    });
  }
  binding(owner: string) {
    return this.store.binding(owner);
  }
  /** A lost listener must close the barrier even after an outbound rejection. */
  suspend(account: Account) {
    this.store.write(() => {
      if (!matches(this.binding(account.owner), account)) throw Error("inactive binding");
      this.store.db
        .prepare("UPDATE personal_bindings SET recovering=1 WHERE owner=?")
        .run(account.owner);
      this.store.changedFor(account.owner);
    });
  }
  cursor(owner: string) {
    return this.binding(owner)?.cursor;
  }
  /** A receipt checkpoint advances on direct input, never on empty polls or desktop turns. */
  receivedCheckpoint(owner: string, generation: number) {
    const row = this.store.db
      .prepare("SELECT MAX(seq) AS seq FROM personal_inbox WHERE owner=? AND generation=?")
      .get(owner, generation);
    return Number(row?.seq ?? 0);
  }
  hasReceivedId(owner: string, generation: number, id: string) {
    const event = `weixin:${generation}:${digest(JSON.stringify(["id", id]))}`;
    return !!this.timeline.findEvent(owner, event);
  }
  private insert(owner: string, input: Input): Message | undefined {
    const { db } = this.store;
    const fingerprint = digest(
      JSON.stringify([input.text, input.replyTo, input.originalRef, input.stop ?? false]),
    );
    const old = this.timeline.findEvent(owner, input.eventKey);
    if (old) {
      if (old.fingerprint !== fingerprint) throw Error("input key collision");
      return;
    }
    const m = this.timeline.append(owner, { ...input, role: "owner", fingerprint });
    const oversized = input.text.length > maxInput[input.source];
    const reason = oversized ? "too long" : input.reason;
    const stop = !!input.stop || (!reason && stopLine.test(input.text.trim()));
    db.prepare("UPDATE personal_owners SET latest=? WHERE owner=?").run(m.seq, owner);
    db.prepare(`INSERT INTO personal_inbox(owner,seq,status,actionable,reason,originalRef,generation)
      VALUES(?,?,?,?,?,?,?)`).run(
      owner,
      m.seq,
      stop ? "stopped" : reason ? "held" : "pending",
      stop || reason ? 0 : 1,
      reason ?? null,
      input.originalRef ?? null,
      input.generation ?? null,
    );
    if (stop) {
      this.actions.stop(owner, m.seq);
      const started = db
        .prepare(
          "SELECT state FROM personal_actions WHERE owner=? AND stopped=1 AND state IN ('accepted','unknown','submitting') ORDER BY started DESC LIMIT 1",
        )
        .get(owner);
      const status =
        started?.state === "accepted"
          ? "已停止后续操作。之前的请求已受理，无法撤回，是否送达未知。"
          : started
            ? "已停止后续操作。之前的请求已提交，结果待核对。"
            : "已停止尚未提交的操作。";
      this.timeline.publish(owner, `stop:${m.id}`, status, "status", m.id);
    } else if (reason) {
      this.timeline.publish(
        owner,
        `hold:${m.id}`,
        oversized
          ? "消息太长，未按前半段执行。请拆分后重发。"
          : "这条消息的来源或引用需要核对，相关操作已暂停。",
        "status",
        m.id,
      );
    }
    return m;
  }
  desktop(owner: string, requestId: string, text: string, replyTo?: string, stop = false) {
    const item = this.store.write(() => {
      this.store.ensure(owner);
      return this.insert(owner, {
        source: "desktop",
        eventKey: `desktop:${key(requestId)}`,
        text,
        at: this.store.now(),
        replyTo,
        stop,
      });
    });
    this.actions.abortStopped(owner);
    return item;
  }

  receive(batch: Batch) {
    const result = this.store.write(() => {
      const { owner, generation } = batch;
      const b = this.binding(owner);
      if (!b || !matches(b, batch) || b.blocked) throw Error("inactive binding");
      const { db } = this.store;
      if (batch.previous !== b.cursor && batch.next === b.cursor && batch.continuous) return [];
      if (!batch.continuous || batch.previous !== b.cursor) {
        this.suspend(batch);
        return [];
      }
      const now = this.store.now();
      const received: Message[] = [];
      for (const m of batch.messages) {
        if (
          m.sender !== b.sender ||
          m.bot !== b.bot ||
          !m.direct ||
          !Number.isSafeInteger(m.at) ||
          m.at < b.since ||
          m.at > now + 60000 ||
          typeof m.text !== "string" ||
          !m.text.trim()
        )
          continue;
        const withinGap =
          (b.recovering === 1 || now - b.checked > 600_000) && m.at >= b.checked && m.at <= now;
        if (m.at < now - 600_000 && !withinGap) continue;
        const stable = typeof m.id === "string" && !!m.id.trim() && m.id.length <= 256;
        const token = stable ? ["id", m.id] : ["weak", m.at, digest(m.text)];
        const eventKey = `weixin:${generation}:${digest(JSON.stringify(token))}`;
        const replyTo =
          m.quote !== undefined
            ? this.timeline.reference(owner, generation, m.quote)?.id
            : undefined;
        const reason =
          m.media || m.transcribed
            ? "not owner text"
            : m.quote !== undefined && !replyTo
              ? "unavailable quote"
              : !stable
                ? "weak identifier"
                : m.at > now
                  ? "future input"
                  : undefined;
        const input = this.insert(owner, {
          source: "weixin",
          eventKey,
          at: m.at,
          generation,
          text: m.text,
          replyTo,
          reason,
          originalRef: m.quote,
        });
        if (input) received.push(input);
        if (input && withinGap && !reason && !stopLine.test(m.text.trim())) {
          // Recovered owner text can inform the conversation, but cannot recreate old effects.
          db.prepare(
            "UPDATE personal_inbox SET actionable=0,reason='recovered' WHERE owner=? AND seq=? AND status='pending'",
          ).run(owner, input.seq);
        }
      }
      db.prepare("UPDATE personal_bindings SET cursor=?,recovering=?,checked=? WHERE owner=?").run(
        batch.next,
        batch.more ? 1 : 0,
        batch.more ? b.checked : now,
        owner,
      );
      if (!!b.recovering !== !!batch.more) this.store.changedFor(owner);
      return received;
    });
    this.actions.abortStopped(batch.owner);
    return result;
  }

  pending(owner: string) {
    return this.store.db
      .prepare(
        "SELECT seq,status,reason,actionable FROM personal_inbox WHERE owner=? AND status IN ('pending','processing','held') ORDER BY seq",
      )
      .all(owner) as { seq: number; status: string; reason: string | null; actionable: number }[];
  }
  /** A superseded or interrupted model request never regains permission to act. */
  holdInterrupted(owner: string, seq: number, superseded = false) {
    this.store.write(() => {
      const changed = this.store.db
        .prepare(`UPDATE personal_inbox SET actionable=0
        WHERE owner=? AND seq=? AND status IN ('pending','processing')`)
        .run(owner, seq);
      if (!changed.changes) return;
      this.resolve(owner, seq, "uncertain");
      const original = this.timeline.at(owner, seq);
      if (original && original.kind !== "deleted")
        this.timeline.publish(
          owner,
          `interrupted:${original.id}`,
          superseded
            ? "已收到更新的消息，上个回答已暂停，未自动重试。"
            : "上次回答中断了，未自动重试。需要继续时请重新提问。",
          "status",
          original.id,
        );
    });
  }
  resolve(owner: string, seq: number, decision: "unrelated" | "stop" | "uncertain") {
    this.store.write(() => {
      const { db } = this.store;
      const row = db
        .prepare("SELECT * FROM personal_inbox WHERE owner=? AND seq=?")
        .get(owner, seq);
      if (!row || row.status === "stopped" || row.status === "resolved") return;
      if (decision === "stop") this.actions.stop(owner, seq);
      else if (decision === "unrelated")
        db.prepare("UPDATE personal_inbox SET status='resolved' WHERE owner=? AND seq=?").run(
          owner,
          seq,
        );
      else {
        if (row.status === "held" && row.reason !== "meaning unresolved") return;
        this.actions.assess(owner, seq, "uncertain");
        db.prepare(
          "UPDATE personal_inbox SET status='held',reason='meaning unresolved' WHERE owner=? AND seq=?",
        ).run(owner, seq);
      }
    });
    this.actions.abortStopped(owner);
  }
}
