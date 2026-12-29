import { createHash } from "node:crypto";
import { mkdirSync, lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OpenClawPluginApi, PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import { Initiative, type Opening, type Receipt, type Turn } from "../core/index.ts";
import { main, sessionKey, ownerSource, type Config, type TurnContext } from "./config.ts";
import { clearExpression, rememberDirection, separateFeedback } from "./expression.ts";
import { type Anchor, type Model, decide, identity, observationPrompt, parseObservation, personaContext, verify } from "./model.ts";
import { guardedRead, type research } from "./research.ts";
import { reminderGuidance } from "./reminder.ts";

type Runtime = OpenClawPluginApi["runtime"];
type System = Runtime["system"];
type Generation = NonNullable<Awaited<ReturnType<System["captureSessionGeneration"]>>>;
type ReadSession = Runtime["agent"]["session"]["getSessionEntryAsync"];
type Session = Awaited<ReturnType<ReadSession>>;
type Job = Parameters<PluginServiceSchedulerV1["schedule"]>[0];
type Admission = { turn: Turn; sessionId: string; source: "pet" | "weixin" };
type HookInput = { currentUserMessage?: string; currentUserMessageId?: string };
type Message = { messageId?: string; senderId?: string; sessionKey?: string };
type Candidate = { at: number; text: string; senderId: string; channel: string; accountId?: string };

export interface Port {
  directory: string;
  log: (event: string) => void;
  signal: AbortSignal;
  schedule: (job: Job) => void;
  now: () => number;
  capture: System["captureSessionGeneration"];
  session: ReadSession;
  post: System["postSessionNotice"];
  model: Model;
  research?: ReturnType<typeof research>;
  recheck?: typeof guardedRead;
}

function fingerprint(values: unknown[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function sessionDatabase(dir: string, c: Config, id: string) {
  const path = join(dir, "lulu");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) {
    throw Error("Lulu requires a private state directory");
  }
  // A new binding or /reset cannot inherit an older authority to speak.
  return join(path, fingerprint([c.ownerId, c.deviceId, c.weixin?.channel, c.weixin?.accountId,
    c.weixin?.senderId, sessionKey, id]) + ".db");
}

function same(g: Generation, row: Session) {
  return row && row.sessionId === g.sessionId && (row.lifecycleRevision ?? null) === g.lifecycleRevision
    && !row.incognito && !row.archivedAt && !row.parentSessionKey && !row.spawnedBy;
}

export function approvedRoute(c: Config, row: Session) {
  const w = c.weixin;
  const d = row?.delivery;
  return !!(c.deliver && w && d?.kind === "external"
    && d.context.channel === w.channel && d.context.accountId === w.accountId
    && d.context.to === w.senderId && d.context.threadId == null
    && d.route.channel === w.channel && d.route.accountId === w.accountId
    && d.route.target?.to === w.senderId && !d.route.thread && d.origin.chatType === "direct");
}

// One instance per plugin service generation. No foreground hook waits for a model,
// a network operation or a background turn. No plugin hook answers the owner.
export class Service {
  readonly #c: Config;
  readonly #port: Port;
  readonly #active = new Map<string, Admission>();
  readonly #staged = new Map<string, Candidate>();
  readonly #prompts = new Set<string>();
  #state?: { id: string; core: Initiative };
  #latest?: string;
  #hold = false;
  #closed = false;

  constructor(c: Config, port: Port) {
    this.#c = c;
    this.#port = port;
    if (c.proactive) {
      const period = (c.intervalMinutes ?? 30) * 60_000;
      port.schedule({ id: "lulu-review", delayMs: period, everyMs: period, run: () => this.review() });
    }
  }

  #current() {
    if (this.#closed || this.#port.signal.aborted) throw Error("Lulu service stopped");
  }

  #open(id: string) {
    this.#current();
    if (this.#state?.id === id) return this.#state.core;
    if (this.#state) this.reset();
    const port = this.#port;
    const file = sessionDatabase(port.directory, this.#c, id);
    this.#hold = !!lstatSync(file + ".hold", { throwIfNoEntry: false });
    if (this.#hold) port.log("observation-held-until-session-reset");
    const core = new Initiative({ owner: this.#c.ownerId, sessionKey, now: port.now,
      file, policy: this.#c.policy });
    this.#state = { id, core };
    return core;
  }

  // An authenticated input with no usable evidence might be a revocation.
  // Never invent an owner turn. Persist only a marker scoped to this binding
  // and session; a new message or a service restart cannot lift it.
  #suspend(id: string) {
    if (!this.#c.proactive) return;
    this.#hold = true;
    try {
      const marker = sessionDatabase(this.#port.directory, this.#c, id) + ".hold";
      if (!lstatSync(marker, { throwIfNoEntry: false })) {
        writeFileSync(marker, "", { flag: "wx", mode: 0o600, flush: true });
      }
    } catch {
      this.#port.log("hold-persistence-unavailable");
    }
  }

  reset() {
    this.#latest = undefined;
    this.#active.clear();
    this.#staged.clear();
    this.#state?.core.close();
    this.#state = undefined;
    this.#hold = false;
  }

  close() {
    this.#closed = true;
    this.reset();
  }

  allowed = (runId: string, sessionId: string) => {
    const admission = this.#active.get(runId);
    return !this.#closed && !this.#port.signal.aborted
      && admission?.sessionId === sessionId && this.#port.now() - admission.turn.at < 30 * 60_000;
  };

  reminderTurn(runId: string, sessionId: string) {
    const a = this.#active.get(runId);
    if (!a || !this.allowed(runId, sessionId)) return;
    return { id: a.turn.id, text: a.turn.text, at: a.turn.at, source: a.source };
  }

  // Embedded OpenClaw runs omit currentUserMessage. before_dispatch carries
  // the raw input, but no device authority. Join by exact id, never prompt text.
  stage(event: Message & { content: string; channel?: string; isGroup?: boolean },
    ctx: Message & { channelId?: string; accountId?: string }) {
    const { messageId: id, senderId, channelId: channel, accountId } = ctx;
    if (this.#closed || !id || !senderId || !channel || ctx.sessionKey !== sessionKey
      || event.sessionKey !== sessionKey || event.senderId !== senderId || event.messageId !== id
      || event.channel !== channel || event.isGroup || !event.content?.trim()
      || Buffer.byteLength(event.content) > 128 * 1024) return;
    const w = this.#c.weixin;
    if (!(this.#c.deviceId && channel === "webchat")
      && !(w && w.channel === channel && w.accountId === accountId && w.senderId === senderId)) return;
    const at = this.#port.now();
    for (const [key, item] of this.#staged) if (at - item.at > 120_000) this.#staged.delete(key);
    if (this.#staged.size >= 64) this.#staged.delete(this.#staged.keys().next().value!);
    const previous = this.#staged.get(id);
    const conflict = previous && (previous.text !== event.content || previous.senderId !== senderId
      || previous.channel !== channel || previous.accountId !== accountId);
    this.#staged.set(id, { at, text: conflict ? "" : event.content, senderId, channel, accountId });
  }

  prepare(event: HookInput, ctx: TurnContext) {
    const source = ownerSource(this.#c, ctx);
    if (!source || !ctx.sessionId || !ctx.runId || this.#closed) return;
    const prompt = { appendSystemContext: [this.#c.persona ?? identity, reminderGuidance].join("\n") };
    try {
      const active = this.#active.get(ctx.runId);
      const id = event.currentUserMessageId ?? ctx.runId;
      const candidate = this.#staged.get(id);
      this.#staged.delete(id);
      const matched = candidate && candidate.channel === (ctx.channel ?? ctx.messageProvider)
        && candidate.accountId === ctx.accountId && candidate.senderId === ctx.senderId
        && this.#port.now() - candidate.at <= 120_000;
      const text = event.currentUserMessageId && event.currentUserMessage
        ? event.currentUserMessage : matched ? candidate.text : active?.turn.text;
      if (!id || !text?.trim() || Buffer.byteLength(text) > 128 * 1024) {
        this.#suspend(ctx.sessionId);
        this.#port.log("missing-owner-admission");
        return prompt;
      }
      const key = fingerprint([source, id]);
      if (active && (active.turn.id !== key || active.turn.text !== text || active.sessionId !== ctx.sessionId)) {
        this.#active.delete(ctx.runId);
        this.#suspend(ctx.sessionId);
        this.#port.log("ambiguous-owner-admission");
        return prompt;
      }
      const core = this.#c.proactive ? this.#open(ctx.sessionId) : undefined;
      const turn: Turn = active?.turn ?? { id: key, text, at: this.#port.now(), source: "owner",
        owner: this.#c.ownerId, sessionKey };
      if (!active && core) {
        const result = core.observe(turn);
        if (result !== "pending") {
          if (result !== "duplicate") this.#suspend(ctx.sessionId);
          this.#port.log("owner-admission-" + result);
          return prompt;
        }
        this.#latest = turn.id;
      }
      if (this.#active.size >= 64 && !active) {
        this.#suspend(ctx.sessionId);
        this.#port.log("admission-overflow");
        return prompt;
      }
      this.#active.set(ctx.runId, { sessionId: ctx.sessionId, source, turn });
      return core ? { ...prompt, prependContext: personaContext(core.persona(), core.lastOpening()) } : prompt;
    } catch {
      this.#suspend(ctx.sessionId);
      this.#port.log("observation-unavailable");
      return prompt;
    }
  }

  finish(event: { runId?: string; success: boolean; messages: unknown[] }, ctx: TurnContext & { completedTurn?: Anchor }) {
    const runId = ctx.runId ?? event.runId;
    if (!runId) return;
    const admission = this.#active.get(runId);
    this.#active.delete(runId);
    if (!admission || !this.#c.proactive || this.#closed) return;
    const { turn, sessionId, source } = admission;
    const through = ctx.completedTurn;
    // A completed SDK run can still end with a provider-error message.
    // It did not produce an answer and cannot authorize more model work.
    const last = event.messages.at(-1);
    if (!event.success || !last || typeof last !== "object" || !("role" in last) || last.role !== "assistant"
      || !("stopReason" in last) || last.stopReason !== "stop" || ("errorMessage" in last && last.errorMessage)
      || !through?.entryId || through.sessionId !== sessionId
      || ownerSource(this.#c, { ...ctx, runId }) !== source || (event.runId && event.runId !== runId)) {
      this.#port.log("owner-turn-incomplete");
      return;
    }
    if (this.#prompts.has(turn.id)) return;
    this.#prompts.add(turn.id);
    try {
      this.#port.schedule({ id: "lulu-observe:" + turn.id, delayMs: 0, run: async () => {
        try {
          await this.#observe(turn, through);
        } catch {
          this.#port.log("observation-held");
        } finally {
          this.#prompts.delete(turn.id);
        }
      } });
    } catch {
      this.#prompts.delete(turn.id);
      this.#port.log("observation-not-scheduled");
    }
  }

  async #observe(turn: Turn, through: Anchor) {
    const port = this.#port;
    const current = this.#state;
    if (!current || current.id !== through.sessionId) return;
    const g = await port.capture(main);
    if (!g || g.sessionId !== through.sessionId || !same(g, await port.session({ ...main, readConsistency: "latest" }))) return;
    this.#current();
    if (this.#state !== current) return;
    const topics = current.core.list().slice(-32).map((i) => i.topic);
    const parsed = parseObservation(await port.model(observationPrompt(turn, topics), port.signal));
    this.#current();
    if (this.#state !== current || !same(g, await port.session({ ...main, readConsistency: "latest" }))) return;
    this.#current();
    if (this.#state !== current) return;
    const { changes, voice } = separateFeedback(turn, parsed.changes, parsed.feedback);
    const core = current.core;
    const status = core.apply(turn, changes);
    if (status !== "applied" && status !== "duplicate") port.log("observation-" + status);
    if (status !== "applied" && status !== "queued") return;
    try {
      if (changes.some((change) => ["stop", "forget", "pause", "correct"].includes(change.action))) {
        core.setPersona(clearExpression(core.persona()));
      } else if (voice && status === "applied" && !this.#hold && this.#latest === turn.id && !core.pending()) {
        core.setPersona(voice);
      }
    } catch {
      port.log("expression-unavailable");
    }
  }

  async #available(g: Generation, signal: AbortSignal) {
    this.#current();
    signal.throwIfAborted();
    const row = await this.#port.session({ ...main, readConsistency: "latest" });
    this.#current();
    signal.throwIfAborted();
    if (!same(g, row) || !row || this.#state?.id !== g.sessionId || this.#hold || this.#active.size
      || row.abortedLastRun || (row.status && row.status !== "done") || row.initializationPending
      || !Number.isSafeInteger(row.updatedAt) || this.#port.now() - row.updatedAt < (this.#c.policy?.idleMs ?? 600_000)
      || (row.snoozedUntil ?? 0) > this.#port.now()) return;
    return row;
  }

  async #publish(g: Generation, opening: Opening, signal: AbortSignal): Promise<Receipt> {
    const row = await this.#available(g, signal);
    if (!row || opening.sessionKey !== sessionKey || opening.owner !== this.#c.ownerId) return "rejected";
    const deliver = approvedRoute(this.#c, row);
    signal.throwIfAborted();
    const receipt = await this.#port.post({
      generation: g, idempotencyKey: "lulu:" + opening.id,
      notice: { type: "lulu-opening", text: opening.text, data: { id: opening.id, kind: opening.kind } },
      ...(deliver ? { deliver: {} } : {}),
    });
    if (receipt.status === "skipped") return "rejected";
    if (receipt.status === "failed") {
      this.#port.log("publication-uncertain-" + receipt.stage);
      return "unknown";
    }
    // Accepted refers to the transcript. An SDK send is not a phone receipt.
    this.#port.log(deliver && receipt.delivered ? "channel-submitted" : "transcript-only");
    return "accepted";
  }

  async review() {
    const port = this.#port;
    if (!this.#c.proactive || this.#hold || this.#active.size || this.#closed) return;
    try {
      const g = await port.capture(main);
      this.#current();
      if (!g || this.#hold || this.#active.size || (this.#state && this.#state.id !== g.sessionId)) return;
      const core = this.#open(g.sessionId);
      if (this.#hold) return;
      const ask: Model = async (prompt, signal) => {
        if (!await this.#available(g, signal)) throw Error("Lulu generation changed");
        return port.model(prompt, signal);
      };
      let direction: string | undefined;
      let openingId: string | undefined;
      const result = await core.cycle({
        attention: async (signal) => (await this.#available(g, signal)) ? "idle" : "unknown",
        research: port.research,
        recheck: port.recheck ? (original, signal) => port.recheck!(original.url, signal) : undefined,
        decide: (view, signal) => decide(ask, this.#c.persona ?? identity, view, signal),
        verify: (view, text, signal) => verify(ask, view, text, signal, (label) => { direction = label; }),
        publish: (opening, signal) => {
          openingId = opening.id;
          return this.#publish(g, opening, signal);
        },
      }, port.signal);
      // A proposal, changed source or uncertain send is never a memory.
      if (result === "accepted" && direction && openingId && !this.#hold && !this.#active.size
        && !this.#closed && !port.signal.aborted && this.#state?.core === core) {
        try {
          if (!core.pending() && core.lastOpening()?.id === openingId) {
            core.setPersona({ interests: rememberDirection(core.persona(), direction) });
          }
        } catch {
          port.log("expression-unavailable");
        }
      }
      if (result !== "idle") port.log("review-" + result);
      return result;
    } catch {
      port.log("review-unavailable");
    }
  }
}
