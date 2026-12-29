import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { ownerSpan } from "../core/owner-span.ts";
import type { Config, TurnContext } from "./config.ts";

export type ReminderTurn = { id: string; text: string; at: number; source: "pet" | "weixin" };
type Owner = (runId: string, sessionId: string) => ReminderTurn | undefined;
type Log = (event: string) => void;
type Fields = Record<string, unknown>;
type ToolCall = { toolName: string; runId?: string; toolCallId?: string; params: Fields };
type ToolContext = TurnContext & {
  toolCallId?: string;
  abortSignal?: AbortSignal;
  requester?: { deviceId?: string; channel?: string; accountId?: string; senderId?: string };
};
type Result = { params: Fields } | { block: true; blockReason: string };
type Request = { kind: "add"; body: string; due: number } | { kind: "remove"; target: string } | { kind: "list" };

export const reminderGuidance = "仅当本人明确要求时操作单次主会话提醒。可用「十分钟后提醒我喝水」「明天 09:00 提醒我交作业」"
  + "「查看我的提醒」「取消喝水的提醒」。不确定时先问清时间和内容。使用 automations，先 plan（单个 names），同回合再 add"
  + "（job.schedule.kind=at、sessionTarget=main、wakeMode=now、payload.kind=systemEvent）。取消时先 list 再 remove 对应 jobId。"
  + "列表有下一页时，用返回的 nextOffset 作为下一次 list 的 offset。"
  + "只按工具回执说明已建立或已取消，失败或未确认时不要重试。不承诺微信或手机收件。";

const day = 86_400_000;
const plain = (v: string) => /^[\p{L}\p{M}\p{N} ，、。,.!?！？+·()（）-]{1,100}$/u.test(v) && /[\p{L}\p{N}]/u.test(v);
const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const object = (v: unknown): v is Fields => !!v && typeof v === "object" && !Array.isArray(v);
const only = (v: Fields, ...keys: string[]) => Object.keys(v).every(k => keys.includes(k));
const denied = (why: string): Result => ({ block: true, blockReason: why });
const blocked = "此操作未获授权。请核对本人原话、时间、内容和唯一目标，不要重试。";
const unavailable = "提醒服务不可用，执行结果未确认。不要重试。";
const duplicate = "这条指令已经提交过。请核对原结果，不要重复操作。";
const scheduled = (ctx: TurnContext) => ctx.trigger === "cron" || !!ctx.jobId;
const isAutomation = (name: string) => name === "automations" || name === "cron";

function number(raw: string) {
  if (/^\d{1,4}$/u.test(raw)) return Number(raw);
  const digit = (v: string) => "零一二三四五六七八九".indexOf(v.replace("两", "二"));
  if (/^[零一二两三四五六七八九]$/u.test(raw)) return digit(raw);
  const m = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/u.exec(raw);
  return m ? (m[1] ? digit(m[1]) : 1) * 10 + (m[2] ? digit(m[2]) : 0) : NaN;
}

// Convert a single wall-clock time in the configured host zone. A skipped or
// repeated local minute at a daylight-saving transition needs clarification.
function wallTime(at: number, zone: string, days: number, hour: number, minute: number) {
  if (!(hour >= 0 && hour <= 23 && minute >= 0 && minute < 60)) return NaN;
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, year: "numeric", month: "numeric", day: "numeric",
    hourCycle: "h23", hour: "numeric", minute: "numeric", second: "numeric",
  });
  function local(ms: number) {
    const p = Object.fromEntries(clock.formatToParts(ms).map(x => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  }
  const target = (Math.floor(local(at) / day) + days) * day + (hour * 60 + minute) * 60_000;
  const matches = new Set([target - day, target, target + day]
    .map(t => target + t - local(t)).filter(t => local(t) === target));
  return matches.size === 1 ? [...matches][0] : NaN;
}

function dueAt(input: string, at: number, zone: string) {
  const v = input.replaceAll(" ", "").replace(/点钟$/u, "点");
  if (v === "半小时后") return at + 1_800_000;
  const relative = /^(.{1,4}?)(秒钟?|分钟?|小时|天)后$/u.exec(v);
  if (relative) {
    const unit = relative[2];
    const scale = unit === "天" ? day : unit === "小时" ? 3_600_000 : unit.startsWith("分") ? 60_000 : 1000;
    return at + number(relative[1]) * scale;
  }
  const absolute = /^(今天|明天|后天)?(早上|上午|下午|中午|晚上)?([零一二两三四五六七八九十\d]{1,3})(?:[:：](\d\d)|[点时](半|[零一二两三四五六七八九十\d]{1,3}分?)?)$/u.exec(v);
  if (!absolute) return NaN;
  const [, date, period, h, minutes, spoken] = absolute;
  let hour = number(h);
  if (period) {
    if (!(hour >= 1 && hour <= 12)) return NaN;
    if (period === "中午" && hour !== 12) return NaN;
    if (period === "上午" || period === "早上") {
      if (hour === 12) return NaN;
    } else if (hour < 12) hour += 12;
    else if (period === "晚上") return NaN;
  }
  const minute = minutes ? Number(minutes) : spoken === "半" ? 30 : spoken ? number(spoken.replace(/分$/u, "")) : 0;
  return wallTime(at, zone, date === "明天" ? 1 : date === "后天" ? 2 : 0, hour, minute);
}

// This is an effect-authorization check only. It runs after the ordinary model
// asks to invoke automations, never as a router or filter for a chat message.
export function explicitReminder(turn: ReminderTurn, zone: string): Request | undefined {
  const raw = turn.text.trim();
  if (raw.length > 180 || /[\p{Cc}\p{Cf}]/u.test(raw) || !ownerSpan(raw, [0, raw.length])) return;
  const text = raw.replace(/^(?:请(?:你)?|麻烦(?:你)?)?\s*(?:帮我)?\s*/u, "").replace(/[。！!]+$/u, "");
  if (/^(?:(?:查看|看看|查询|列出|显示)(?:一下)?(?:我(?:的)?)?(?:所有)?提醒(?:列表)?|我(?:的)?(?:有|还有)?哪些提醒)[？?]?$/u.test(text)) {
    return { kind: "list" };
  }
  const cancel = /^(?:取消|删除|撤销)(?:一下)?(?:我的)?(?:提醒(?:[ ：:]+(.+))?|(.+?)(?:的)?提醒)$/u.exec(text);
  if (cancel) {
    const target = (cancel[1] ?? cancel[2] ?? "").trim();
    if (!target || plain(target)) return { kind: "remove", target };
    return;
  }
  const m = /^(?:在)?(.{1,32}?)\s*提醒我[ ，,：:]*(.+)$/u.exec(text);
  let body = m?.[2].trim() ?? "";
  let due = m ? dueAt(m[1].trim(), turn.at, zone) : NaN;
  // Consume the entire time expression once. Never shorten invalid minutes
  // or a missing message into a valid earlier time plus a made-up reminder.
  const first = /^提醒我(?:在)?\s*((?:半小时|[零一二两三四五六七八九十\d]+\s*(?:秒钟?|分钟?|小时|天))后|(?:今天|明天|后天)?\s*(?:早上|上午|下午|中午|晚上)?\s*[零一二两三四五六七八九十\d]+\s*(?:[:：]\s*\d+|[点时]\s*(?:钟|半|[零一二两三四五六七八九十\d]+\s*(?:分|刻)?)?))(.*)$/u.exec(text);
  if (first) {
    due = dueAt(first[1], turn.at, zone);
    body = first[2].replace(/^[ ，,：:]+/u, "");
    if (/^(?:[分秒刻半钟：:]|还是|或|到\d)/u.test(body)) return;
  }
  if (!plain(body) || /提醒我|[?？]/u.test(body) || !(due > turn.at && due <= turn.at + 366 * day)) return;
  return { kind: "add", body, due };
}

function safeAdd(p: Fields) {
  const j = p.job;
  if (!only(p, "action", "job", "slotId", "planId", "position") || !object(j)
    || !only(j, "name", "schedule", "payload", "sessionTarget", "wakeMode", "enabled", "deleteAfterRun", "agentId", "sessionKey")
    || (j.agentId !== undefined && j.agentId !== "main")
    || (j.sessionKey !== undefined && j.sessionKey !== "agent:main:main")
    || j.sessionTarget !== "main" || (j.wakeMode !== undefined && j.wakeMode !== "now")
    || j.enabled === false || !object(j.schedule) || !only(j.schedule, "kind", "at")
    || j.schedule.kind !== "at" || typeof j.schedule.at !== "string" || !object(j.payload)
    || !only(j.payload, "kind", "text", "toolsAllow") || j.payload.kind !== "systemEvent"
    || typeof j.payload.text !== "string") return false;
  return j.payload.toolsAllow === undefined || (Array.isArray(j.payload.toolsAllow) && !j.payload.toolsAllow.length);
}

function openStore(dir: string, cfg: Config) {
  let path = ":memory:";
  if (dir !== ":memory:") {
    const folder = join(dir, "lulu");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) {
      throw Error("Private reminder directory required");
    }
    const w = cfg.weixin;
    path = join(folder, "reminders-" + hash(cfg.ownerId, cfg.deviceId, w?.channel, w?.accountId, w?.senderId, cfg.sessionKey) + ".db");
    const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_CREAT, 0o600);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077)) throw Error("Private reminder file required");
    } finally { closeSync(fd); }
  }
  const db = new DatabaseSync(path, { timeout: 500 });
  db.exec(`CREATE TABLE IF NOT EXISTS reminders (
    evidence TEXT PRIMARY KEY, session TEXT NOT NULL, call TEXT UNIQUE, state TEXT NOT NULL,
    job TEXT UNIQUE, body TEXT, marker TEXT, due INTEGER NOT NULL
  );`);
  return db;
}

// OpenClaw owns time, queues and cancellation. This ledger only binds grants
// to accepted job IDs and consumes the grant *before* returning literal text.
export class ReminderGate {
  readonly #c: Config;
  readonly #owner: Owner;
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #log: Log;
  constructor(dir: string, cfg: Config, owner: Owner, now: () => number, log: Log) {
    this.#c = cfg;
    this.#owner = owner;
    this.#db = openStore(dir, cfg);
    this.#now = now;
    this.#log = log;
  }

  close() { this.#db.close(); }

  #turn(ctx: ToolContext) {
    const { sessionId, runId, requester: r } = ctx;
    if (ctx.trigger !== "user" || ctx.jobId || ctx.readOnly || ctx.abortSignal?.aborted
      || ctx.agentId !== "main" || ctx.sessionKey !== this.#c.sessionKey || !sessionId || !runId || !r) return;
    const turn = this.#owner(runId, sessionId);
    if (!turn?.id || turn.at > this.#now() || this.#now() - turn.at > 30 * 60_000) return;
    const w = this.#c.weixin;
    if (turn.source === "pet") return this.#c.deviceId && r.deviceId === this.#c.deviceId ? turn : undefined;
    if (w && !r.deviceId && r.channel === w.channel && r.accountId === w.accountId && r.senderId === w.senderId) return turn;
  }

  before(e: ToolCall, ctx: ToolContext): Result {
    const turn = this.#turn(ctx);
    const toolCall = e.toolCallId ?? ctx.toolCallId;
    if (!turn || !ctx.sessionId || !toolCall || (e.runId && e.runId !== ctx.runId)
      || (ctx.toolCallId && toolCall !== ctx.toolCallId)) {
      this.#log("reminder-owner-unconfirmed");
      return denied(blocked);
    }
    const cmd = explicitReminder(turn, this.#c.policy?.timeZone ?? "Asia/Shanghai");
    if (!cmd) { this.#log("reminder-instruction-unclear"); return denied(blocked); }
    const p = e.params;
    const session = hash(ctx.sessionId);
    const call = hash(session, ctx.runId, toolCall);
    // A channel can replay an owner message with a different SDK run or
    // session ID. Also recognize earlier session-scoped creation receipts.
    const evidence = hash(turn.source, turn.id);
    if (this.#db.prepare("SELECT 1 FROM reminders WHERE evidence IN (?,?)")
      .get(evidence, hash(session, turn.source, turn.id))) return denied(duplicate);
    if (p.action === "list" && cmd.kind !== "add" && only(p, "action", "includeDisabled", "limit", "offset")) {
      const offset = p.offset === undefined ? 0 : p.offset;
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return denied(blocked);
      return { params: { action: "list", includeDisabled: false, limit: 50, offset } };
    }
    if (cmd.kind === "remove" && p.action === "remove" && only(p, "action", "jobId", "id")) {
      const job = p.jobId ?? p.id;
      if (typeof job !== "string" || (p.id !== undefined && p.id !== job)) return denied(blocked);
      // Claim the cancellation input and revoke the grant in one commit,
      // even if the host never returns a receipt. Keep no cancellation text.
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        const rows = this.#db.prepare(`SELECT job FROM reminders WHERE session=? AND state='armed'
          AND (?='' OR job=? OR body=?) LIMIT 2`).all(session, cmd.target, cmd.target, cmd.target);
        if (rows.length !== 1 || rows[0].job !== job) return denied("请核对需要取消的具体提醒，目标不唯一或未获授权。");
        const claimed = this.#db.prepare(`INSERT OR IGNORE INTO reminders(evidence,session,state,due)
          VALUES(?,?,'cancel-input',0)`).run(evidence, session);
        if (!claimed.changes) return denied(duplicate);
        if (!this.#db.prepare(`UPDATE reminders SET state='cancelling',call=?,body=NULL,marker=NULL
          WHERE job=? AND session=? AND state='armed'`).run(call, job, session).changes) return denied(unavailable);
        this.#db.exec("COMMIT");
      } finally {
        if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      }
      this.#log("reminder-cancel-pending");
      return { params: { action: "remove", jobId: job } };
    }
    if (cmd.kind !== "add" || cmd.due <= this.#now() + 1000) {
      this.#log("reminder-action-mismatch");
      return denied(blocked);
    }
    if (p.action === "plan" && only(p, "action", "names") && Array.isArray(p.names) && p.names.length === 1) {
      return { params: { action: "plan", names: [cmd.body] } };
    }
    if (p.action !== "add" || !safeAdd(p)) {
      this.#log("reminder-unsupported-parameters");
      return denied(blocked);
    }
    const marker = "LULU_NOTICE_" + randomUUID();
    const result = this.#db.prepare(`INSERT OR IGNORE INTO reminders(evidence,session,call,state,body,marker,due)
      VALUES(?,?,?,'pending',?,?,?)`).run(evidence, session, call, cmd.body, marker, cmd.due);
    if (!result.changes) return denied(duplicate);
    this.#log("reminder-create-pending");
    return { params: { ...p, job: {
      name: cmd.body, sessionTarget: "main", wakeMode: "now", enabled: true, deleteAfterRun: true,
      schedule: { kind: "at", at: new Date(cmd.due).toISOString() },
      payload: { kind: "systemEvent", text: marker, toolsAllow: [] },
    } } };
  }

  after(e: ToolCall & { result?: unknown; error?: string }, ctx: ToolContext) {
    const toolCall = e.toolCallId ?? ctx.toolCallId;
    if (!ctx.runId || !ctx.sessionId || !toolCall || (e.runId && e.runId !== ctx.runId)
      || ctx.agentId !== "main" || ctx.sessionKey !== this.#c.sessionKey) return;
    const call = hash(hash(ctx.sessionId), ctx.runId, toolCall);
    const row = this.#db.prepare("SELECT * FROM reminders WHERE call=?").get(call);
    if (!row || (row.state !== "pending" && row.state !== "cancelling")) return;
    const details = !e.error && object(e.result) && object(e.result.details) ? e.result.details : undefined;
    if (row.state === "cancelling") {
      const removed = e.params.action === "remove" && e.params.jobId === row.job
        && details?.ok === true && details.removed === true;
      this.#db.prepare("UPDATE reminders SET state=?,call=NULL WHERE call=? AND state='cancelling'")
        .run(removed ? "cancelled" : "cancel-unconfirmed", call);
      this.#log(removed ? "reminder-cancelled" : "reminder-cancel-unconfirmed");
      return;
    }
    if (e.params.action === "add" && details && typeof details.id === "string" && /^[a-zA-Z0-9_-]{1,128}$/u.test(details.id)
      && details.agentId === "main" && details.sessionKey === this.#c.sessionKey && details.enabled === true
      && details.name === row.body && details.sessionTarget === "main" && details.wakeMode === "now"
      && object(details.schedule) && details.schedule.kind === "at" && typeof details.schedule.at === "string"
      && Date.parse(details.schedule.at) === row.due && object(details.payload)
      && details.payload.kind === "systemEvent" && details.payload.text === row.marker
      && Array.isArray(details.payload.toolsAllow) && !details.payload.toolsAllow.length
      && details.delivery === undefined && details.failureAlert === undefined) {
      const changed = this.#db.prepare(`UPDATE OR IGNORE reminders SET state='armed',job=?,call=NULL
        WHERE call=? AND state='pending'`).run(details.id, call);
      if (changed.changes) { this.#log("reminder-armed"); return; }
    }
    this.#db.prepare(`UPDATE reminders SET state='unconfirmed',body=NULL,marker=NULL,call=NULL
      WHERE call=? AND state='pending'`).run(call);
    this.#log("reminder-create-unconfirmed");
  }

  reply(event: { cleanedBody: string }, ctx: TurnContext) {
    if (!scheduled(ctx)) return;
    if (ctx.trigger !== "cron" || !ctx.jobId || !ctx.sessionId || ctx.agentId !== "main"
      || ctx.sessionKey !== this.#c.sessionKey) return { handled: true };
    const row = this.#db.prepare(`SELECT body,marker,due FROM reminders
      WHERE session=? AND job=? AND state='armed'`).get(hash(ctx.sessionId), ctx.jobId);
    // The host prepends a job header and appends instructions and local time.
    // Match the expected envelope. Never echo the prompt or execute its text.
    if (!row || typeof row.due !== "number" || this.#now() < row.due || typeof row.body !== "string"
      || typeof row.marker !== "string"
      || !event.cleanedBody.startsWith(`[cron:${ctx.jobId} ${row.body}] ${row.marker}\n`)) {
      this.#log("reminder-unverified");
      return { handled: true };
    }
    if (!this.#db.prepare(`UPDATE reminders SET state='claimed',body=NULL,marker=NULL
      WHERE job=? AND state='armed'`).run(ctx.jobId).changes) return { handled: true };
    this.#log("reminder-claimed");
    return { handled: true, reply: { text: "提醒：" + row.body } };
  }
}

export function installReminders(api: OpenClawPluginApi, c: Config, owner: Owner, ready?: (ok: boolean) => void) {
  let gate: ReminderGate | undefined;
  api.registerService({
    id: "lulu-reminders", apiVersion: 2,
    start({ stateDir, scheduler, logger }) {
      ready?.(false);
      gate?.close();
      gate = new ReminderGate(stateDir, c, owner, () => scheduler.now(), msg => {
        if (/unconfirmed|unverified|unclear|mismatch|unsupported/u.test(msg)) logger.warn("lulu:" + msg);
        else logger.info("lulu:" + msg);
      });
      ready?.(true);
    },
    stop() { ready?.(false); gate?.close(); gate = undefined; },
  });
  api.on("before_tool_call", (e, ctx) => {
    if (scheduled(ctx)) return denied("定时提醒不允许使用工具。");
    if (!isAutomation(e.toolName)) return;
    try { return gate?.before(e, ctx) ?? denied(unavailable); } catch {
      api.logger.warn("lulu:reminder-policy-unavailable");
      return denied(unavailable);
    }
  });
  api.on("after_tool_call", (e, ctx) => {
    if (!isAutomation(e.toolName)) return;
    try { gate?.after(e, ctx); } catch { api.logger.warn("lulu:reminder-receipt-unconfirmed"); }
  });
  api.on("before_agent_reply", (e, ctx) => {
    if (!scheduled(ctx)) return;
    try { return gate?.reply(e, ctx) ?? { handled: true }; } catch {
      api.logger.warn("lulu:reminder-unavailable");
      return { handled: true };
    }
  }, { eligibleTriggers: ["cron"] });
  api.on("before_model_request", (_e, ctx) => {
    if (scheduled(ctx)) throw Error("Scheduled reminders must not invoke a model");
  });
}
