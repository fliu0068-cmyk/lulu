import type { DatabaseSync } from "node:sqlite";
import { type Account, matches, receiveContinuityMs } from "./inbox.ts";
import { ownerSpan } from "./interest-evidence.ts";
import { minute } from "./presence.ts";
import {
  appointmentTime,
  isSummary,
  labelLateParts,
  lateAllowance,
  pendingReminders,
  pendingReports,
  plannedReminderParts,
  retireUnsent,
  summarize,
} from "./reminder-delivery.ts";
import { digest, key, type PersonalStore } from "./store.ts";
import type { Timeline } from "./timeline.ts";
import type { Message } from "./types.ts";

type Span = readonly [number, number];
type Target = { id: string; revision: number };
export type ReminderDecision =
  | { op: "unrelated" }
  | { op: "uncertain" }
  | { op: "schedule"; span: Span; body: Span; due: number }
  | { op: "reschedule"; span: Span; target: Target; due: number }
  | { op: "cancel"; span: Span; target: Target };

export interface ReminderOptions {
  owner: string;
  zone: string;
  /** A trusted, tool-free interpretation of one whole, admitted owner instruction. */
  interpret: (request: {
    input: Readonly<Message>;
    zone: string;
    targets: readonly Readonly<Target & { due: number; text: string }>[];
    signal: AbortSignal;
  }) => Promise<ReminderDecision>;
}

export type Reminder = Target & {
  owner: string;
  generation: number;
  source: string;
  seq: number;
  bodyVersion: number;
  start: number;
  end: number;
  zone: string;
  due: number;
  occurrence: string;
  message: string | null;
  reviewed: number;
  cancelledBy: number | null;
  reason: string | null;
};

export function installReminders(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS personal_reminders (
    owner TEXT NOT NULL, generation INTEGER NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
    source TEXT NOT NULL, seq INTEGER NOT NULL, bodyVersion INTEGER NOT NULL,
    start INTEGER NOT NULL, end INTEGER NOT NULL, zone TEXT NOT NULL, due INTEGER NOT NULL,
    occurrence TEXT NOT NULL, message TEXT, reviewed INTEGER NOT NULL, cancelledBy INTEGER, reason TEXT,
    PRIMARY KEY(owner,id,revision), UNIQUE(owner,source), UNIQUE(owner,occurrence), UNIQUE(owner,message),
    FOREIGN KEY(owner,id) REFERENCES personal_messages(owner,id),
    FOREIGN KEY(owner,source) REFERENCES personal_messages(owner,id),
    FOREIGN KEY(owner,message) REFERENCES personal_messages(owner,id));
    CREATE UNIQUE INDEX IF NOT EXISTS personal_reminder_current
      ON personal_reminders(owner,id) WHERE reason IS NULL;`);
}

export function hasReminders(db: DatabaseSync) {
  return !!db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='personal_reminders'")
    .get();
}

/** A restored copy or renewed login cannot send notices from a former session. */
export function retireReminderReports(db: DatabaseSync, owner?: string) {
  if (!hasReminders(db)) return;
  db.prepare(`UPDATE personal_reminders SET reason='retired'
    WHERE (? IS NULL OR owner=?) AND reason IN ${pendingReminders}`).run(
    owner ?? null,
    owner ?? null,
  );
}

/** A standalone stop must also work when this optional module is no longer configured. */
export function stopReminders(db: DatabaseSync, owner: string, through: number) {
  if (!hasReminders(db)) return;
  const submitted = db
    .prepare(`SELECT d.state FROM personal_delivery d JOIN personal_reminders r
    ON d.owner=r.owner AND d.message=r.message AND d.generation=r.generation
    WHERE r.owner=? AND r.seq<=? AND r.reason IS NULL AND d.state IN ('accepted','submitting','unknown')
    ORDER BY d.started DESC, d.part DESC LIMIT 1`)
    .get(owner, through);
  db.prepare(`UPDATE personal_reminders SET reason='stopped',cancelledBy=?
    WHERE owner=? AND seq<=? AND (reason IS NULL OR reason IN ${pendingReminders})`).run(
    through,
    owner,
    through,
  );
  return submitted;
}

function exact(value: object, keys: string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((k) => Object.hasOwn(value, k))
  )
    throw Error("invalid reminder decision");
}

export function validateReminderOptions(options: ReminderOptions) {
  exact(options, ["owner", "zone", "interpret"]);
  key(options.owner);
  if (typeof options.interpret !== "function" || typeof options.zone !== "string" || !options.zone)
    throw Error("invalid reminder configuration");
  new Intl.DateTimeFormat("en", { timeZone: options.zone });
}

/** Reject a different owner or a model host profile before the store mutates recovery state. */
export function checkReminderProfile(db: DatabaseSync, owner: string) {
  if (
    db.prepare("SELECT 1 FROM personal_owners WHERE owner!=? LIMIT 1").get(owner) ||
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='personal_model_usage'").get()
  )
    throw Error("incompatible reminder profile");
}

export class Reminders {
  private readonly store: PersonalStore;
  private readonly timeline: Timeline;
  private readonly options: ReminderOptions;
  private lease?: { account: Account; stop: () => void };
  private closed = false;
  private readonly current: () => boolean;

  constructor(
    store: PersonalStore,
    timeline: Timeline,
    options: ReminderOptions,
    current: () => boolean = () => true,
  ) {
    this.current = current;
    this.store = store;
    this.timeline = timeline;
    this.options = Object.freeze({ ...options });
    installReminders(store.db);
  }

  list() {
    return this.store.db
      .prepare("SELECT * FROM personal_reminders WHERE owner=? ORDER BY seq")
      .all(this.options.owner) as unknown as Reminder[];
  }

  private body(row: Reminder) {
    const source = this.timeline.get(row.owner, row.id);
    if (
      !source ||
      source.kind === "deleted" ||
      source.version !== row.bodyVersion ||
      !ownerSpan(source.text, [row.start, row.end])
    )
      return;
    return source.text.slice(row.start, row.end);
  }

  async decide(input: Message, signal: AbortSignal): Promise<ReminderDecision> {
    if (input.owner !== this.options.owner) return { op: "unrelated" };
    const generation = this.store.binding(input.owner)?.generation;
    // Limit disclosure to outstanding appointments and an explicitly referenced result.
    const candidates = this.store.db
      .prepare(`SELECT * FROM personal_reminders r WHERE r.owner=?
      AND r.generation=? AND (r.reason IN ${pendingReminders} OR (r.reason IS NULL AND (r.message IS NULL OR r.message=? OR EXISTS (
        SELECT 1 FROM personal_delivery d WHERE d.owner=r.owner AND d.generation=r.generation
          AND d.message=r.message AND d.state IN ('ready','submitting','unknown')))))
      ORDER BY r.seq`)
      .all(input.owner, generation ?? null, input.replyTo ?? null) as unknown as Reminder[];
    const targets = candidates.flatMap((row) => {
      const text = this.body(row);
      return text ? [{ id: row.id, revision: row.revision, due: row.due, text }] : [];
    });
    const decision = await this.options.interpret({
      input: Object.freeze({ ...input }),
      zone: this.options.zone,
      targets,
      signal,
    });
    if (decision?.op === "unrelated" || decision?.op === "uncertain") exact(decision, ["op"]);
    else if (decision?.op === "schedule") exact(decision, ["op", "span", "body", "due"]);
    else if (decision?.op === "cancel" || decision?.op === "reschedule") {
      exact(
        decision,
        decision.op === "cancel" ? ["op", "span", "target"] : ["op", "span", "target", "due"],
      );
      exact(decision.target, ["id", "revision"]);
    } else throw Error("invalid reminder operation");
    return decision;
  }

  // Do not skip across a late receipt or a turn resolved while this capability was absent.
  reviewed(input: Message) {
    if (input.owner !== this.options.owner) return;
    this.store.db
      .prepare(`UPDATE personal_reminders AS r SET reviewed=?
      WHERE owner=? AND (reason IS NULL OR reason IN ${pendingReminders}) AND reviewed<? AND NOT EXISTS (
        SELECT 1 FROM personal_inbox i WHERE i.owner=r.owner AND i.seq>r.reviewed AND i.seq<?)`)
      .run(input.seq, input.owner, input.seq, input.seq);
    this.store.changedFor(input.owner);
  }

  /** Resolve and record the exact revision with the owner turn, never from a generated reply. */
  apply(input: Message, decision: ReminderDecision, narrowOnly: boolean) {
    if (!this.current()) throw Error("inactive reminder profile");
    if (decision.op === "uncertain") throw Error("unresolved reminder instruction");
    if (decision.op === "unrelated") return this.reviewed(input);
    const { owner, seq, id } = input;
    const { db } = this.store;
    const binding = this.store.binding(owner);
    const source = db
      .prepare(`SELECT i.actionable,i.reason,i.generation,i.originalRef,m.fingerprint,m.text,m.version FROM personal_inbox i
      JOIN personal_messages m USING(owner,seq) WHERE i.owner=? AND i.seq=? AND m.id=?
      AND i.status='resolved' AND m.role='owner' AND m.kind='chat' AND m.source IN ('desktop','weixin')`)
      .get(owner, seq, id);
    if (
      !db.isTransaction ||
      this.closed ||
      owner !== this.options.owner ||
      !binding ||
      binding.blocked ||
      binding.recovering ||
      !source ||
      source.text !== input.text ||
      source.fingerprint !==
        digest(JSON.stringify([input.text, input.replyTo, source.originalRef, false])) ||
      (source.generation !== null
        ? source.generation !== binding.generation
        : !db
            .prepare(
              "SELECT 1 FROM personal_delivery WHERE owner=? AND generation=? AND message=? AND part=0",
            )
            .get(owner, binding.generation, id)) ||
      (source.actionable !== 1 && source.reason !== "recovered") ||
      this.store.head(owner).stopped >= seq ||
      !ownerSpan(input.text, decision.span) ||
      decision.span[0] !== 0 ||
      decision.span[1] !== input.text.length
    )
      throw Error("untrusted reminder instruction");
    const pauseMove =
      narrowOnly &&
      decision.op === "reschedule" &&
      source.actionable === 0 &&
      source.reason === "recovered" &&
      source.generation === binding.generation &&
      input.source === "weixin";
    if (
      decision.op !== "cancel" &&
      ((!pauseMove && (narrowOnly || source.actionable !== 1)) ||
        this.store.head(owner).latest !== seq ||
        this.pending(owner) ||
        !Number.isSafeInteger(decision.due) ||
        decision.due <= this.store.now() ||
        !Number.isFinite(new Date(decision.due).getTime()))
    )
      throw Error("inactive reminder request");

    if (decision.op === "schedule" && input.replyTo) throw Error("ambiguous reminder source");
    let previous: Reminder | undefined;
    if (decision.op !== "schedule") {
      const { id: target, revision } = decision.target;
      if (typeof target !== "string" || !Number.isSafeInteger(revision) || revision < 1)
        throw Error("invalid reminder target");
      previous = db
        .prepare(`SELECT * FROM personal_reminders
        WHERE owner=? AND generation=? AND id=? AND revision=? AND seq<?
          AND (reason IS NULL OR reason IN ${pendingReminders})`)
        .get(owner, binding.generation, target, revision, seq) as unknown as Reminder | undefined;
      if (!previous || (decision.op === "reschedule" && !this.canMove(previous, seq)))
        throw Error("stale reminder target");
      const pausedBy =
        previous.reason === "move-pending" && previous.cancelledBy !== null
          ? this.timeline.at(owner, previous.cancelledBy)
          : undefined;
      // The original confirmation still names this exact revision while a
      // recovered move is paused. The prompt is a second valid reference.
      const confirmation = this.timeline.findEvent(
        owner,
        `assistant:appointment:${previous.source}`,
      )?.id;
      const prompt =
        pausedBy && this.timeline.findEvent(owner, `assistant:appointment:${pausedBy.id}`)?.id;
      if (
        input.replyTo &&
        input.replyTo !== previous.source &&
        input.replyTo !== pausedBy?.id &&
        input.replyTo !== previous.message &&
        input.replyTo !== confirmation &&
        input.replyTo !== prompt
      )
        throw Error("conflicting reminder reference");
      db.prepare(`UPDATE personal_reminders SET cancelledBy=?,reason=?
        WHERE owner=? AND id=? AND revision=? AND (reason IS NULL OR reason IN ${pendingReminders})`).run(
        seq,
        decision.op === "cancel" ? "cancelled" : pauseMove ? "move-pending" : "rescheduled",
        owner,
        target,
        revision,
      );
      // A superseded confirmation must not be delivered after the new time or withdrawal.
      db.prepare(`UPDATE personal_delivery SET state='cancelled'
        WHERE owner=? AND message IN (?,?,?) AND state='ready'`).run(
        owner,
        previous.message,
        confirmation ?? null,
        prompt ?? null,
      );
    }
    this.reviewed(input);
    let receipt: string;
    if (pauseMove && previous) {
      receipt = `原定 ${appointmentTime(previous)} 的提醒已暂停。断线期间收到的改期没有自动生效。请重新说明这条提醒的新时间，或告诉我取消它。`;
    } else if (decision.op === "cancel") {
      const submitted = previous?.message
        ? db
            .prepare(`SELECT state FROM personal_delivery
        WHERE owner=? AND message=? AND state IN ('accepted','submitting','unknown') ORDER BY part DESC LIMIT 1`)
            .get(owner, previous.message)
        : undefined;
      receipt =
        submitted?.state === "accepted"
          ? "后续提醒已停止。此前的提交已受理，无法撤回，是否送达未知。"
          : submitted
            ? "后续提醒已停止。此前的提交结果待核对。"
            : "已取消这次提醒。";
    } else {
      let span: Span;
      if (decision.op === "schedule" && ownerSpan(input.text, decision.body)) span = decision.body;
      else if (decision.op === "reschedule" && previous) span = [previous.start, previous.end];
      else throw Error("invalid reminder body");
      const first = previous?.id ?? id;
      const revision = (previous?.revision ?? 0) + 1;
      const zone = this.options.zone;
      db.prepare(`INSERT INTO personal_reminders
        (owner,generation,id,revision,source,seq,bodyVersion,start,end,zone,due,occurrence,reviewed)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        owner,
        binding.generation,
        first,
        revision,
        id,
        seq,
        previous?.bodyVersion ?? input.version,
        span[0],
        span[1],
        zone,
        decision.due,
        `${first}:${revision}`,
        seq,
      );
      const when = appointmentTime({ due: decision.due, zone });
      const warning = this.store.replyWindow.warning(owner, decision.due, (remaining) =>
        this.projectedVolume(binding.generation, decision.due, remaining),
      );
      receipt = `已安排在 ${when}（${zone}）提醒你。${warning ? `\n${warning}` : ""}`;
    }
    this.timeline.publish(owner, `appointment:${id}`, receipt, "status", id);
  }

  // Include this short confirmation before it is queued. Only count the current
  // binding's unsent copies and valid appointments through the requested time.
  private projectedVolume(generation: number, due: number, remaining: number) {
    const { owner } = this.options;
    const { db } = this.store;
    const now = this.store.now();
    if (remaining <= 1) return true;
    const queued = db
      .prepare(`SELECT COUNT(*) AS n FROM (
      SELECT 1 FROM personal_delivery d JOIN personal_messages m ON m.owner=d.owner AND m.id=d.message
      WHERE d.owner=? AND d.generation=? AND d.state='ready' AND d.seen=0
      AND m.kind NOT IN ('deleted','opening')
      AND NOT EXISTS (SELECT 1 FROM personal_delivery p WHERE p.owner=d.owner AND p.generation=d.generation
        AND p.message=d.message AND p.part<d.part AND p.state IN ('unknown','cancelled','rejected'))
      AND NOT EXISTS (SELECT 1 FROM personal_reminders r WHERE r.owner=d.owner AND r.generation=d.generation
        AND r.source=m.replyTo AND m.eventKey='assistant:appointment:' || r.source AND r.due<=?)
      LIMIT ?)`)
      .get(owner, generation, now, remaining - 1);
    let count = 1 + Number(queued?.n);
    if (count >= remaining) return true;
    for (const row of this.waiting(due)) {
      if (now > row.due + lateAllowance) continue;
      const body = this.body(row);
      if (body) count += plannedReminderParts(db, row, body, now);
      if (count >= remaining) return true;
    }
    return false;
  }

  private pending(owner: string) {
    return !!this.store.db
      .prepare(`SELECT 1 FROM personal_inbox WHERE owner=?
      AND status IN ('held','pending','processing') LIMIT 1`)
      .get(owner);
  }

  private valid(row: Reminder, before?: number, report = false) {
    const { owner } = row;
    const binding = this.store.binding(owner);
    if (
      !binding ||
      binding.blocked ||
      binding.recovering ||
      this.store.now() - binding.checked > receiveContinuityMs ||
      binding.generation !== row.generation ||
      (!report && row.reason) ||
      row.seq <= this.store.head(owner).stopped ||
      !this.body(row) ||
      this.pending(owner)
    )
      return false;
    const current =
      this.store.db.prepare(`SELECT 1 FROM personal_messages m JOIN personal_inbox i USING(owner,seq)
      WHERE m.owner=? AND m.id=? AND m.kind='chat' AND i.actionable=1 AND i.status='resolved'`);
    return (
      !!current.get(owner, row.id) &&
      !!current.get(owner, row.source) &&
      !this.store.db
        .prepare(`SELECT 1 FROM personal_inbox WHERE owner=? AND seq>?
        AND (? IS NULL OR seq<?) LIMIT 1`)
        .get(owner, row.reviewed, before ?? null, before ?? null)
    );
  }

  // The late cutoff retires the old delivery. A new live instruction may still move
  // that exact revision until it is reported, provided no part was seen or submitted.
  private canMove(row: Reminder, before: number) {
    const retired = row.reason === "missed-pending" || row.reason === "move-pending";
    if (!this.valid(row, before, retired)) return false;
    if (!row.message) return true;
    const parts = this.store.db
      .prepare(`SELECT COUNT(*) AS total,
        SUM(CASE WHEN state=? AND attempts=0 AND seen=0 THEN 1 ELSE 0 END) AS untouched
        FROM personal_delivery WHERE owner=? AND generation=? AND message=?`)
      .get(retired ? "cancelled" : "ready", row.owner, row.generation, row.message);
    return !!parts?.total && parts.total === parts.untouched;
  }

  /** Record only the just-rejected occurrence. Historical failures and reports are not replayable. */
  rejected(owner: string, generation: number, message: string) {
    const { db } = this.store;
    if (!db.isTransaction || owner !== this.options.owner) return;
    const result = db
      .prepare(`UPDATE personal_reminders SET reason='rejected-pending'
      WHERE owner=? AND generation=? AND message=? AND reason IS NULL`)
      .run(owner, generation, message);
    if (result.changes)
      db.prepare(`UPDATE personal_delivery SET state='cancelled'
        WHERE owner=? AND generation=? AND message=? AND state='ready'`).run(
        owner,
        generation,
        message,
      );
  }

  private retireConfirmations(owner: string, generation: number, now: number) {
    this.store.db
      .prepare(`UPDATE personal_delivery SET state='cancelled'
      WHERE owner=? AND generation=? AND state='ready' AND message IN (
        SELECT m.id FROM personal_reminders r JOIN personal_messages m
          ON m.owner=r.owner AND m.eventKey='assistant:appointment:' || r.source
        WHERE r.owner=? AND r.generation=? AND r.due<=?)`)
      .run(owner, generation, owner, generation, now);
  }

  /** The delivery claim owns this transaction, before it reads any queued part. */
  prepareDelivery(owner: string, openingId?: string) {
    const account = this.lease?.account;
    const { db } = this.store;
    const binding = this.store.binding(owner);
    if (
      !db.isTransaction ||
      !account ||
      account.owner !== owner ||
      !this.current() ||
      !binding ||
      !matches(binding, account) ||
      binding.blocked ||
      binding.recovering
    )
      return;
    const now = this.store.now();
    this.retireConfirmations(owner, account.generation, now);
    if (this.pending(owner) || now - binding.checked > receiveContinuityMs) return;
    for (const row of this.waiting(now)) {
      if (openingId && row.message !== openingId) continue;
      if (now > row.due + lateAllowance) retireUnsent(db, row);
      else if (row.message && now >= row.due + minute) {
        const body = this.body(row);
        if (body) labelLateParts(db, row, body);
      }
    }
    // Never make a scoped timer wake flush the owner's unrelated queue.
    if (openingId || this.store.replyWindow.snapshot(owner).state !== "open") return;
    const reports = db
      .prepare(`SELECT * FROM personal_reminders WHERE owner=? AND generation=?
      AND reason IN ${pendingReports} ORDER BY due,seq`)
      .all(owner, account.generation) as unknown as Reminder[];
    summarize(
      this.timeline,
      reports.filter((row) => this.valid(row, undefined, true)),
    );
  }

  eligible(message: Message) {
    if (!this.current()) return "later" as const;
    const account = this.lease?.account;
    if (
      !account ||
      account.owner !== message.owner ||
      !matches(this.store.binding(message.owner), account)
    )
      return "later";
    const row = this.store.db
      .prepare("SELECT * FROM personal_reminders WHERE owner=? AND message=?")
      .get(message.owner, message.id) as unknown as Reminder | undefined;
    const now = this.store.now();
    if (
      !row &&
      message.replyTo &&
      isSummary(this.timeline, message.owner, account.generation, message.id, message.replyTo)
    ) {
      const binding = this.store.binding(message.owner);
      return binding &&
        !binding.recovering &&
        !binding.blocked &&
        now - binding.checked <= receiveContinuityMs &&
        message.seq > this.store.head(message.owner).stopped &&
        !this.pending(message.owner) &&
        this.store.replyWindow.snapshot(message.owner).state === "open"
        ? "send"
        : "later";
    }
    return row &&
      row.due <= now &&
      now <= row.due + lateAllowance &&
      this.valid(row) &&
      this.body(row) === message.text
      ? "send"
      : "later";
  }

  private waiting(through = Number.MAX_SAFE_INTEGER) {
    if (!this.current()) return [];
    const rows = this.store.db
      .prepare(`SELECT * FROM personal_reminders r WHERE r.owner=?
      AND r.reason IS NULL AND r.due<=? AND (r.message IS NULL OR EXISTS (
        SELECT 1 FROM personal_delivery d WHERE d.owner=r.owner AND d.generation=r.generation
        AND d.message=r.message AND d.state='ready' AND NOT EXISTS (
          SELECT 1 FROM personal_delivery p WHERE p.owner=d.owner AND p.generation=d.generation
          AND p.message=d.message AND p.part<d.part AND p.state!='accepted')))`)
      .all(this.options.owner, through) as unknown as Reminder[];
    return rows.filter((row) => this.valid(row));
  }

  private claim() {
    return this.store.write(() => {
      const now = this.store.now();
      const account = this.lease?.account;
      if (!account || !matches(this.store.binding(account.owner), account)) return;
      this.retireConfirmations(account.owner, account.generation, now);
      const rows = this.waiting(now);
      for (const row of rows) if (now > row.due + lateAllowance) retireUnsent(this.store.db, row);
      const row = rows
        .filter((r) => now <= r.due + lateAllowance)
        .sort((a, b) => Number(!!a.message) - Number(!!b.message) || a.due - b.due)[0];
      if (!row) return;
      if (row.message) return row.message;
      const body = this.body(row);
      if (!body) throw Error("unavailable reminder body");
      const message = this.timeline.publish(
        row.owner,
        `reminder:${row.occurrence}`,
        body,
        "opening",
        row.source,
      );
      const changed = this.store.db
        .prepare(`UPDATE personal_reminders SET message=?
        WHERE owner=? AND occurrence=? AND message IS NULL AND reason IS NULL`)
        .run(message.id, row.owner, row.occurrence);
      if (changed.changes !== 1) throw Error("reminder claim conflict");
      return message.id;
    });
  }

  /** The bound channel owns one timer. No transaction crosses a transport call. */
  start(account: Account, wake: (message: string, signal: AbortSignal) => Promise<void>) {
    const { owner } = account;
    if (
      this.closed ||
      this.lease ||
      owner !== this.options.owner ||
      !matches(this.store.binding(owner), account) ||
      this.store.binding(owner)?.blocked
    )
      throw Error("reminder schedule unavailable");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let busy = false;
    const controller = new AbortController();
    const lease = {
      account: Object.freeze({ ...account }),
      stop: () => {
        if (this.lease !== lease) return;
        this.lease = undefined;
        controller.abort();
        clearTimeout(timer);
        unsubscribe();
      },
    };
    const arm = (retry = false) => {
      if (this.lease !== lease || busy) return;
      clearTimeout(timer);
      const waiting = this.waiting();
      if (!waiting.length) return;
      const now = this.store.now();
      const delay = waiting.reduce(
        (ms, row) => (row.message && retry ? ms : Math.min(ms, Math.max(0, row.due - now))),
        minute,
      );
      timer = setTimeout(tick, delay).unref();
    };
    const tick = async () => {
      if (this.lease !== lease) return;
      busy = true;
      try {
        const message = this.claim();
        if (message && this.lease === lease) await wake(message, controller.signal);
        busy = false;
        arm(true);
      } catch {
        lease.stop();
      }
    };
    const unsubscribe = this.store.subscribe((changed) => {
      if (changed !== owner) return;
      const binding = this.store.binding(owner);
      if (!matches(binding, lease.account) || binding?.blocked) lease.stop();
      else arm();
    });
    this.lease = lease;
    try {
      arm();
      return lease.stop;
    } catch (error) {
      lease.stop();
      throw error;
    }
  }

  close() {
    this.closed = true;
    this.lease?.stop();
  }
}
