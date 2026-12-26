import { pageScope } from "./page-revision.ts";
// The core facade (docs/spec/02-architecture.md §1). It receives a Channel; it imports no
// channel package and no Electron. The work lives in the parts it wires together:
// owner-commands.ts (inbound), relay.ts, task-runner.ts (task lifecycle and turns),
// task-report.ts (reports, alarms, stages) and permission.ts.

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AgentProfile, Inbound, Item, Mode, Rule } from "@agentherd/protocol";
import { DEFAULT_LOCALE, normalizeZcodeProfile, ZCODE_PROFILE } from "@agentherd/protocol";
import type { OutboundStep } from "@agentherd/rules";
import { readActionChoices } from "./action-choices.ts";
import { approveAppCalls, blockDeniedOfficePreflight, recordAppCalls } from "./app-calls.ts";
import { Board } from "./board.ts";
import { type Clock, systemClock, type Timer } from "./clock.ts";
import { FollowUps } from "./follow-up.ts";
import { GitHubWatch } from "./github-watch.ts";
import {
  allTasks,
  type Following,
  type HerdContext,
  type HerdOptions,
  openTasks,
  type PromptFrom,
  type RunResult,
  saveTask,
  say,
  send,
} from "./herd-context.ts";
import {
  type FeedQuery,
  type FeedSource,
  HERDER_RETRY_TARGET,
  type HerderFactory,
  type HerderHost,
  type HerderPort,
  isHerderAlert,
  type OwnerImage,
} from "./herder-port.ts";
import { Inbox, type OwnerAnswer, type OwnerInputSource } from "./inbox.ts";
import { type LetterFate, Mailbox, type MailboxPatch, type MailboxSourceInput } from "./mailbox.ts";
import { type JsonRpcMessage, McpGateway } from "./mcp-gateway.ts";
import { noticeLevels, setNoticeLevel } from "./notices.ts";
import { Outbox } from "./outbox.ts";
import { type OutsideAction, shortTitle, UNSURE_SHOWN } from "./outside-actions.ts";
import { OwnerCommands } from "./owner-commands.ts";
import { Registry } from "./registry.ts";
import { Relay, type RelayState } from "./relay.ts";
import { captureBinding, type OwnerRequest } from "./request-lifecycle.ts";
import type { SocialPlatform } from "./social-watch.ts";
import { SourceHealth, type SourceState } from "./source-health.ts";
import {
  INTERRUPTED_STATE,
  type OutboxRow,
  OWNER_CARDS_KEEP,
  Store,
  type TranscriptEntry,
} from "./store.ts";
import { applyReport, onAlarm, restage } from "./task-report.ts";
import { TaskRunner, unfinished } from "./task-runner.ts";
import type { Task } from "./tasks.ts";
import { type CoreTexts, coreTexts } from "./texts.ts";
import { WaitWatch } from "./waiting.ts";
import { Watchdog } from "./watchdog.ts";
import { Workspaces } from "./workspace.ts";

export type {
  AgentModels,
  HerdOptions,
  ModelLaunch,
  PromptFrom,
  RunResult,
} from "./herd-context.ts";
export { RELAY_IDLE_MINUTES, RELAY_KEY, type RelayState } from "./relay.ts";
export { SESSION_IDLE_MINUTES } from "./task-runner.ts";

export { INTERRUPTED_STATE };
/** Tasks named in the "continue?" question after a restart. */
export const RESUME_ASK_MAX = 5;
/** How long stopping waits for the turns it cut off to send their reports. */
const STOP_SETTLE_MS = 3000;

export class Herd {
  readonly store: Store;
  readonly registry: Registry;
  readonly board: Board;
  private readonly ctx: HerdContext;
  private readonly relays: Relay;
  private readonly runner: TaskRunner;
  private readonly owner: OwnerCommands;
  private readonly clock: Clock;
  private readonly texts: CoreTexts;
  private started = false;
  private herder: HerderPort | undefined;
  private readonly github: GitHubWatch | undefined;
  /**
   * The owner's mailbox: every outside source and every timer, when the host can look at them
   * (ADR 0099, 0100).
   */
  readonly mailbox: Mailbox | undefined;
  /** Asks about tasks that wait on the owner for long (ADR 0081). */
  readonly waits: WaitWatch;
  /** Tasks cut off by the last stop or crash, asked about once the channel is up. */
  private interrupted: string[] = [];
  private piScan?: Timer;
  private stopPiScan = false;
  private readonly recoveredPi = new Set<string>();
  private mode: Mode;

  private readonly opts: HerdOptions;

  private readonly localAlertRefs?: Set<string>;

  constructor(opts: HerdOptions) {
    const closeStale = opts.closeStaleTasks !== false;
    if (!closeStale) this.localAlertRefs = new Set();
    opts = { ...opts, profiles: opts.profiles.map(normalizeZcodeProfile) };
    this.opts = opts;
    this.mode = opts.mode;
    this.texts = coreTexts(opts.locale ?? DEFAULT_LOCALE);
    this.clock = opts.clock ?? systemClock;
    const storeOptions = opts.secrets === undefined ? {} : { secrets: opts.secrets };
    this.store = opts.store ?? Store.open(join(opts.home, "herd.db"), storeOptions);
    const runnerId = randomUUID();
    this.registry = new Registry(this.store, this.clock, closeStale ? undefined : runnerId);
    const inbox = new Inbox({
      channel: opts.channel,
      binding: opts.binding,
      store: this.store,
      clock: this.clock,
      ...(opts.remindMinutes === undefined ? {} : { remindMinutes: opts.remindMinutes }),
      ...(opts.timeoutMinutes === undefined ? {} : { timeoutMinutes: opts.timeoutMinutes }),
      ...(opts.secrets === undefined ? {} : { secrets: opts.secrets }),
      texts: this.texts,
      onAnswered: (item, answer, how) => this.toldApproval(item, answer, how),
    });
    this.board = new Board({
      channel: opts.channel,
      store: this.store,
      clock: this.clock,
      tasks: () => this.tasks(),
      onChange: () => {
        for (const f of this.ctx.following.values()) saveTask(this.ctx, f);
        // Set further down; a task that now waits on the owner starts the look (ADR 0081).
        this.waits?.nudge();
      },
      ...(opts.boardDebounceMs === undefined ? {} : { debounceMs: opts.boardDebounceMs }),
    });
    const watchdog = new Watchdog({
      clock: this.clock,
      onAlarm: (alarm) => void onAlarm(this.ctx, alarm),
      texts: this.texts,
      ...(opts.watchdogSeconds === undefined ? {} : { watchdogSeconds: opts.watchdogSeconds }),
      ...(opts.maxQuietMinutes === undefined ? {} : { maxQuietMinutes: opts.maxQuietMinutes }),
    });
    this.ctx = {
      runnerId,
      opts,
      store: this.store,
      registry: this.registry,
      board: this.board,
      inbox,
      watchdog,
      clock: this.clock,
      texts: this.texts,
      following: new Map<string, Following>(),
      mcp: new McpGateway(
        (taskId, report) => {
          const f = this.ctx.following.get(taskId);
          if (f !== undefined && !f.ended) applyReport(this.ctx, f, report);
        },
        {
          ...(opts.apps === undefined ? {} : { apps: opts.apps }),
          ...(opts.catalog === undefined ? {} : { catalog: opts.catalog }),
          currentRequest: (taskId) => this.ctx.following.get(taskId)?.request,
          approve: (taskId, calls) => approveAppCalls(this.ctx, taskId, calls),
          checkPreflight: (taskId, call) => blockDeniedOfficePreflight(this.ctx, taskId, call),
          denied: (title) => this.texts.appDenied(title),
          recordApps: (taskId, calls) => recordAppCalls(this.ctx, taskId, calls),
          ack: (taskId, text) => this.runner.ack(taskId, text),
        },
      ),
      // A 「重试」 card is kept with the owner's cards when it goes out, so it can be closed later.
      outbox: new Outbox(
        opts.channel,
        this.store,
        this.clock,
        (view, ref) => {
          if (!isHerderAlert(view)) return;
          const key = `${ref.channelId}:${ref.id}`;
          this.store.putOwnerCard(key, view);
          this.localAlertRefs?.add(key);
        },
        closeStale ? "shared" : "local",
      ),
      workspaces: new Workspaces(opts.home),
      sources: new SourceHealth(() => this.ctx, opts.sourceDownMinutes),
      herder: () => this.herder,
      mode: () => this.mode,
      github: () => this.github,
      mailbox: () => this.mailbox,
      waits: () => this.waits,
    };
    if (closeStale && opts.followUpScope && opts.channel.id === "weixin") {
      this.ctx.followUps = new FollowUps(
        this.store,
        this.ctx.outbox,
        this.clock,
        opts.followUpScope,
      );
    }
    this.relays = new Relay(this.ctx);
    this.runner = new TaskRunner(this.ctx, this.relays, this);
    this.owner = new OwnerCommands(this.ctx, this.relays, this);
    this.registry.onChange((row) => {
      watchdog.waiting(row.id, row.state === "waiting-approval");
      const f = this.ctx.following.get(row.id);
      if (f !== undefined) restage(this.ctx, f);
    });
    // Tasks from before a restart stay on the board and can be continued (ADR 0039).
    // `agentherd run` beside a running host must not end or ask about that host's tasks.
    // Board changes persist all followed tasks. A one-off runner must never
    // acquire a writable snapshot of another process's tasks.
    if (closeStale) {
      this.runner.restore(this.store.getState<string[]>(INTERRUPTED_STATE) ?? [], RESUME_ASK_MAX);
      // Outside steps that were running when AgentHerd stopped: nobody saw them end (ADR 0115).
      try {
        const unsure = this.store.recoverHostActions(this.clock.now().toISOString());
        if (unsure > 0) this.store.audit("actions.unsure", { count: unsure });
      } catch (error) {
        this.store.audit("actions.error", { message: (error as Error).message });
      }
    }
    const stopped = closeStale ? (this.store.getState<string[]>(INTERRUPTED_STATE) ?? []) : [];
    this.interrupted = stopped.filter(
      (id) => this.ctx.following.has(id) && this.store.matchesPiTransfer(id),
    );
    this.mailbox =
      opts.mailbox === undefined
        ? undefined
        : new Mailbox(this.ctx, {
            check: opts.mailbox.check,
            ...(opts.mailbox.tickMs === undefined ? {} : { tickMs: opts.mailbox.tickMs }),
            ...(opts.mailbox.digestHour === undefined
              ? {}
              : { digestHour: opts.mailbox.digestHour }),
            ...(opts.mailboxChanged === undefined ? {} : { changed: opts.mailboxChanged }),
          });
    this.waits = new WaitWatch(
      this.ctx,
      {
        keep: async (taskId) => {
          await this.runner.promptTask(taskId, this.texts.waitKeepPrompt, [], "owner");
        },
        stop: (taskId, why) => this.runner.letGo(taskId, why),
      },
      opts.waitAskMinutes,
    );
    if (this.ctx.followUps)
      this.ctx.followUps.beforeRecovery = async () => {
        await this.herder?.idle?.();
      };
    this.herder = opts.herder?.(this.herderHost());
    this.github =
      opts.github === undefined
        ? undefined
        : new GitHubWatch(this.ctx, opts.github, {
            prompt: (taskId, text) => this.runner.promptTask(taskId, text, [], "pull-request"),
          });
  }

  /** Replaces the Herder, e.g. after the owner chose another model. `undefined` turns it off. */
  /** The Herder now, if there is one. */
  herderPort(): HerderPort | undefined {
    return this.herder;
  }

  async setHerder(factory: HerderFactory | undefined): Promise<void> {
    const old = this.herder;
    this.herder = undefined;
    await old?.stop();
    this.herder = factory?.(this.herderHost());
    this.store.audit("herder.changed", { on: this.herder !== undefined });
    // What the old one had not finished is the new one's to take up (ADR 0062).
    if (this.started) this.herder?.resume?.();
  }

  hasHerder(): boolean {
    return this.herder !== undefined;
  }

  /** Agent profiles for tasks started after the change; running tasks keep theirs. */
  setProfiles(profiles: AgentProfile[]): void {
    this.opts.profiles = profiles;
  }

  getMode(): Mode {
    return this.mode;
  }

  /** Applies to permission requests that arrive after the change. */
  setMode(mode: Mode): void {
    this.mode = mode;
    this.store.audit("mode.changed", { mode });
  }

  /** Watched sources that are failing now (ADR 0050). */
  sources(): SourceState[] {
    return this.ctx.sources.list();
  }

  private herderHost(): HerderHost {
    const currentBinding = captureBinding(this.ctx);
    return {
      locale: this.opts.locale ?? DEFAULT_LOCALE,
      texts: this.texts,
      userHome: this.opts.userHome,
      ...(this.ctx.followUps
        ? {
            followUp: {
              candidates: () => {
                const current = this.ctx.followUps!.current();
                const items = current.flatMap((u) => {
                  if (u.taskId) {
                    const t = this.ctx.following.get(u.taskId)?.task;
                    return t
                      ? [
                          {
                            id: u.id,
                            key: u.key,
                            label: this.store.followSummary(t.title + " (" + t.project + ")"),
                          },
                        ]
                      : [];
                  }
                  return [];
                });
                const relay = this.relays.current();
                const active = relay && this.ctx.following.get(relay.taskId);
                if (
                  active &&
                  !active.ended &&
                  !items.some((item) => item.id === "task:" + active.task.id)
                ) {
                  items.push({
                    id: "task:" + active.task.id,
                    key: active.followTurn ?? active.task.id,
                    label: this.store.followSummary(active.task.title),
                  });
                }
                for (const w of this.readOnlyPrs?.list() ?? []) {
                  if (!w.paused)
                    items.push({
                      id: w.id,
                      key: current.find((u) => u.id === w.id)?.key ?? w.generation,
                      label: w.url,
                    });
                }
                return items;
              },
              watch: async (url: string) => {
                if (!this.readOnlyPrs) throw Error("GitHub is unavailable. No watch created.");
                return this.readOnlyPrs.watch(url);
              },
              read: async (id: string) => {
                if (!this.readOnlyPrs) throw Error("GitHub is unavailable.");
                if (!currentBinding()) throw Error("Pairing changed. Discard this draft.");
                const feedback = await this.readOnlyPrs.review(id);
                if (!currentBinding()) throw Error("Pairing changed. Discard this draft.");
                return feedback;
              },
              dismiss: (id: string, key: string) => this.ctx.followUps?.resolve(id, key),
            },
          }
        : {}),
      profiles: () =>
        this.opts.profiles.map((p) => ({
          id: p.id,
          name: p.name,
          ...(p.ownModels === true ? { ownModels: true } : {}),
        })),
      tasks: () => this.tasks(),
      taskProfileId: (taskId) => this.ctx.following.get(taskId)?.profile.id,
      openTasks: () => this.openTasks(),
      transcript: (taskId) => this.store.transcript(taskId),
      relayTaskId: () => this.relay()?.taskId,
      decisions: (limit) => this.store.recentDecisions(limit),
      models: () => this.opts.agentModels?.list() ?? [],
      apps: () => this.opts.appNames?.() ?? [],
      toolNotes: () => this.opts.toolNotes?.() ?? [],
      ...(this.opts.catalog === undefined ? {} : { catalog: () => this.opts.catalog?.() }),
      actionChoices: () => readActionChoices(this.store),
      ...(this.opts.openConnection === undefined
        ? {}
        : {
            openConnection: (name: string, app?: string) =>
              (this.opts.openConnection as NonNullable<HerdOptions["openConnection"]>)(name, app),
          }),
      ...(this.opts.feeds === undefined
        ? {}
        : {
            feeds: () => this.opts.feeds?.on() ?? [],
            readFeed: (source: FeedSource, query: FeedQuery, mark: boolean) =>
              (this.opts.feeds as NonNullable<HerdOptions["feeds"]>).read(source, query, mark),
          }),
      ...(this.opts.westock === undefined
        ? {}
        : {
            westock: () => (this.opts.westock as NonNullable<HerdOptions["westock"]>).state(),
            stockQuote: (query: string) =>
              (this.opts.westock as NonNullable<HerdOptions["westock"]>).quote(query),
          }),
      ...(this.opts.danjuan === undefined
        ? {}
        : {
            danjuan: () => (this.opts.danjuan as NonNullable<HerdOptions["danjuan"]>).state(),
            fundHoldings: (query?: { days?: number; account?: string }) =>
              (this.opts.danjuan as NonNullable<HerdOptions["danjuan"]>).holdings(query),
          }),
      ...(this.opts.socials === undefined ? {} : { socialWatches: () => this.socialWatchLines() }),
      ...(this.mailbox === undefined
        ? {}
        : {
            mailboxSources: () => this.mailbox?.list() ?? [],
            addMailboxSource: (input: MailboxSourceInput) => this.needMailbox().add(input),
            changeMailboxSource: (id: string, patch: MailboxPatch) =>
              this.needMailbox().set(id, patch),
            removeMailboxSource: (id: string) => this.mailbox?.remove(id) ?? false,
            tryMailboxSource: (input: MailboxSourceInput) => this.needMailbox().tryOut(input),
            fileLetters: (items: { id: number; fate: LetterFate; why: string }[]) =>
              this.needMailbox().file(items),
          }),
      sources: () => this.ctx.sources.list(),
      checkModel: async (ref) => this.opts.agentModels?.check?.(ref) ?? { ok: true },
      startTask: async (
        profileId,
        cwd,
        title,
        prompt,
        model,
        images,
        allowed,
        initialPage,
        request,
      ) => {
        const { taskId, turn } = await this.startTask(
          profileId,
          cwd,
          title,
          prompt,
          model,
          images,
          allowed,
          "herder",
          initialPage,
          request,
        );
        turn.catch(() => {});
        return taskId;
      },
      promptTask: async (taskId, text, images, ownerAuthorized, request) => {
        const { turn } = await this.runner.admitPrompt(
          taskId,
          text,
          images,
          "herder",
          false,
          ownerAuthorized,
          request,
        );
        // Completion, failure and cancellation are reported by the runner.
        void turn.catch(() => {});
        return { taskId, status: "accepted" };
      },
      renameTask: (taskId, name) => this.runner.renameTask(taskId, name),
      cancelTurn: (taskId) => this.cancelTurn(taskId),
      endTask: (taskId) => this.endTask(taskId, this.texts.endedByOwner),
      startRelay: (taskId) => this.relays.start(taskId),
      endRelay: () => this.relays.end("ended by the Herder"),
      say: (text) => this.owner.herderSays(text),
      ask: (text, options, follow) => this.owner.ask(text, options, false, follow),
      alert: (text, retry) =>
        send(this.ctx, {
          kind: "text",
          text,
          tone: "error",
          ...(retry
            ? {
                target: HERDER_RETRY_TARGET,
                options: [{ action: "retry", label: this.texts.retry }],
              }
            : {}),
        }),
      closeAlerts: (why) => this.closeHerderAlerts(why),
      noticeLevels: () => noticeLevels(this.store),
      setNoticeLevel: (kind, level) => setNoticeLevel(this.store, kind, level),
      audit: (type, data) => this.store.audit(type, data),
      ...(this.opts.toolProgress ? { toolProgress: this.opts.toolProgress } : {}),
      recordRequest: (request) => this.store.addHerderRequest(request),
      recordTurn: (role, text, taskId) => {
        this.store.addHerderTurn(role, text, taskId);
        this.opts.herderTurnAdded?.();
      },
      ...(this.opts.suggestion === undefined ? {} : { suggestion: this.opts.suggestion }),
      ...(this.opts.plugins === undefined ? {} : { plugins: this.opts.plugins }),
      memory: this.store.memory,
      ...(this.opts.embedder === undefined ? {} : { embedder: this.opts.embedder }),
      ...(this.opts.memoryComplete === undefined
        ? {}
        : { memoryComplete: this.opts.memoryComplete }),
      getState: (key) => this.store.getState(key),
      setState: (key, value) => this.store.setState(key, value),
      herderLog: () => this.store.herderLog(),
      writeHerderLog: (from, messages) => this.store.writeHerderLog(from, messages),
      herderFolds: () => this.store.herderFolds(),
      saveHerderContext: (key, state, folds) => this.store.saveHerderContext(key, state, folds),
      recordPrompt: (prompt) => this.store.putHerderPrompt(prompt),
      herderEvent: (kind, data, round) => this.store.addHerderEvent(kind, data, round),
    };
  }

  /**
   * One message from a task's `agentherd` MCP server. Throws `UnknownTokenError` for a token no
   * running task holds.
   */
  mcp(token: string, msg: JsonRpcMessage): Promise<JsonRpcMessage | undefined> {
    return this.ctx.mcp.handle(token, msg);
  }

  /** Inspect only receipts issued by this live pairing. No approval or transfer here. */
  completedPages(owner: string, now: number, taskId?: string) {
    const ctx = this.ctx;
    if (
      ctx.opts.channel.id !== "weixin" ||
      !ctx.opts.followUpScope ||
      owner !== ctx.opts.binding.ownerId ||
      !captureBinding(ctx)()
    )
      return [];
    return ctx.store.completedPages(owner, pageScope(ctx), now, taskId);
  }

  /** All tasks this Herd follows or followed. */
  tasks(): Task[] {
    return allTasks(this.ctx);
  }

  /**
   * Whether a task may still name, in a report not sent yet, a document it wrote: one is starting,
   * in a turn (an approval in it included) or its report is being written (ADR 0108). The stage
   * alone does not say it: a `herd_report` makes it done before the turn ends.
   */
  busy(): boolean {
    for (const f of this.ctx.following.values()) {
      if (f.reporting === true || f.starting === true || f.task.stage === "queued") return true;
      const state = this.ctx.registry.get(f.task.id)?.state;
      if (state === "starting" || state === "working" || state === "waiting-approval") return true;
    }
    return false;
  }

  /** A task's conversation; `live` is reply text still being written. */
  transcript(taskId: string): { entries: TranscriptEntry[]; live: string } {
    const f = this.ctx.following.get(taskId);
    return { entries: this.store.transcript(taskId), live: f?.ended ? "" : (f?.pending ?? "") };
  }

  /** Tasks whose agent is still running. */
  openTasks(): Task[] {
    return openTasks(this.ctx);
  }

  /** The active relay, if its task is still open. */
  relay(): RelayState | undefined {
    return this.relays.current();
  }

  get readOnlyPrs() {
    return this.github?.readOnly;
  }
  get followUps() {
    return this.ctx.followUps;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    // Agents are not running after a restart, so an old relay points at nothing.
    const relay = this.relays.stored();
    this.relays.reset();
    // The pet wrapper marks its local injections; the channel adapters only pass the inbound.
    await this.opts.channel.start(
      this.opts.binding,
      (inbound, source: OwnerInputSource = "channel") => this.owner.handle(inbound, source, true),
    );
    this.store.audit("herd.started", { mode: this.mode, channel: this.opts.channel.id });
    // A 「重试」 card from the last run waits on nothing: what it held is taken up again below.
    void this.closeHerderAlerts("stale");
    // What the last run could not send goes out now.
    if (this.opts.closeStaleTasks !== false) this.store.settleResumeNotice();
    this.ctx.outbox.start();
    this.github?.start();
    this.mailbox?.start();
    // A one-off run beside a host leaves that host's tasks alone.
    if (this.opts.closeStaleTasks !== false) this.waits.start();
    await this.endOldRelay(relay?.taskId);
    await this.askToResume();
    // The owner's messages the last run had not finished are taken up now (ADR 0062).
    this.herder?.resume?.();
    if (this.opts.closeStaleTasks !== false) {
      this.schedulePiScan();
      void this.runner.cleanupWorkspaces().catch((error: Error) => {
        this.store.audit("workspace.error", { step: "cleanup", message: error.message });
      });
    }
  }

  /** Retry only verified orphan claims. The interval is never an exit proof. */
  private schedulePiScan(): void {
    if (this.stopPiScan || process.platform === "win32") return;
    this.piScan = this.clock.after(10000, () => {
      if (this.stopPiScan) return;
      try {
        for (const id of this.store.piTransferIds()) {
          try {
            if (this.store.recoverPiTransfers(id).length) this.recoveredPi.add(id);
          } catch {
            // A failed transaction retains the claim for the next scan.
          }
        }
        for (const id of this.recoveredPi) {
          try {
            if (this.runner.restoreRecoveredPi(id)) this.stageRecoveredPi(id);
            this.recoveredPi.delete(id);
          } catch {
            // Keep the exact ID across board or outbox failures.
          }
        }
      } catch {
        // A temporarily unavailable database must not stop subsequent scans.
      } finally {
        this.schedulePiScan();
      }
    });
  }

  /** A late notice must not replace the owner's current interactive question. */
  private stageRecoveredPi(id: string): void {
    const f = this.ctx.following.get(id);
    if (!f || !f.ended) return;
    const rows: OutboxRow[] = [];
    this.store.takeInterrupted([id], 1, () => {
      const title = [f.task.title, ...this.unsureLines(id, true)].join("\n");
      const row = this.ctx.outbox.prepare(
        { kind: "text", text: this.texts.interruptedTasks([title]) },
        id,
      );
      this.store.addOutbox(row);
      rows.push(row);
    });
    for (const row of rows) void this.ctx.outbox.attempt(row);
  }

  /**
   * Closes the Herder's 「重试」 cards (ADR 0037): the unsent ones never go out, the sent ones
   * lose their button and say why. Out-of-date cards must not keep waiting for the owner.
   */
  private async closeHerderAlerts(why: "done" | "stale"): Promise<void> {
    const dropped = this.ctx.outbox.drop(isHerderAlert);
    const cards = this.store
      .ownerCards(OWNER_CARDS_KEEP)
      .filter(
        (c) => (!this.localAlertRefs || this.localAlertRefs.has(c.ref)) && isHerderAlert(c.view),
      );
    const text = why === "done" ? this.texts.herderHeldDone : this.texts.herderHeldStale;
    const view = { kind: "text" as const, text, target: HERDER_RETRY_TARGET };
    let closed = 0;
    for (const card of cards) {
      const at = card.ref.indexOf(":");
      if (at <= 0) continue;
      try {
        await this.opts.channel.update(
          { channelId: card.ref.slice(0, at), id: card.ref.slice(at + 1) },
          view,
        );
        this.store.putOwnerCard(card.ref, view);
        this.localAlertRefs?.delete(card.ref);
        closed++;
      } catch (error) {
        this.store.audit("herder.alert.error", {
          ref: card.ref,
          message: (error as Error).message,
        });
      }
    }
    if (dropped > 0 || closed > 0)
      this.store.audit("herder.alert.closed", { why, dropped, closed });
  }

  /** A relay the last run left open points at an agent that is gone: show it ended. */
  private async endOldRelay(taskId: string | undefined): Promise<void> {
    if (taskId === undefined || !this.interrupted.includes(taskId)) return;
    const task = this.ctx.following.get(taskId)?.task;
    if (task === undefined) return;
    await send(this.ctx, { kind: "relay", taskId, taskLabel: task.title, active: false });
  }

  /** Offer continuation without starting work. ZCode needs a direct reply to its own notice. */
  private async askToResume(): Promise<void> {
    if (this.interrupted.length === 0) return;
    const t = this.texts;
    const rows: OutboxRow[] = [];
    const tasks: Task[] = [];
    const lines: string[] = [];
    let fallback: OutboxRow | undefined;
    const outbox = this.ctx.outbox;
    // The queue, action evidence and all outgoing notices move together.
    // No channel call runs inside the SQLite transaction.
    this.store.takeInterrupted(this.interrupted, RESUME_ASK_MAX, (ids) => {
      const titles: string[] = [];
      for (const id of ids) {
        const f = this.ctx.following.get(id);
        if (!f) throw Error("Missing interrupted task");
        const task = f.task;
        if (f.profile.id === ZCODE_PROFILE) {
          rows.push(
            outbox.prepare(
              { kind: "text", text: t.interruptedZCode(task.title), taskLabel: task.title },
              id,
            ),
          );
          continue;
        }
        tasks.push(task);
        const unsure = this.unsureLines(id);
        titles.push([task.title, ...unsure].join("\n"));
        lines.push(`- ${task.title}（${task.project} · ${task.agent}）`, ...unsure);
      }
      if (titles.length) {
        const notice = outbox.prepare({ kind: "text", text: t.interruptedTasks(titles) });
        if (this.herder === undefined) rows.push(notice);
        else {
          this.store.holdResumeNotice(notice);
          fallback = notice;
        }
      }
      for (const row of rows) this.store.addOutbox(row);
    });
    this.interrupted = [];
    await Promise.all(rows.map((row) => outbox.attempt(row)));
    if (!fallback) return;
    const options =
      tasks.length === 1
        ? [t.resumeYes, t.resumeNo]
        : [t.resumeAll, t.resumeNo, ...tasks.slice(0, 2).map((task) => t.resumeOnly(task.title))];
    try {
      await this.owner.ask(t.resumeQuestion(lines.join("\n")), [...options, t.otherOption], true);
    } catch {
      const pending = this.store.settleResumeNotice(fallback.id);
      if (pending) await outbox.attempt(pending);
      return;
    }
    this.store.settleResumeNotice(fallback.id, true);
    this.store.audit("tasks.resume-asked", { taskIds: tasks.map((task) => task.id) });
  }

  /** A task's outside actions nobody saw end, for the restart question; then marked told (ADR 0115). */
  private unsureLines(taskId: string, retryOnFailure = false): string[] {
    try {
      const unsure = this.store.actions.untold(taskId, "owner");
      this.store.actions.told(
        unsure.map((a) => a.id),
        "owner",
      );
      const lines = unsure
        .slice(0, UNSURE_SHOWN)
        .map((a) => this.texts.unsureLine(shortTitle(a.title)));
      if (unsure.length > UNSURE_SHOWN)
        lines.push(this.texts.unsureMore(unsure.length - UNSURE_SHOWN));
      return lines;
    } catch (error) {
      // The late scan can retry the whole transaction without dropping action evidence.
      if (retryOnFailure) throw error;
      this.store.audit("actions.error", { taskId, message: (error as Error).message });
      return [];
    }
  }

  /** The outside actions of a task, oldest first (ADR 0115). */
  actions(taskId: string): OutsideAction[] {
    return this.store.actions.forTask(taskId);
  }

  /** Direct injection does not establish channel provenance. */
  handle(inbound: Inbound): Promise<void> {
    return this.owner.handle(inbound, "local");
  }

  addRule(rule: Rule): void {
    this.store.insertRule(rule);
  }

  /**
   * Starts an agent for a task, runs the owner's prompt to the end of the turn, sends the
   * completion report, then closes the agent. The task stays on the board.
   */
  async run(profileId: string, cwd: string, prompt: string): Promise<RunResult> {
    const { taskId, turn } = await this.startTask(profileId, cwd, prompt);
    try {
      return await turn;
    } finally {
      await this.endTask(taskId, this.texts.runFinished);
    }
  }

  /**
   * Starts an agent and a session for a task and sends the owner's text as the first prompt.
   * Returns once the session exists; `turn` settles when the first turn ends.
   */
  startTask(
    profileId: string,
    cwd: string | undefined,
    ownerText: string,
    prompt: string = ownerText,
    model?: string,
    images?: OwnerImage[],
    allowed?: readonly OutboundStep[],
    from: PromptFrom = "owner",
    initialPage?: string,
    request?: OwnerRequest,
  ): Promise<{ taskId: string; turn: Promise<RunResult> }> {
    return this.runner.startTask(
      profileId,
      cwd,
      ownerText,
      prompt,
      model,
      images,
      allowed,
      from,
      initialPage,
      request,
    );
  }

  /**
   * Sends a prompt to an open task. Queued while a turn runs; settles when its turn ends.
   * `from` says who sent it, which decides what reaches the owner's phone (ADR 0061).
   */
  promptTask(
    taskId: string,
    text: string,
    images?: OwnerImage[],
    from: PromptFrom = "owner",
    request?: OwnerRequest,
  ): Promise<RunResult> {
    return this.runner.promptTask(taskId, text, images, from, false, false, request);
  }

  /** Cancels the current turn of a task, then sends the text as the next prompt. */
  interruptTask(
    taskId: string,
    text: string,
    images?: OwnerImage[],
    from: PromptFrom = "owner",
    request?: OwnerRequest,
  ): Promise<RunResult> {
    return this.runner.interruptTask(taskId, text, images, from, request);
  }

  /** Cancels the current turn of a task, if one is running. */
  cancelTurn(taskId: string): Promise<void> {
    return this.runner.cancelTurn(taskId);
  }

  /** Closes the agent of a task. The task stays on the board. */
  endTask(taskId: string, why: string): Promise<void> {
    return this.runner.endTask(taskId, why);
  }

  /**
   * The owner stopped a task from the app (ADR 0072): the same as telling the Herder it is
   * finished. Its agent stops; the task stays and can be continued.
   */
  async stopTask(taskId: string): Promise<void> {
    if (!this.tasks().some((t) => t.id === taskId)) throw new Error(`no task ${taskId}`);
    // Also a task that ended while it waited on the owner stops waiting (ADR 0081).
    await this.runner.letGo(taskId, this.texts.endedByOwner);
  }

  /**
   * Tells the owner something in the Herder's conversation, without a model call: the line
   * is sent like any reply and kept with the Herder's lines, so the pet shows it too.
   * Used by the host for a finished document (ADR 0108).
   */
  async tell(text: string, taskId?: string): Promise<void> {
    this.store.addHerderTurn("herder", text, taskId);
    this.opts.herderTurnAdded?.();
    await say(this.ctx, text, undefined, undefined, taskId);
  }

  /** Looks at the tasks that wait on the owner now (tests). */
  checkWaiting(): Promise<void> {
    return this.waits.check();
  }

  private needMailbox(): Mailbox {
    if (this.mailbox === undefined) throw new Error("there is no mailbox here");
    return this.mailbox;
  }

  /** Looks at every due mailbox source now and delivers what came. For tests. */
  checkMailbox(): Promise<void> {
    return this.mailbox?.tick() ?? Promise.resolve();
  }

  /**
   * Turned-on platforms for the Herder: whether each is signed in, and whether the mailbox tells
   * the owner about its comments and mentions (ADR 0100).
   */
  private socialWatchLines(): {
    platform: SocialPlatform;
    name: string;
    ready: boolean;
    watch: { mentions: boolean };
  }[] {
    const sources = this.mailbox?.list() ?? [];
    return (this.opts.socials?.() ?? []).map((s) => ({
      platform: s.platform,
      name: s.name,
      ready: s.ready(),
      watch: {
        mentions: sources.some(
          (m) => m.kind === "social" && m.config.platform === s.platform && !m.paused,
        ),
      },
    }));
  }

  /** Puts the task's version of the files both it and the owner changed into the project. */
  takeTaskVersion(taskId: string): Promise<void> {
    return this.runner.takeTaskVersion(taskId);
  }

  /** Tells the Herder how an approval card was answered, so it can offer to keep it (ADR 0057). */
  private toldApproval(item: Item, answer: OwnerAnswer, how: "owner" | "skip" | "timeout"): void {
    const task = this.ctx.following.get(item.sessionId)?.task;
    this.herder?.event({
      kind: "approval",
      ...(task === undefined ? {} : { taskId: task.id }),
      title: task?.title ?? item.title,
      text: item.title,
      outcome:
        how === "timeout"
          ? "timed out"
          : how === "skip"
            ? "skipped"
            : answer === "allow"
              ? "allowed"
              : "refused",
    });
  }

  /** Read and revoke only. New project permissions always need a fresh owner card. */
  async projectPermissions() {
    if (!this.owner.projects) throw Error("项目授权需要有效的微信配对");
    return this.owner.projects.list();
  }

  revokeProjectPermission(code: string) {
    return typeof code === "string" && this.owner.projects?.revoke(code) === true;
  }

  /** End file authority synchronously, even if the Host still has work to drain. */
  stopFileGrants(): void {
    this.owner.stopGrants();
  }

  async stop(): Promise<void> {
    this.stopFileGrants();
    this.ctx.followUps?.stop();
    this.stopPiScan = true;
    this.piScan?.cancel();
    this.runner.stopDispatch();
    await this.herder?.stop();
    this.board.stop();
    this.ctx.watchdog.stop();
    this.relays.stop();
    // Remember what was cut off, so the next start can ask whether to continue it.
    const cut = [...this.ctx.following.values()]
      .filter((f) => !f.ended && unfinished(f))
      .map((f) => f.task.id);
    let retryQueue = false;
    try {
      this.store.queueInterrupted(cut);
    } catch {
      // A transient write failure must not prevent closing the agents.
      retryQueue = true;
    }
    if (cut.length > 0 && this.started) {
      const titles = cut.map((id) => this.ctx.following.get(id)?.task.title ?? id);
      await say(this.ctx, this.texts.stoppingTasks(titles));
    }
    for (const f of this.ctx.following.values()) {
      if (!f.ended) await this.endTask(f.task.id, this.texts.agentherdStopped);
    }
    await this.runner.settle(STOP_SETTLE_MS);
    await this.runner.settleLaunches();
    await this.ctx.inbox.stop();
    this.ctx.outbox.stop();
    this.github?.stop();
    this.mailbox?.stop();
    this.waits.stop();
    if (this.started) await this.opts.channel.stop();
    if (retryQueue) this.store.queueInterrupted(cut);
    this.runner.releaseOneOff();
    this.store.audit("herd.stopped", {});
    if (this.opts.store === undefined) this.store.close();
  }
}
