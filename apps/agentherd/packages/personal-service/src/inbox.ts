import type { DatabaseSync } from "node:sqlite";
import type { Actions } from "./actions.ts";
import { defersMail } from "./mail-policy.ts";
import { digest, key, type PersonalStore } from "./store.ts";
import type { Timeline } from "./timeline.ts";
import type { Message } from "./types.ts";

export const receiveContinuityMs = 600_000;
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
  /** Keep the recovery barrier closed until all available pages have drained. */
  more?: boolean;
};

// The cursor orders commits. Provider time and decimal ID order the owner's intent.
// Keep the latter across page boundaries, even if no reply credential is available.
type Position = { at: number; id?: string | null };
function numeric(id: Position["id"]) {
  return typeof id === "string" && /^[1-9]\d{0,19}$/u.test(id) ? BigInt(id) : undefined;
}
function compare(a: Position, b: Position) {
  if (a.at !== b.at) return a.at - b.at;
  const left = numeric(a.id);
  const right = numeric(b.id);
  if (left === undefined || right === undefined) return undefined;
  return left === right ? 0 : left < right ? -1 : 1;
}
export function installReceiveOrder(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS personal_receive_order (
    owner TEXT PRIMARY KEY, generation INTEGER NOT NULL, at INTEGER NOT NULL, id TEXT, through INTEGER NOT NULL)`);
}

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
  late?: boolean;
};
export class Inbox {
  readonly store: PersonalStore;
  readonly timeline: Timeline;
  readonly actions: Actions;
  private readonly compareDesktopTime: boolean;
  private readonly requireDrain: boolean;
  constructor(
    store: PersonalStore,
    timeline: Timeline,
    actions: Actions,
    compareDesktopTime = false,
    requireDrain = false,
  ) {
    this.store = store;
    this.timeline = timeline;
    this.actions = actions;
    this.compareDesktopTime = compareDesktopTime;
    this.requireDrain = requireDrain;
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
      db.prepare(`INSERT INTO personal_bindings(owner,bot,sender,generation,since,checked,recovering)
        VALUES(?,?,?,?,?,?,?)`).run(
        owner,
        bot,
        sender,
        generation,
        since,
        since,
        Number(this.requireDrain),
      );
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
    // A missing ID cannot authorize a new operation. A direct, unquoted stop
    // from the verified owner can still cancel work without a provider.
    const mayStop =
      !reason ||
      (reason === "weak identifier" &&
        input.originalRef === undefined &&
        input.at <= this.store.now());
    const stop = !!input.stop || (mayStop && stopLine.test(input.text.trim()));
    // A late question is history only. A clear stop can always narrow outstanding work.
    const late = input.late && !stop;
    if (!late) db.prepare("UPDATE personal_owners SET latest=? WHERE owner=?").run(m.seq, owner);
    db.prepare(`INSERT INTO personal_inbox(owner,seq,status,actionable,reason,originalRef,generation)
      VALUES(?,?,?,?,?,?,?)`).run(
      owner,
      m.seq,
      stop ? "stopped" : reason ? "held" : late ? "resolved" : "pending",
      stop || reason || late ? 0 : 1,
      reason ?? (late ? "superseded" : null),
      input.originalRef ?? null,
      input.generation ?? null,
    );
    if (stop) {
      const started =
        this.actions.stop(owner, m.seq) ??
        db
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
    } else if (late && !reason) {
      // The late text may still restrict work prepared before this page arrived.
      const note = this.actions.assess(owner, m.seq, "uncertain");
      if (note) this.timeline.publish(owner, `hold:${m.id}`, note, "status", m.id);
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
    } else if (defersMail(input.text)) {
      // Keep the private instruction actionable. Its mail restriction must outlive
      // batching, failure, restart and an unrelated reply from either device.
      this.actions.holdMail(owner, m.seq);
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

  private desktopTime(owner: string, generation: number) {
    // A bound desktop input always queues a first sync part in the same transaction.
    // Its generation survives cancellation and restart, even on existing profiles.
    const row = this.store.db
      .prepare(`SELECT m.at FROM personal_messages m JOIN personal_inbox USING(owner,seq)
        WHERE m.owner=? AND m.source='desktop' AND EXISTS (
          SELECT 1 FROM personal_delivery d
          WHERE d.owner=m.owner AND d.generation=? AND d.message=m.id AND d.part=0)
        ORDER BY m.seq DESC LIMIT 1`)
      .get(owner, generation);
    return row && Number(row.at);
  }

  private receivedOrder(owner: string, generation: number) {
    const { db } = this.store;
    installReceiveOrder(db);
    const row = db
      .prepare("SELECT at,id,through FROM personal_receive_order WHERE owner=? AND generation=?")
      .get(owner, generation);
    if (row && row.through === this.receivedCheckpoint(owner, generation))
      return { at: Number(row.at), id: row.id === null ? undefined : String(row.id) };
    // An earlier build did not record the numeric tie-break. Never guess on a tie.
    const prior = db
      .prepare(`SELECT MAX(at) AS at FROM personal_messages JOIN personal_inbox USING(owner,seq)
      WHERE owner=? AND generation=?`)
      .get(owner, generation);
    return prior?.at == null ? undefined : { at: Number(prior.at), id: undefined };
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
      this.store.replyWindow.checkpointTime(owner, now);
      const received: Message[] = [];
      const messages = batch.messages.filter(
        (m) =>
          m.sender === b.sender &&
          m.bot === b.bot &&
          m.direct &&
          Number.isSafeInteger(m.at) &&
          m.at >= b.since &&
          m.at <= now + 60000 &&
          typeof m.text === "string" &&
          m.text.trim(),
      );
      // Place uncertain ties last so a weak receipt cannot silently release a turn.
      messages.sort(
        (a, b) =>
          compare(a, b) ??
          Number(numeric(a.id) === undefined) - Number(numeric(b.id) === undefined),
      );
      let latest = messages.length ? this.receivedOrder(owner, generation) : undefined;
      const desktopAt =
        messages.length && this.compareDesktopTime
          ? this.desktopTime(owner, generation)
          : undefined;
      for (const m of messages) {
        const withinGap =
          (b.recovering === 1 || now - b.checked > receiveContinuityMs) &&
          m.at >= b.checked &&
          m.at <= now;
        if (m.at < now - receiveContinuityMs && !withinGap) continue;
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
        // A missing phone tie-break can still hold this row. It cannot make an
        // otherwise verified question newer than a strictly later desktop input.
        const beforeDesktop =
          desktopAt !== undefined &&
          m.at < desktopAt &&
          !reason &&
          m.text.length <= maxInput.weixin;
        const order = latest ? compare(m, latest) : 1;
        const uncertain = order === undefined && !stopLine.test(m.text.trim());
        const input = this.insert(owner, {
          source: "weixin",
          eventKey,
          at: m.at,
          generation,
          text: m.text,
          replyTo,
          reason: reason ?? (uncertain ? "uncertain order" : undefined),
          originalRef: m.quote,
          late: beforeDesktop || (order !== undefined && order < 0),
        });
        if (input) {
          received.push(input);
          if (order === undefined || order > 0)
            latest = {
              at: m.at,
              id: order !== undefined && numeric(m.id) !== undefined ? m.id : undefined,
            };
        }
        // A delayed project command can predate checked and still arrive for
        // the first time on the page that closes the recovery barrier.
        const projectBacklog = b.recovering && m.text.startsWith("/project ");
        if (input && (withinGap || projectBacklog) && !reason && !stopLine.test(m.text.trim())) {
          // Recovered owner text can inform the conversation, but cannot recreate old effects.
          db.prepare(
            "UPDATE personal_inbox SET actionable=0,reason='recovered' WHERE owner=? AND seq=? AND status='pending'",
          ).run(owner, input.seq);
        }
      }
      if (received.length && latest)
        db.prepare(`INSERT OR REPLACE INTO personal_receive_order(owner,generation,at,id,through)
          VALUES(?,?,?,?,?)`).run(
          owner,
          generation,
          latest.at,
          latest.id ?? null,
          received[received.length - 1].seq,
        );
      const needsDrain =
        this.requireDrain &&
        batch.messages.length > 0 &&
        (!!b.recovering || now - b.checked > receiveContinuityMs);
      const more = !!batch.more || needsDrain;
      db.prepare("UPDATE personal_bindings SET cursor=?,recovering=?,checked=? WHERE owner=?").run(
        batch.next,
        more ? 1 : 0,
        more ? b.checked : now,
        owner,
      );
      if (!!b.recovering !== more) this.store.changedFor(owner);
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
  /** A second domain is still unsettled after applying restrictions in this transaction. */
  holdResolved(owner: string, seq: number) {
    const { db } = this.store;
    if (
      !db.isTransaction ||
      db
        .prepare(
          "UPDATE personal_inbox SET status='processing',actionable=0 WHERE owner=? AND seq=? AND status='resolved'",
        )
        .run(owner, seq).changes !== 1
    )
      throw Error("missing joint decision");
    this.resolve(owner, seq, "uncertain");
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
