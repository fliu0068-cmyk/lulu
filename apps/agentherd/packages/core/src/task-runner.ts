import { checklistGaps } from "./checklist.ts";
import { weixinDir } from "./weixin-dir.ts";
import { eligibleTextTask, isolatedText, type TextResult } from "./weixin-text.ts";
import { fenceFailedPiInit, requiresDesktopOwner } from "./weixin-text-state.ts";
// Task lifecycle: start an agent, run prompts one turn at a time, end the task.

import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { type AgentConnection, type StdioMcpServer, startAgent } from "@agentherd/acp-client";
import type { AgentProfile, MessageRef, ToolCallInfo } from "@agentherd/protocol";
import { bridgeVersionError, ZCODE_PROFILE } from "@agentherd/protocol";
import type { OutboundStep } from "@agentherd/rules";
import {
  type Following,
  firstLine,
  type HerdContext,
  type PromptFrom,
  type QueuedPrompt,
  type RunResult,
  saveTask,
  say,
  send,
  steerable,
  type TaskOps,
  withModel,
} from "./herd-context.ts";
import type { OwnerImage } from "./herder-port.ts";
import { LESSON_JOB } from "./memory-store.ts";
import { noteToolCall, type OutsideAction, unsureNote } from "./outside-actions.ts";
import { ACK_WORDS_MAX, tooLong } from "./owner-text.ts";
import { onPermission } from "./permission.ts";
import type { Relay } from "./relay.ts";
import { REPLY_HINT_CHARS, replyHint } from "./report.ts";
import type { StoredTask, TranscriptEntry } from "./store.ts";
import { askSummary, flushReply, notice, sendReport, setReport } from "./task-report.ts";
import { projectName, taskTitle } from "./tasks.ts";
import type { CoreTexts } from "./texts.ts";
import type { TaskWorkspace } from "./workspace.ts";

export const SESSION_IDLE_MINUTES = 60;
/** Minutes between checks on work an agent left running in the background. */
export const BACKGROUND_CHECK_MINUTES = 5;
/** Checks before the task is reported anyway (about half an hour). */
export const BACKGROUND_MAX_CHECKS = 6;

/** An owner's message this old no longer counts as the request a new turn answers. */
export const OWNER_MESSAGE_FRESH_MS = 5 * 60_000;
/** At most this many models are tried for one task before it fails. */
export const MAX_MODEL_SWITCHES = 3;
/** Saved tasks loaded when AgentHerd starts (ADR 0039). */
export const TASKS_RESTORED = 50;
/** Characters of the earlier conversation given to an agent that could not open its session. */
export const HISTORY_MAX_CHARS = 8000;
/** Target of the 「用任务的版本」 button, followed by the task id (ADR 0043). */
export const WORKSPACE_TARGET = "workspace:";

function containsFolder(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

/**
 * The `agentherd` MCP server for a new or loaded session, with a fresh token for the task
 * (docs/spec/09-agent-tools.md §1). None when the host has no gateway or the profile opts out.
 */
function mcpServers(ctx: HerdContext, f: Following, connection: AgentConnection): StdioMcpServer[] {
  const make = ctx.opts.mcpServer;
  const profile = connection.profile;
  if (make === undefined || profile.mcp === false) return [];
  const ready =
    profile.mode === undefined
      ? undefined
      : () =>
          !f.ended &&
          f.modeConfirmed === true &&
          f.connection === connection &&
          f.agentSessionId !== undefined &&
          connection.sessionMode(f.agentSessionId) === profile.mode;
  return [make(ctx.mcp.register(f.task.id, ready))];
}

export class TaskRunner {
  private readonly ctx: HerdContext;
  private readonly relay: Relay;
  private readonly ops: TaskOps;
  /** Session work and teardown must finish before the same task can publish a new session. */
  private readonly turns = new Map<Following, Promise<unknown>>();
  private readonly steering = new Map<Following, Set<Promise<void>>>();
  private readonly ending = new Map<Following, Promise<void>>();
  private readonly reopening = new Map<AbortController, Promise<void>>();
  private readonly starting = new Map<
    AbortController,
    { pending: Promise<unknown>; task?: Following }
  >();
  private readonly startingTasks = new Map<Following, Promise<unknown>>();
  private readonly textTurns = new Map<
    string,
    { abort: AbortController; pending: Promise<TextResult> }
  >();
  private stopping = false;

  // A steer can join a turn without replacing its Promise. Retire the epoch on
  // every new input, approval request, cancellation and connection change.
  private readonly textEpochs = new WeakMap<
    Following,
    { epoch: string; connection: AgentConnection; controller: AbortController }
  >();

  private ambiguousPi(f: Following): boolean {
    return (
      f.profile.id === "pi" &&
      !!f.agentSessionId?.toLowerCase().startsWith("pi-") &&
      !this.ctx.store.ownsTextSession(f.task.id, f.agentSessionId)
    );
  }

  private invalidateText(f: Following) {
    const ticket = this.textEpochs.get(f);
    this.textEpochs.delete(f);
    ticket?.controller.abort();
  }

  desktopRelay(id: string) {
    const f = this.ctx.following.get(id);
    if (f) this.invalidateText(f);
    const active = this.textTurns.get(id);
    active?.abort.abort();
    return !active;
  }

  textHandoff(id: string) {
    const f = this.ctx.following.get(id);
    if (
      !f?.connection ||
      this.stopping ||
      this.textTurns.has(id) ||
      this.ending.has(f) ||
      this.startingTasks.has(f) ||
      this.steering.has(f) ||
      this.relay.stored()?.taskId === id ||
      !eligibleTextTask(this.ctx, f, true) ||
      (!f.busy && (!f.finished || f.reporting || this.turns.has(f)))
    )
      return;
    const base = this.ctx.opts.profiles.find((p) => p.id === "pi");
    if (!base || !this.ctx.opts.agentModels || !f.task.model) return;
    try {
      const models = this.ctx.opts.agentModels;
      const launch = withModel(
        base,
        models.previewLaunch
          ? models.previewLaunch("pi", f.task.model)
          : models.launchFor("pi", f.task.model),
      );
      if (
        JSON.stringify([launch.command, launch.env]) !==
        JSON.stringify([f.connection.profile.command, f.connection.profile.env])
      )
        return;
    } catch {
      return;
    }
    let ticket = this.textEpochs.get(f);
    if (ticket?.connection !== f.connection) {
      this.invalidateText(f);
      ticket = { epoch: randomUUID(), connection: f.connection, controller: new AbortController() };
      this.textEpochs.set(f, ticket);
    }
    return { epoch: ticket.epoch, waiting: f.busy, signal: ticket.controller.signal };
  }

  canRelayText(id: string): boolean {
    const f = this.ctx.following.get(id);
    if (f && !f.ended) return this.textHandoff(id)?.waiting === false;
    return (
      !!f &&
      this.relay.stored()?.taskId !== id &&
      !this.stopping &&
      !this.textTurns.has(id) &&
      !this.ending.has(f) &&
      !this.turns.has(f) &&
      !this.steering.has(f) &&
      !this.startingTasks.has(f) &&
      eligibleTextTask(this.ctx, f)
    );
  }

  async relayText(
    id: string,
    text: string,
    valid: () => boolean,
    signal?: AbortSignal,
  ): Promise<TextResult> {
    const f = this.ctx.following.get(id);
    if (
      !f ||
      !this.canRelayText(id) ||
      typeof text !== "string" ||
      !text.trim() ||
      text.length > 800 ||
      text.includes("\0") ||
      /^[!／！/]/u.test(text.trim())
    )
      return "denied";
    const abort = new AbortController();
    const ticket = this.textEpochs.get(f);
    const live = !f.ended;
    let transfer: string | undefined;
    const pending = Promise.resolve()
      .then(async (): Promise<TextResult> => {
        transfer =
          f.piTransfer ??
          this.ctx.store.claimPiTransfer(
            id,
            live && process.platform !== "win32" ? f.connection?.pid : undefined,
          );
        if (!transfer) return "denied";
        f.piTransfer = transfer;
        let handoff: { releaseId: string; proof: string } | undefined;
        if (live) {
          const conn = f.connection;
          const sid = f.agentSessionId;
          const active = () => !this.stopping && !signal?.aborted && !abort.signal.aborted;
          const allowed = () =>
            active() && valid() === true && active() && this.relay.stored()?.taskId !== id;
          if (
            !ticket ||
            !conn?.releaseText ||
            !sid ||
            !allowed() ||
            ticket !== this.textEpochs.get(f) ||
            !eligibleTextTask(this.ctx, f, true) ||
            f.busy ||
            f.reporting ||
            !f.finished
          )
            return "denied";
          // A crash during retirement must not turn an unverified exit into a
          // resumable closed task. Only this transfer can consume the marker
          // after the isolated bridge verifies the original session.
          const releaseId = this.ctx.store.beginPiShutdown(id);
          if (!releaseId) return "denied";
          f.idleTimer?.cancel();
          this.ctx.mcp.revoke(id);
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const proof = await Promise.race([
              conn.releaseText(sid),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(Error("Pi retirement timeout")), 8000);
                timer.unref();
              }),
            ]);
            if (proof) handoff = { releaseId, proof };
          } catch {
            this.ctx.store.audit("weixin.text.release-failed", { taskId: id });
          } finally {
            clearTimeout(timer);
            await this.closeOpenTask(f, "Desktop session retired for isolated text");
          }
          if (!handoff || !conn.piExitVerified) {
            if (handoff) this.ctx.store.audit("weixin.text.exit-unverified", { taskId: id });
            return "denied";
          }
          this.ctx.store.audit("weixin.text.released", { taskId: id });
          if (!allowed() || f.agentSessionId !== sid) return "denied";
        }
        return isolatedText(this.ctx, f, text, valid, abort, transfer, signal, handoff);
      })
      .finally(() => {
        this.textTurns.delete(id);
        if (transfer && f.ended) {
          delete f.piTransfer;
          this.ctx.store.releasePiTransfer(id, transfer);
        }
      })
      .catch((): TextResult => "unknown");
    this.textTurns.set(id, { abort, pending });
    return pending;
  }
  // Insertion order gives earlier waiters priority without blocking unrelated folders.
  private readonly folders = new Map<Following, string>();

  private folderReady(f: Following): boolean {
    if (!this.ctx.opts.serializeLocalFolders) return true;
    let path = this.folders.get(f);
    if (path === undefined) {
      const dir = f.workspace?.top ?? f.cwd;
      try {
        path = realpathSync.native(dir);
      } catch {
        path = resolve(dir);
      }
      this.folders.set(f, path);
    }
    for (const [earlier, other] of this.folders) {
      if (earlier === f) break;
      if (earlier.workspace?.kind === "copy" && f.workspace?.kind === "copy") continue;
      if (containsFolder(other, path) || containsFolder(path, other)) return false;
    }
    return true;
  }

  private releaseFolder(f: Following): void {
    if (!this.folders.delete(f)) return;
    for (const waiting of this.folders.keys()) {
      if (!waiting.busy) void this.pump(waiting);
    }
  }

  constructor(ctx: HerdContext, relay: Relay, ops: TaskOps) {
    this.ctx = ctx;
    this.relay = relay;
    this.ops = ops;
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
    images: OwnerImage[] = [],
    allowed: readonly OutboundStep[] = [],
    from: PromptFrom = "owner",
    beforeStart?: (id: string, cwd: string) => void,
  ): Promise<{ taskId: string; turn: Promise<RunResult> }> {
    if (this.stopping) return Promise.reject(new Error("Lulu is stopping"));
    const abort = new AbortController();
    const pending = this.startFresh(
      profileId,
      cwd,
      ownerText,
      prompt,
      model,
      images,
      allowed,
      from,
      abort,
      beforeStart,
    ).finally(() => {
      if (launch.task !== undefined) this.startingTasks.delete(launch.task);
      this.starting.delete(abort);
    });
    const launch: { pending: Promise<unknown>; task?: Following } = { pending };
    this.starting.set(abort, launch);
    return pending;
  }

  private async startFresh(
    profileId: string,
    cwd: string | undefined,
    ownerText: string,
    prompt: string,
    model: string | undefined,
    images: OwnerImage[],
    allowed: readonly OutboundStep[],
    from: PromptFrom,
    abort: AbortController,
    beforeStart?: (id: string, cwd: string) => void,
  ): Promise<{ taskId: string; turn: Promise<RunResult> }> {
    const { signal } = abort;
    signal.throwIfAborted();
    const { ctx } = this;
    const found = ctx.opts.profiles.find((p) => p.id === profileId);
    if (found === undefined) throw new Error(`unknown agent profile "${profileId}"`);
    // An agent with its own models (Antigravity, ADR 0104) takes the owner's model by name.
    const own = found.ownModels === true;
    if (!own) model = await this.configuredModel(profileId, model);
    let profile = found;
    if (model !== undefined && !own) {
      if (ctx.opts.agentModels === undefined) throw new Error("no model list to choose from");
      profile = withModel(found, ctx.opts.agentModels.launchFor(profileId, model));
    }
    const sessionId = randomUUID();
    signal.throwIfAborted();
    const workspace = await this.workspaceFor(sessionId, cwd);
    if (signal.aborted) {
      await ctx.workspaces.remove(workspace);
      signal.throwIfAborted();
    }
    const now = ctx.clock.now().toISOString();
    const f: Following = {
      task: {
        id: sessionId,
        title: taskTitle(ownerText),
        project:
          workspace.kind === "scratch"
            ? ctx.texts.noProject
            : projectName(workspace.project ?? workspace.cwd),
        agent: model === undefined ? profile.name : `${profile.name} · ${model}`,
        ...(model === undefined ? {} : { model }),
        stage: "queued",
        lastReport: ctx.texts.starting,
        startedAt: now,
        updatedAt: now,
        automaticDecisions: [],
        ...(allowed.length === 0 ? {} : { allowedSteps: [...new Set(allowed)] }),
      },
      profile,
      cwd: workspace.cwd,
      workspace,
      alarm: false,
      finished: false,
      failed: false,
      ended: false,
      turn: { text: "", toolCalls: 0 },
      turnFrom: from,
      offs: [],
      queue: [],
      busy: false,
      starting: true,
    };
    // Publish the generated ID to the caller before registration or any agent turn.
    try {
      beforeStart?.(sessionId, workspace.cwd);
      if (ctx.opts.closeStaleTasks === false) ctx.store.reserveOneOff(sessionId, ctx.runnerId);
      else if (profile.id === "pi" && !weixinDir(ctx.opts.home, f.cwd)) {
        const claim = ctx.store.claimPiTransfer(sessionId);
        if (!claim) throw Error("Pi session transfer in progress");
        f.piTransfer = claim;
      }
    } catch (error) {
      await ctx.workspaces.remove(workspace);
      throw error;
    }
    ctx.following.set(sessionId, f);
    // Pull requests the owner names in the request are followed for this task (ADR 0051).
    ctx
      .github()
      ?.handed(
        sessionId,
        profileId === ZCODE_PROFILE || prompt === ownerText ? prompt : `${ownerText}\n${prompt}`,
      );
    ctx.registry.add(sessionId, profile.id, f.cwd);
    ctx.board.changed();

    const launch = this.starting.get(abort);
    if (launch !== undefined) {
      launch.task = f;
      this.startingTasks.set(f, launch.pending);
    }

    try {
      const connection = await startAgent(profile, {
        cwd: f.cwd,
        signal,
        ...(f.piTransfer ? ctx.store.piLaunch(sessionId, f.piTransfer) : {}),
      });
      if (f.ended || signal.aborted) {
        await connection.close();
        signal.throwIfAborted();
        throw new Error(f.endedWhy ?? "task ended during startup");
      }
      f.connection = connection;
      const versionError = bridgeVersionError(profile, connection.agentVersion);
      if (versionError !== undefined) throw new Error(versionError);
      f.agentSessionId = await connection.newSession(f.cwd, mcpServers(ctx, f, connection));
      if (own && model !== undefined) await connection.setModel(f.agentSessionId, model);
      // A profile with a required permission mode (ZCode, ADR 0112) runs nothing before the
      // running session confirms the mode; the catch below closes the connection otherwise.
      if (profile.mode !== undefined) {
        await connection.prepareSession(
          f.agentSessionId,
          profile.mode,
          ctx.opts.modeConfirmTimeoutMs,
        );
      }
      signal.throwIfAborted();
      if (f.ended) throw new Error(f.endedWhy ?? "task ended during startup");
      f.modeConfirmed = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : "agent preparation failed";
      const uncertain = fenceFailedPiInit(ctx.store, f, error);
      const retired = await this.retireFailedLaunch(f);
      signal.throwIfAborted();
      if (f.ended) throw error;
      if (!uncertain && retired && (await this.switchModel(f, message, signal))) {
        this.started(f, model);
        return { taskId: sessionId, turn: this.firstPrompt(f, prompt, images, from) };
      }
      signal.throwIfAborted();
      setReport(ctx, f, ctx.texts.couldNotStart(message));
      ctx.registry.set(sessionId, "error");
      await sendReport(ctx, f, ctx.texts.couldNotStartBody(message), null);
      await this.ops.endTask(sessionId, ctx.texts.agentCouldNotStart);
      throw error;
    }
    this.listen(f, f.connection, f.agentSessionId);
    this.started(f, model);
    return { taskId: sessionId, turn: this.firstPrompt(f, prompt, images, from) };
  }

  /** A failed preparation can leave a Pi child even before newSession returns. */
  private async retireFailedLaunch(f: Following): Promise<boolean> {
    const { store, mcp } = this.ctx;
    const id = f.task.id;
    const connection = f.connection;
    mcp.revoke(id);
    if (!connection) return true;
    const pi = connection.profile.id === "pi";
    const session = f.agentSessionId;
    let ticket: string | undefined;
    if (pi) {
      try {
        ticket = store.beginPiShutdown(id);
      } catch {
        f.piShutdownUnrecorded = true;
      }
    }
    delete f.connection;
    delete f.modeConfirmed;
    try {
      await connection.close();
      if (!pi) return true;
      return (
        !!ticket && !!connection.piExitVerified && store.confirmPiShutdown(id, session, ticket)
      );
    } catch {
      return false;
    }
  }

  private firstPrompt(
    f: Following,
    prompt: string,
    images: OwnerImage[],
    from: PromptFrom,
  ): Promise<RunResult> {
    // Enqueue the initial request ahead of follow-ups without letting either run yet.
    const turn = this.promptTask(f.task.id, prompt, images, from, true);
    delete f.starting;
    void this.pump(f);
    return turn;
  }

  /** Hosts with a model list never launch an agent with its native defaults. */
  private async configuredModel(profileId: string, asked?: string): Promise<string | undefined> {
    const models = this.ctx.opts.agentModels;
    // Bare core integrations without a model provider retain their existing contract.
    if (models === undefined) {
      if (asked !== undefined) throw new Error("no model list to choose from");
      return undefined;
    }
    if (asked !== undefined) {
      if (!models.list().some((m) => m.ref === asked && m.agents.includes(profileId))) {
        throw new Error(`cannot run ${asked} with ${profileId}: not in the configured model list`);
      }
      return asked;
    }
    for (const choice of models.list()) {
      if (!choice.agents.includes(profileId)) continue;
      if (models.check !== undefined && !(await models.check(choice.ref)).ok) continue;
      return choice.ref;
    }
    throw new Error(`no configured model available for ${profileId}; configure a model in Lulu`);
  }

  /**
   * Where a new task works (ADR 0043): a copy of a git project, the folder itself, or a scratch
   * folder. A copy that cannot be made falls back to the folder itself.
   */
  private async workspaceFor(taskId: string, cwd: string | undefined): Promise<TaskWorkspace> {
    const { ctx } = this;
    try {
      return await ctx.workspaces.create(taskId, cwd, { inplace: ctx.opts.taskCopies === false });
    } catch (error) {
      ctx.store.audit("workspace.error", {
        taskId,
        step: "create",
        message: (error as Error).message,
      });
      if (cwd === undefined) throw error;
      return { kind: "inplace", cwd, project: cwd };
    }
  }

  /** Before a turn: the owner's newer changes go into the task's copy. */
  private async syncIn(f: Following): Promise<void> {
    const ws = f.workspace;
    if (ws?.kind !== "copy" || ws.root === undefined || !existsSync(ws.root)) return;
    try {
      await this.ctx.workspaces.beforeTurn(ws, f.task.id);
      saveTask(this.ctx, f);
    } catch (error) {
      this.ctx.store.audit("workspace.error", {
        taskId: f.task.id,
        step: "before-turn",
        message: (error as Error).message,
      });
    }
  }

  /**
   * After a turn: the task's changes go into the project folder.
   * @returns files both changed, whose task version was not put in.
   */
  private async syncOut(f: Following): Promise<string[]> {
    const { ctx } = this;
    const ws = f.workspace;
    if (ws?.kind !== "copy" || ws.root === undefined || !existsSync(ws.root)) return [];
    try {
      const { applied, conflicts } = await ctx.workspaces.afterTurn(ws, f.task.id);
      if (applied.length > 0 || conflicts.length > 0) {
        ctx.store.audit("workspace.synced", { taskId: f.task.id, applied, conflicts });
      }
      saveTask(ctx, f);
      return conflicts;
    } catch (error) {
      const message = (error as Error).message;
      ctx.store.audit("workspace.error", { taskId: f.task.id, step: "after-turn", message });
      await say(ctx, ctx.texts.workspaceSyncFailed(message), f.task.title, "error", f.task.id);
      return [];
    }
  }

  /** Tells the owner which files kept their version, with a button for the task's. */
  private async tellConflicts(f: Following, files: string[]): Promise<void> {
    if (files.length === 0) return;
    const { ctx } = this;
    await send(
      ctx,
      {
        kind: "text",
        text: ctx.texts.workspaceConflict(files),
        taskLabel: f.task.title,
        tone: "alarm",
        target: `${WORKSPACE_TARGET}${f.task.id}`,
        options: [{ action: "take-task", label: ctx.texts.useTaskVersion }],
      },
      f.task.id,
    );
  }

  /** The owner chose the task's version of the files both changed. */
  async takeTaskVersion(taskId: string): Promise<void> {
    const { ctx } = this;
    const f = ctx.following.get(taskId);
    const ws = f?.workspace;
    if (f === undefined || ws === undefined || (ws.conflicts ?? []).length === 0) return;
    const files = await ctx.workspaces.takeTask(ws);
    saveTask(ctx, f);
    ctx.store.audit("workspace.took-task", { taskId, files });
    await say(ctx, ctx.texts.tookTaskVersion(files), f.task.title, undefined, taskId);
  }

  /** At the end of a task: copies back what is left and removes its copy. */
  private async closeWorkspace(f: Following): Promise<void> {
    const ws = f.workspace;
    if (ws?.kind !== "copy") return;
    await this.tellConflicts(f, await this.syncOut(f));
    try {
      await this.ctx.workspaces.remove(ws);
    } catch (error) {
      this.ctx.store.audit("workspace.error", {
        taskId: f.task.id,
        step: "remove",
        message: (error as Error).message,
      });
    }
  }

  /** Copies an earlier run left (a crash or a kill): their changes go back, then they go. */
  async cleanupWorkspaces(): Promise<void> {
    for (const f of [...this.ctx.following.values()]) {
      const root = f.workspace?.root;
      if (
        !f.ended ||
        f.reopening !== undefined ||
        root === undefined ||
        !existsSync(root) ||
        !this.ctx.store.matchesPiTransfer(f.task.id)
      ) {
        continue;
      }
      await this.closeWorkspace(f);
    }
  }

  private started(f: Following, asked: string | undefined): void {
    this.ctx.store.audit("session.started", {
      sessionId: f.task.id,
      profileId: f.profile.id,
      cwd: f.cwd,
      ...(asked === undefined ? {} : { model: f.task.model ?? asked }),
      agentSessionId: f.agentSessionId,
    });
    this.ctx.watchdog.track(f.task.id);
  }

  /** Gives a task a new name on the board and in later reports. */
  renameTask(taskId: string, name: string): void {
    const f = this.ctx.following.get(taskId);
    if (f === undefined) throw new Error(`unknown task ${taskId}`);
    this.invalidateText(f);
    f.task.title = taskTitle(name);
    f.task.updatedAt = this.ctx.clock.now().toISOString();
    this.ctx.board.changed();
  }

  /**
   * Sends a prompt to an open task. Queued while a turn runs; settles when its turn ends.
   * @param from who sends it (ADR 0061). A pull request's prompt is AgentHerd's own: it does not
   *   take the owner's latest message as the one to acknowledge.
   */
  promptTask(
    taskId: string,
    text: string,
    images: OwnerImage[] = [],
    from: PromptFrom = "owner",
    first = false,
    ownerAuthorized = false,
    queued?: () => void,
  ): Promise<RunResult> {
    if (this.stopping) return Promise.reject(new Error("Lulu is stopping"));
    const f = this.ctx.following.get(taskId);
    if (f === undefined) return Promise.reject(new Error(`unknown task ${taskId}`));
    this.invalidateText(f);
    const remote = this.textTurns.get(taskId);
    if (remote) {
      if (from === "owner") remote.abort.abort();
      return Promise.reject(new Error("isolated text turn still settling"));
    }
    if (
      !first &&
      from !== "owner" &&
      (f.piShutdownUnrecorded || requiresDesktopOwner(this.ctx.store, taskId))
    )
      return Promise.reject(new Error("desktop owner must resume the task after a remote turn"));
    if (
      !first &&
      f.ended &&
      from === "owner" &&
      f.profile.id === "pi" &&
      this.ctx.opts.closeStaleTasks !== false &&
      !weixinDir(this.ctx.opts.home, f.cwd)
    ) {
      this.ctx.store.recoverPiTransfers(taskId);
    }
    if (!first && f.ended && this.ambiguousPi(f))
      return Promise.reject(new Error("Pi session ownership is ambiguous"));
    if (first && f.ended)
      return Promise.reject(new Error(f.endedWhy ?? "task ended during startup"));
    if (!first && f.profile.id === ZCODE_PROFILE && from !== "owner" && !ownerAuthorized) {
      return Promise.reject(new Error("continuing a ZCode task requires the owner's message"));
    }
    const forOwner = from !== "pull-request";
    const trigger = forOwner ? this.takeOwnerMessage() : undefined;
    if (forOwner) this.ctx.github()?.handed(taskId, text);
    // Pull request news that waited for the owner goes along with their message (ADR 0062).
    const held = forOwner ? this.ctx.github()?.ownerWrote(taskId) : undefined;
    // Steps nobody saw end go along once, so the task checks before doing them again (ADR 0115).
    const unsure = this.untoldUnsure(taskId);
    const prompt = [text, held, unsure.length === 0 ? undefined : unsureNote(unsure)]
      .filter((part) => part !== undefined)
      .join("\n\n");
    // An ended task (also one from before a restart) is started again (ADR 0039).
    if (f.ended && f.reopening === undefined) {
      const abort = new AbortController();
      const reopening = this.reopenAfterEnd(f, abort.signal).finally(() => {
        this.reopening.delete(abort);
        delete f.reopening;
      });
      f.reopening = reopening;
      this.reopening.set(abort, reopening);
    }
    const queue = (): Promise<RunResult> => {
      if (this.stopping) return Promise.reject(new Error("Lulu is stopping"));
      if (f.ended) return Promise.reject(new Error(`task ${taskId} is not open`));
      this.toldUnsure(taskId, unsure);
      return new Promise<RunResult>((resolve, reject) => {
        const entry: QueuedPrompt = {
          text: prompt,
          images,
          from,
          resolve,
          reject,
          ...(trigger === undefined ? {} : { trigger }),
        };
        // While a turn runs, an agent that takes it reads the message at its next step (ADR 0063).
        if (first) f.queue.unshift(entry);
        else if (steerable(f, from)) this.steer(f, entry);
        else this.enqueue(f, entry);
        queued?.();
      });
    };
    return f.reopening === undefined ? queue() : f.reopening.then(queue);
  }

  private enqueue(f: Following, entry: QueuedPrompt): void {
    f.queue.push(entry);
    void this.pump(f);
  }

  /**
   * Gives the running turn a message from the owner or the Herder (ADR 0063). Read in that turn,
   * it is part of it and settles when the turn ends. Not read (the turn ended first), it goes first
   * in the queue, or back like any unread message when the task ended meanwhile.
   */
  private steer(f: Following, entry: QueuedPrompt): void {
    const { ctx } = this;
    const { connection, agentSessionId } = f;
    if (connection === undefined || agentSessionId === undefined) {
      this.enqueue(f, entry);
      return;
    }
    const blocked = this.sendError(f, connection, agentSessionId);
    if (blocked !== undefined) {
      entry.reject(blocked);
      return;
    }
    const taskId = f.task.id;
    const from = entry.from ?? "owner";
    // An agent that takes no images gets where they are saved instead, as with a prompt.
    const text = connection.acceptsImages
      ? entry.text
      : withImagePaths(entry.text, entry.images, ctx.texts);
    const images = entry.images.map((i) => ({ data: i.data, mimeType: i.mimeType }));
    const handled = connection.steer(agentSessionId, text, images).then(async (delivered) => {
      if (!delivered) {
        ctx.store.audit("task.steer-missed", { taskId, from });
        if (f.ended) {
          const why = f.endedWhy ?? ctx.texts.agentherdStopped;
          entry.reject(new Error(`the task ended: ${why}`));
          await this.handBack(f, [entry], why);
          return;
        }
        // It came before what waits in the queue, after the earlier ones the turn missed too.
        const at = f.queue.findIndex((q) => q.late !== true);
        f.queue.splice(at < 0 ? f.queue.length : at, 0, { ...entry, late: true });
        void this.pump(f);
        return;
      }
      ctx.store.audit("task.steered", { taskId, from });
      // The transcript shows the message where the agent read it.
      flushReply(ctx, f);
      ctx.store.addTranscript(
        taskId,
        "prompt",
        withImagePaths(entry.text, entry.images, ctx.texts),
      );
      f.ownerTurns = (f.ownerTurns ?? 0) + 1;
      if (!f.busy) {
        // The turn that read it is over; its result answered this message too.
        entry.resolve({ sessionId: taskId, stopReason: "end_turn" });
        return;
      }
      // The turn now answers the latest asker: the owner above the Herder above a pull request.
      if (from === "owner" || f.turnFrom === "pull-request") f.turnFrom = from;
      f.acked = false;
      if (entry.trigger !== undefined) f.trigger = entry.trigger;
      f.steered ??= [];
      f.steered.push(entry);
    });
    const pending = this.steering.get(f) ?? new Set<Promise<void>>();
    pending.add(handled);
    this.steering.set(f, pending);
    void handled
      .catch((error: Error) => entry.reject(error))
      .finally(() => {
        pending.delete(handled);
        if (pending.size === 0) this.steering.delete(f);
      });
  }

  /**
   * Restores the host board (ADR 0039) and ends sessions left open by a prior run.
   */
  restore(interrupted: readonly string[], noticeLimit: number, limit = TASKS_RESTORED): void {
    const { ctx } = this;
    ctx.store.recoverPiTransfers();
    const recent = ctx.store.hostTasks(limit);
    // An interruption can outlive the board window. Load only the extra
    // records needed for the next notice, without displacing recent tasks.
    const savedById = new Map(recent.map((row) => [row.task.id, row]));
    let remaining = noticeLimit;
    for (const id of new Set(interrupted)) {
      if (remaining <= 0) break;
      const row = savedById.get(id) ?? ctx.store.hostTasks(1, id)[0];
      if (!row) continue;
      savedById.set(id, row);
      remaining--;
    }
    // Queued interruptions take priority. Fill spare notice slots from
    // desktop Pi snapshots that a hard crash left outside the board.
    for (const row of ctx.store.oldHostPi([...savedById.keys()], remaining))
      savedById.set(row.task.id, row);
    this.restoreRows([...savedById.values()].reverse());
  }

  /** A late scan must never run the full startup sweep on a live board. */
  restoreRecoveredPi(id: string): boolean {
    const { ctx } = this;
    ctx.store.retryPiRelease(id);
    const saved = ctx.store.hostTasks(1, id)[0];
    if (!saved || saved.profileId !== "pi" || !ctx.store.matchesPiTransfer(id)) return false;
    const current = ctx.following.get(id);
    if (
      current &&
      (!current.ended ||
        current.busy ||
        current.reopening ||
        current.piTransfer ||
        this.ending.has(current) ||
        this.textTurns.has(id) ||
        current.task.startedAt !== saved.task.startedAt)
    )
      return false;
    if (current) ctx.following.delete(id);
    try {
      this.restoreRows([saved], true);
      return ctx.following.has(id);
    } catch (error) {
      if (current) ctx.following.set(id, current);
      else ctx.following.delete(id);
      throw error;
    }
  }

  private restoreRows(rows: StoredTask[], late = false): void {
    const { ctx } = this;
    const now = ctx.clock.now().toISOString();
    for (const saved of rows) {
      if (ctx.following.has(saved.task.id)) continue;
      // A saved task stays recognizable when its agent is gone (ZCode, ADR 0112): the
      // placeholder keeps the account choice, so recovery never substitutes another agent.
      const profile = ctx.opts.profiles.find((p) => p.id === saved.profileId) ?? {
        id: saved.profileId,
        name: saved.task.agent,
        command: [],
        env: {},
        exporter: null,
        ...(saved.profileId === ZCODE_PROFILE ? { ownModels: true } : {}),
      };
      const f: Following = {
        task: saved.task,
        ...(saved.profileId === "pi"
          ? {
              piSnapshot: {
                version: saved.task.updatedAt,
                ended: saved.endedAt ?? null,
                session: saved.agentSessionId ?? null,
              },
            }
          : {}),
        profile,
        cwd: saved.cwd,
        alarm: false,
        finished: saved.task.stage === "done",
        failed: saved.failed,
        ended: true,
        endedWhy: saved.endedWhy ?? ctx.texts.agentherdStopped,
        endedAt: saved.endedAt ?? now,
        turn: { text: "", toolCalls: 0 },
        turnsEnded: 1,
        offs: [],
        queue: [],
        busy: false,
        ...(saved.agentSessionId === undefined ? {} : { agentSessionId: saved.agentSessionId }),
        ...(saved.workspace === undefined ? {} : { workspace: saved.workspace }),
      };
      if (saved.endedAt === undefined && saved.profileId === "pi") {
        const claim = ctx.store.claimPiTransfer(saved.task.id, undefined, saved);
        if (!claim) continue;
        f.piTransfer = claim;
      }
      ctx.following.set(saved.task.id, f);
      if (saved.endedAt !== undefined) continue;
      try {
        // A missing end timestamp can also mean the shutdown marker could
        // not be saved. Any desktop Pi stage requires owner reconciliation.
        if (
          saved.profileId === "pi" &&
          saved.agentSessionId &&
          !weixinDir(ctx.opts.home, saved.cwd)
        )
          ctx.store.beginPiShutdown(f.task.id);
        // AgentHerd stopped without ending the task (a crash or a kill): end it now.
        const session = ctx.store.getSession(f.task.id);
        if (session !== undefined && session.state !== "ended") {
          ctx.store.upsertSession({ ...session, state: "ended", updatedAt: now });
        }
        if (unfinished(f)) {
          // Persist the recovery notice before saving this task as ended.
          ctx.store.queueInterrupted([f.task.id]);
          f.task.stage = "failed";
          f.task.lastReport = ctx.texts.agentherdStopped;
        }
        // Ended by AgentHerd going away, not by the work: nothing to learn (ADR 0054).
        saveTask(ctx, f);
        if (late && ctx.store.task(f.task.id)?.endedAt !== f.endedAt)
          throw Error("Pi recovery board write unconfirmed");
        ctx.store.audit("task.ended", { taskId: f.task.id, why: f.endedWhy });
      } finally {
        if (f.piTransfer) {
          ctx.store.releasePiTransfer(saved.task.id, f.piTransfer);
          delete f.piTransfer;
        }
      }
    }
  }

  /**
   * Agents to start an ended task again with: its own, then Pi, then the rest. A task on the
   * owner's own account stays on that agent (ZCode, ADR 0112): recovery retries it, and when
   * it cannot start the owner chooses what happens next. ZCode is never an automatic
   * substitute for another task.
   */
  private reopenCandidates(f: Following): AgentProfile[] {
    const profiles = this.ctx.opts.profiles;
    const out: AgentProfile[] = [];
    const add = (p: AgentProfile | undefined) => {
      if (p !== undefined && !out.some((o) => o.id === p.id)) out.push(p);
    };
    add(profiles.find((p) => p.id === f.profile.id));
    if (
      this.ctx.opts.requireOriginalSession ||
      requiresDesktopOwner(this.ctx.store, f.task.id) ||
      f.profile.mode !== undefined ||
      f.profile.id === ZCODE_PROFILE
    ) {
      // The saved agent is gone (its executable was removed): try the saved profile's own
      // entry, which fails with a clear reason, and stop there — recovery must not switch
      // the owner's account without an explicit choice.
      if (!out.some((p) => p.id === f.profile.id)) add(f.profile);
      return out;
    }
    add(profiles.find((p) => p.id === "pi"));
    for (const p of profiles) {
      if (p.mode !== undefined || p.id === ZCODE_PROFILE) continue;
      add(p);
    }
    return out;
  }

  private async reopenAfterEnd(f: Following, signal: AbortSignal): Promise<void> {
    const ending = this.ending.get(f);
    const turn = this.turns.get(f);
    const startup = this.startingTasks.get(f);
    const steering = this.steering.get(f);
    // Abort while waiting, without relying on approval-card I/O during shutdown.
    signal.throwIfAborted();
    if (
      ending !== undefined ||
      turn !== undefined ||
      startup !== undefined ||
      steering !== undefined
    ) {
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        await Promise.race([
          aborted,
          Promise.all([ending, Promise.allSettled([turn, startup, ...(steering ?? [])])]),
        ]);
      } finally {
        if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
      }
    }
    signal.throwIfAborted();
    if (f.piShutdownUnrecorded) {
      // Only the owner can reach this path. Restore the durable guard
      // before launching Pi, including when the original load fails.
      try {
        this.ctx.store.beginPiShutdown(f.task.id);
      } catch {
        throw Error("Pi shutdown could not be recorded");
      }
      delete f.piShutdownUnrecorded;
    }
    if (
      f.profile.id !== "pi" ||
      !f.agentSessionId?.toLowerCase().startsWith("pi-") ||
      this.ctx.opts.closeStaleTasks === false ||
      weixinDir(this.ctx.opts.home, f.cwd)
    ) {
      await this.reopen(f, signal);
      return;
    }
    const id = f.task.id;
    const transfer = this.ctx.store.claimPiTransfer(id);
    if (!transfer) throw Error("Pi session transfer in progress");
    f.piTransfer = transfer;
    try {
      await this.reopen(f, signal, transfer);
    } finally {
      if (f.ended) {
        delete f.piTransfer;
        this.ctx.store.releasePiTransfer(id, transfer);
      }
    }
  }

  /**
   * Starts the agent of an ended task again in the same folder and with the same model. The agent
   * opens its saved session when it can; otherwise the next prompt carries the earlier
   * conversation. Throws, after telling the owner, when no agent starts.
   */
  private async reopen(f: Following, signal: AbortSignal, transfer?: string): Promise<void> {
    const { ctx } = this;
    const taskId = f.task.id;
    const errors: string[] = [];
    // An existing retirement marker belongs to an earlier handoff. Only a
    // successful desktop owner turn may reconcile that marker.
    const opening =
      f.profile.id === "pi" &&
      f.agentSessionId?.toLowerCase().startsWith("pi-") &&
      f.endedAt &&
      ctx.opts.closeStaleTasks !== false &&
      !weixinDir(ctx.opts.home, f.cwd)
        ? ctx.store.beginDesktopReopen(taskId, f.agentSessionId, f.task.updatedAt, f.endedAt)
        : undefined;
    if (f.workspace !== undefined) {
      // A fresh copy of the project as it is now, in the same folder as before (ADR 0043).
      try {
        f.workspace = await ctx.workspaces.create(taskId, undefined, { previous: f.workspace });
        f.cwd = f.workspace.cwd;
      } catch (error) {
        signal.throwIfAborted();
        ctx.store.audit("workspace.error", {
          taskId,
          step: "reopen",
          message: (error as Error).message,
        });
      }
    }
    for (const base of this.reopenCandidates(f)) {
      signal.throwIfAborted();
      let connection: AgentConnection | undefined;
      try {
        if (base.command.length === 0) throw new Error(`${base.name} is not installed`);
        const own = base.ownModels === true;
        const model = own ? f.task.model : await this.configuredModel(base.id, f.task.model);
        let profile = base;
        if (model !== undefined && !own) {
          if (ctx.opts.agentModels === undefined) throw new Error("no model list to choose from");
          profile = withModel(base, ctx.opts.agentModels.launchFor(base.id, model));
        }
        signal.throwIfAborted();
        connection = await startAgent(profile, {
          cwd: f.cwd,
          signal,
          ...(transfer && profile.id === "pi" ? ctx.store.piLaunch(taskId, transfer) : {}),
        });
        signal.throwIfAborted();
        const versionError = bridgeVersionError(profile, connection.agentVersion);
        if (versionError !== undefined) throw new Error(versionError);
        let sessionId: string | undefined;
        if (
          connection.loadsSessions &&
          (own || ctx.opts.agentModels === undefined || f.task.model !== undefined) &&
          f.agentSessionId !== undefined &&
          base.id === f.profile.id
        ) {
          if (this.ambiguousPi(f)) throw Error("Pi session ownership is ambiguous");
          let loadedOk = false;
          try {
            const servers = mcpServers(ctx, f, connection);
            if (opening) ctx.store.checkDesktopReopen(opening);
            await connection.loadSession(f.agentSessionId, f.cwd, servers);
            loadedOk = true;
            // Neither a model nor a mode rejection can replace a successfully loaded session.
            if (own && model !== undefined) await connection.setModel(f.agentSessionId, model);
            if (profile.mode !== undefined) {
              await connection.prepareSession(
                f.agentSessionId,
                profile.mode,
                ctx.opts.modeConfirmTimeoutMs,
              );
            }
            sessionId = f.agentSessionId;
          } catch (error) {
            signal.throwIfAborted();
            ctx.store.audit("task.load-failed", { taskId, message: (error as Error).message });
            if (loadedOk) throw error;
          }
        }
        const loaded = sessionId !== undefined;
        if (sessionId === undefined) {
          if (opening || ctx.opts.requireOriginalSession || requiresDesktopOwner(ctx.store, taskId))
            throw new Error("原会话不可恢复，未创建新会话。请先核实项目状态。");
          sessionId = await connection.newSession(f.cwd, mcpServers(ctx, f, connection));
          if (own && model !== undefined) await connection.setModel(sessionId, model);
          if (profile.mode !== undefined) {
            await connection.prepareSession(sessionId, profile.mode, ctx.opts.modeConfirmTimeoutMs);
          }
        }
        signal.throwIfAborted();
        if (opening) ctx.store.checkDesktopReopen(opening);
        // Cut off in the middle of its work by AgentHerd going away, not ended by it (ADR 0062).
        const cutOff = f.endedWhy === ctx.texts.agentherdStopped && !f.finished;
        f.connection = connection;
        f.agentSessionId = sessionId;
        f.profile = profile;
        f.modeConfirmed = true;
        delete f.starting;
        f.ended = false;
        if (cutOff) f.cutOff = true;
        delete f.endedWhy;
        delete f.endedAt;
        f.failed = false;
        f.alarm = false;
        f.finished = false;
        f.needsHistory = !loaded;
        // A continued task does not switch models on its first turn: it already did work.
        f.turnsEnded = Math.max(f.turnsEnded ?? 0, 1);
        if (model !== undefined) f.task.model = model;
        f.task.agent = model === undefined ? profile.name : `${profile.name} · ${model}`;
        ctx.registry.add(taskId, profile.id, f.cwd);
        this.listen(f, connection, sessionId);
        ctx.watchdog.track(taskId);
        ctx.store.audit("task.reopened", {
          taskId,
          profileId: profile.id,
          loaded,
          agentSessionId: sessionId,
        });
        ctx.store.addTranscript(taskId, "note", ctx.texts.taskReopened(f.task.agent, loaded));
        ctx.board.changed();
        if (opening && !opening.recovery)
          ctx.store.finishDesktopReopen(taskId, sessionId, opening.ticket);
        return;
      } catch (error) {
        errors.push(
          `${base.name}: ${error instanceof Error ? error.message : "session startup failed"}`,
        );
        if (connection && connection === f.connection) {
          // Registration or bookkeeping failed after publishing a loaded
          // session. Retire it before reporting failure. Never try another
          // agent while this session's shutdown may still be uncertain.
          await this.closeOpenTask(f, ctx.texts.agentCouldNotStart);
          break;
        }
        ctx.mcp.revoke(taskId);
        await connection?.close().catch(() => {});
        const uncertain = fenceFailedPiInit(ctx.store, f, error);
        signal.throwIfAborted();
        // A stale failure report would overwrite the replacement owner's task.
        if (opening) ctx.store.checkDesktopReopen(opening);
        if (uncertain) break;
      }
    }
    signal.throwIfAborted();
    const message = errors.join("\n") || "no agent is installed";
    ctx.store.audit("task.reopen-failed", { taskId, message });
    setReport(ctx, f, ctx.texts.couldNotStart(message));
    await sendReport(ctx, f, ctx.texts.couldNotStartBody(message), null);
    throw new Error(message);
  }

  /** Cancels the current turn of a task, then sends the text as the next prompt. */
  async interruptTask(
    taskId: string,
    text: string,
    images?: OwnerImage[],
    from: PromptFrom = "owner",
  ): Promise<RunResult> {
    const f = this.ctx.following.get(taskId);
    if (f === undefined) throw new Error(`unknown task ${taskId}`);
    const next = this.ops.promptTask(taskId, text, images, from);
    if (f.busy && f.connection !== undefined && f.agentSessionId !== undefined) {
      await f.connection.cancel(f.agentSessionId);
    }
    return next;
  }

  /** Cancels the current turn of a task, if one is running. */
  async cancelTurn(taskId: string): Promise<void> {
    const remote = this.textTurns.get(taskId);
    if (remote) {
      remote.abort.abort();
      await remote.pending;
      return;
    }
    const f = this.ctx.following.get(taskId);
    if (f === undefined || f.ended) throw new Error(`task ${taskId} is not open`);
    this.invalidateText(f);
    if (f.busy && f.connection !== undefined && f.agentSessionId !== undefined) {
      await f.connection.cancel(f.agentSessionId);
    }
  }

  /**
   * Ends a task from a notification callback (mode drift, agent exit, idle): the callback cannot
   * await the end, so the runner tracks it and a stop waits for its tail in {@link settle}.
   */
  private endLater(taskId: string, why: string): void {
    void this.ops.endTask(taskId, why).catch((error: unknown) => {
      this.ctx.store.audit("task.end-failed", { taskId, message: String(error) });
    });
  }

  /** Closes the agent of a task. The task stays on the board. */
  async endTask(taskId: string, why: string): Promise<void> {
    const remote = this.textTurns.get(taskId);
    if (remote) {
      remote.abort.abort();
      await remote.pending;
    }
    const { ctx } = this;
    const f = ctx.following.get(taskId);
    if (f === undefined || f.ended) return;
    await this.closeOpenTask(f, why);
  }

  private async closeOpenTask(f: Following, why: string) {
    const { ctx } = this;
    const taskId = f.task.id;
    this.invalidateText(f);
    const connection = f.connection;
    const session = f.agentSessionId;
    let shutdown: string | undefined;
    if (connection?.releaseText && session && !weixinDir(ctx.opts.home, f.cwd)) {
      try {
        shutdown = ctx.store.beginPiShutdown(taskId);
      } catch {
        // Preserve the crash signal on disk, but continue revoking access
        // and closing the child even when the database is unavailable.
        f.piShutdownUnrecorded = true;
      }
    }
    f.ended = true;
    f.endedWhy = why;
    if (f.piShutdownUnrecorded) delete f.endedAt;
    else f.endedAt = ctx.clock.now().toISOString();
    f.idleTimer?.cancel();
    ctx.watchdog.untrack(taskId);
    this.stopBackground(f);
    for (const off of f.offs) off();
    f.offs = [];
    // A cancelled folder waiter must not return as a fresh owner request.
    const cancelled = !f.busy && this.folders.has(f) && why === ctx.texts.endedByOwner;
    if (!f.busy) this.releaseFolder(f);
    const unread = f.queue.splice(0);
    for (const queued of unread) queued.reject(new Error(`the task ended: ${why}`));
    delete f.connection;
    delete f.modeConfirmed;
    ctx.mcp.revoke(taskId);
    for (const [abort, launch] of this.starting) {
      if (launch.task === f) abort.abort(new Error(why));
    }
    const ending = this.finishEnd(f, connection, cancelled ? [] : unread, why);
    this.ending.set(f, ending);
    try {
      await ending;
      if (shutdown && session && connection?.piExitVerified)
        ctx.store.confirmPiShutdown(taskId, session, shutdown);
    } finally {
      this.ending.delete(f);
      const transfer = f.piTransfer;
      if (transfer && !this.textTurns.has(taskId) && !f.reopening) {
        delete f.piTransfer;
        ctx.store.releasePiTransfer(taskId, transfer);
      }
    }
  }

  private async finishEnd(
    f: Following,
    connection: AgentConnection | undefined,
    unread: QueuedPrompt[],
    why: string,
  ): Promise<void> {
    const { ctx } = this;
    const taskId = f.task.id;
    // Start shutting down before a channel update can block cleanup.
    const closed = connection?.close();
    await Promise.all([closed, ctx.inbox.expireSession(taskId, why)]);
    await this.closeWorkspace(f);
    ctx.registry.set(taskId, "ended");
    if (f.piShutdownUnrecorded) ctx.store.audit("weixin.text.shutdown-unrecorded", { taskId });
    ctx.store.audit("task.ended", { taskId, why });
    this.queueLesson(f, why);
    if (this.relay.stored()?.taskId === taskId) {
      await this.relay.end("the task ended");
    }
    await this.handBack(f, unread, why);
    await ctx.board.flush();
  }

  /**
   * The owner let a task go (ADR 0081): its agent stops if it still runs, and a task that waited
   * on the owner stops waiting. Ending alone leaves the stage of its last report, so a task that
   * said "waiting for you" kept waiting for ever, also across restarts.
   */
  async letGo(taskId: string, why: string): Promise<void> {
    const { ctx } = this;
    const f = ctx.following.get(taskId);
    if (f === undefined) throw new Error(`no task ${taskId}`);
    await this.endTask(taskId, why);
    if (f.task.stage !== "needs-owner" && f.task.stage !== "stuck") return;
    delete f.report;
    f.task.stage = "failed";
    f.task.lastReport = why;
    f.task.updatedAt = ctx.clock.now().toISOString();
    saveTask(ctx, f);
    ctx.store.audit("task.let-go", { taskId, why });
    ctx.board.changed();
    await ctx.board.flush();
  }

  /**
   * Messages a task never read because it ended first go back instead of vanishing (ADR 0061):
   * the owner's to the Herder, which sees it as the owner's message with what happened; the
   * Herder's (or the owner's, with no Herder to take it) to the owner, whose reply opens the task
   * again. A pull request's prompt is told by its watch; a background check needs nothing.
   */
  private async handBack(f: Following, unread: QueuedPrompt[], why: string): Promise<void> {
    const { ctx } = this;
    const stopping = why === ctx.texts.agentherdStopped;
    for (const queued of unread) {
      const from = queued.from ?? "owner";
      if (queued.wake === true || from === "pull-request") continue;
      const text = from === "herder" ? promptWords(queued.text) : queued.text.trim();
      const herder = ctx.herder();
      const event = {
        kind: "unread",
        taskId: f.task.id,
        title: f.task.title,
        text,
        why,
      } as const;
      if (from === "owner" && herder !== undefined && !stopping) {
        ctx.store.audit("task.unread", { taskId: f.task.id, from, to: "herder", why });
        herder.event({ ...event, shown: "none" });
        herder.ownerMessage(queued.text, queued.images, true);
        continue;
      }
      ctx.store.audit("task.unread", { taskId: f.task.id, from, to: "owner", why });
      const short = text.length > UNREAD_MAX ? `${text.slice(0, UNREAD_MAX - 1)}…` : text;
      await say(ctx, ctx.texts.unread(short, why), f.task.title, undefined, f.task.id);
      if (!stopping) herder?.event(event);
    }
  }

  /**
   * Most tasks teach nothing worth keeping: their record stays searchable, nothing is written to
   * memory (ADR 0054). Only a task that went wrong or needed the owner again is looked at later,
   * for a lesson. One AgentHerd itself stopped is never looked at.
   */
  private queueLesson(f: Following, why: string): void {
    const { ctx } = this;
    const taskId = f.task.id;
    if (why === ctx.texts.agentherdStopped) return;
    if (ctx.store.transcript(taskId).length < 2) return;
    const signals = lessonSignals(f);
    if (signals.length === 0) {
      ctx.store.audit("memory.lesson.none", { taskId });
      return;
    }
    ctx.store.memory.enqueueJob(LESSON_JOB, {
      taskId,
      title: f.task.title,
      cwd: f.cwd,
      // The owner's folder, not the task's copy of it: a lesson is about the project (ADR 0101).
      project: f.workspace?.project ?? f.cwd,
      agent: f.task.agent,
      failed: f.failed,
      why,
      signals,
    });
  }

  private listen(f: Following, connection: AgentConnection, agentSessionId: string): void {
    const { ctx } = this;
    const sessionId = f.task.id;
    f.offs = [
      connection.on("permission", (request) => {
        if (request.sessionId !== agentSessionId) return;
        this.invalidateText(f);
        const remote = this.textTurns.get(sessionId);
        if (remote) {
          remote.abort.abort();
          request.respond({ kind: "cancelled" });
          return;
        }
        ctx.watchdog.event(sessionId);
        void onPermission(ctx, sessionId, f.profile, f.cwd, request).catch((error: Error) => {
          // Never leave the agent without an answer it can act on: cancel, never allow.
          request.respond({ kind: "cancelled" });
          ctx.store.audit("permission.error", { sessionId, message: error.message });
        });
      }),
      connection.on("update", (u) => {
        if (u.sessionId !== agentSessionId) return;
        if (u.type === "message") {
          f.turn.text += u.text ?? "";
          f.pending = (f.pending ?? "") + (u.text ?? "");
        }
        if (u.type === "tool_call_update" && u.toolCallId !== undefined && u.status !== undefined) {
          ctx.store.setToolStatus(sessionId, u.toolCallId, u.status);
        }
        if (
          (u.type === "tool_call" || u.type === "tool_call_update") &&
          u.toolCallId !== undefined
        ) {
          this.noteOutside(f, u.toolCallId, u.toolCall, u.status);
          const tool = { scope: sessionId, id: u.toolCallId, name: u.toolCall?.kind ?? "tool" };
          if (u.type === "tool_call") ctx.opts.toolProgress?.({ ...tool, phase: "start" });
          if (u.status === "completed" || u.status === "failed" || u.status === "blocked") {
            ctx.opts.toolProgress?.({ ...tool, phase: "end", status: u.status });
          }
        }
        if (u.type === "tool_call" && u.toolCall !== undefined) {
          f.turn.toolCalls += 1;
          // The report itself arrives on mcp.sock (1 hop) while ACP `tool_call` travels 2 hops, so
          // the two counters cannot be compared across the turn. Note where the call sits in the
          // ACP stream instead: a call after it means the agent went on working.
          if (isReport(u.toolCall.command ?? u.toolCall.title))
            f.turn.reportedAt = f.turn.toolCalls;
          flushReply(ctx, f);
          ctx.store.addTranscript(sessionId, "tool", u.toolCall.command ?? u.toolCall.title, {
            id: u.toolCallId ?? "",
            ...(u.status === undefined ? {} : { status: u.status }),
          });
          const key = `${u.toolCall.title}\u0000${JSON.stringify(u.toolCall.rawInput ?? u.toolCall.command ?? "")}`;
          ctx.watchdog.toolCall(sessionId, key, u.toolCall.command ?? u.toolCall.title);
        } else {
          ctx.watchdog.event(sessionId);
          if (u.type === "mode" && f.profile.mode !== undefined && u.modeId !== f.profile.mode) {
            ctx.store.audit("session.mode-drift", {
              sessionId,
              expected: f.profile.mode,
              actual: u.modeId,
            });
            this.endLater(sessionId, `session mode changed to ${u.modeId || "an unknown mode"}`);
            return;
          }
        }
        const state = ctx.registry.get(sessionId)?.state;
        if (state !== "waiting-approval" && f.busy) ctx.registry.set(sessionId, "working");
      }),
      connection.on("exit", (e) => {
        delete f.modeConfirmed;
        ctx.mcp.revoke(sessionId);
        ctx.store.audit("session.exited", { sessionId, code: e.code, signal: e.signal });
        // A command still running when its agent is gone may or may not have happened (ADR 0115).
        try {
          ctx.store.markExitedActions(
            sessionId,
            ctx.clock.now().toISOString(),
            ctx.opts.closeStaleTasks === false ? ctx.runnerId : undefined,
          );
        } catch (error) {
          ctx.store.audit("actions.error", {
            taskId: sessionId,
            message: (error as Error).message,
          });
        }
        if (f.busy) {
          ctx.watchdog.exited(sessionId, ctx.texts.exited(String(e.code ?? e.signal)));
        }
        if (!f.ended) ctx.registry.set(sessionId, e.code === 0 ? "ended" : "error");
        if (!f.busy && !f.ended) this.endLater(sessionId, ctx.texts.agentExited);
      }),
    ];
  }

  private untoldUnsure(taskId: string): OutsideAction[] {
    try {
      return this.ctx.store.actions.untold(taskId, "agent");
    } catch (error) {
      this.ctx.store.audit("actions.error", { taskId, message: (error as Error).message });
      return [];
    }
  }

  private toldUnsure(taskId: string, actions: readonly OutsideAction[]): void {
    if (actions.length === 0) return;
    try {
      this.ctx.store.actions.told(
        actions.map((a) => a.id),
        "agent",
      );
    } catch (error) {
      this.ctx.store.audit("actions.error", { taskId, message: (error as Error).message });
    }
  }

  /** Records outside steps the agent reports (ADR 0115). Bookkeeping: a failure is only audited. */
  private noteOutside(
    f: Following,
    toolCallId: string,
    call: ToolCallInfo | undefined,
    status: string | undefined,
  ): void {
    try {
      noteToolCall(this.ctx.store.actions, {
        taskId: f.task.id,
        toolCallId,
        ...(call === undefined ? {} : { call }),
        ...(status === undefined ? {} : { status }),
        inTaskCopy: f.workspace?.kind === "copy",
        at: this.ctx.clock.now().toISOString(),
      });
    } catch (error) {
      this.ctx.store.audit("actions.error", {
        taskId: f.task.id,
        message: (error as Error).message,
      });
    }
  }

  releaseOneOff(): void {
    if (this.ctx.opts.closeStaleTasks === false) this.ctx.store.releaseOneOff(this.ctx.runnerId);
  }

  stopDispatch(): void {
    this.stopping = true;
    for (const remote of this.textTurns.values()) remote.abort.abort();
    for (const abort of this.reopening.keys()) abort.abort(new Error("Lulu is stopping"));
    for (const abort of this.starting.keys()) abort.abort(new Error("Lulu is stopping"));
  }

  async settleLaunches(): Promise<void> {
    await Promise.allSettled([
      ...[...this.starting.values()].map((launch) => launch.pending),
      ...this.reopening.values(),
      ...[...this.textTurns.values()].map((remote) => remote.pending),
    ]);
  }

  /**
   * Waits (at most `ms`) for running turns to finish. Stopping ends tasks, which fails their
   * turns; each failed turn still reports, and that report must be sent before the store
   * closes, or the outbox sends it a second time after the next start.
   */
  async settle(ms: number): Promise<void> {
    if (this.turns.size === 0 && this.ending.size === 0 && this.steering.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([
        ...this.turns.values(),
        ...this.ending.values(),
        ...Array.from(this.steering.values()).flatMap((pending) => [...pending]),
      ]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
    clearTimeout(timer);
  }

  /** Runs queued prompts one turn at a time. */
  private async pump(f: Following): Promise<void> {
    if (this.stopping || f.busy || f.ended || f.starting === true) return;
    if (!f.queue.length) return;
    f.idleTimer?.cancel();
    if (!this.folderReady(f)) return;
    const next = f.queue.shift();
    if (next === undefined) return;
    f.busy = true;
    // AgentHerd's own prompts (background checks, pull request activity) are not the owner's asks.
    if (next.wake !== true && next.from !== "pull-request") f.ownerTurns = (f.ownerTurns ?? 0) + 1;
    f.steered = [];
    const turn = this.runTurn(
      f,
      next.text,
      next.images,
      next.wake === true,
      next.trigger,
      next.from ?? "owner",
    );
    this.turns.set(f, turn);
    try {
      const result = await turn;
      next.resolve(result);
      // Messages the turn read while it ran are answered by it too (ADR 0063).
      for (const read of f.steered.splice(0)) read.resolve(result);
    } catch (error) {
      next.reject(error as Error);
      for (const read of f.steered.splice(0)) read.reject(error as Error);
    } finally {
      this.turns.delete(f);
      f.busy = false;
      this.releaseFolder(f);
    }
    if (f.ended) return;
    if (f.queue.length > 0) {
      void this.pump(f);
      return;
    }
    const minutes = this.ctx.opts.sessionIdleMinutes ?? SESSION_IDLE_MINUTES;
    f.idleTimer = this.ctx.clock.after(minutes * 60_000, () => {
      this.endLater(f.task.id, `no prompt for ${minutes} minutes`);
    });
  }

  /**
   * When the task's model broke its first turn (or its agent did not start) before any text or
   * tool call, restarts on the next agent and model that answers (ADR 0030, 0031). False when the
   * task keeps failing.
   */
  private async switchModel(f: Following, why: string, signal?: AbortSignal): Promise<boolean> {
    const { ctx } = this;
    // A Weixin choice is tied to its workspace, model and owner request.
    if (weixinDir(ctx.opts.home, f.cwd)) return false;
    const models = ctx.opts.agentModels;
    const failed = f.task.model;
    if (models?.next === undefined || failed === undefined || f.endedWhy !== undefined)
      return false;
    // Its models are not in AgentHerd's list (ADR 0104): nothing to switch to.
    if (f.profile.ownModels === true) return false;
    if ((f.turnsEnded ?? 0) > 0 || f.turn.text.trim() !== "" || f.turn.toolCalls > 0) return false;
    const tried = f.triedModels ?? [];
    if (!tried.includes(failed)) tried.push(failed);
    f.triedModels = tried;
    f.switches = (f.switches ?? 0) + 1;
    if (f.switches > MAX_MODEL_SWITCHES) return false;
    const fromLabel = f.task.agent;
    let ref: string;
    let profile: AgentProfile;
    try {
      const next = await models.next(f.profile.id, failed, tried);
      if (next === undefined) return false;
      const base = ctx.opts.profiles.find((p) => p.id === next.profileId);
      if (base === undefined || base.ownModels === true || base.id === ZCODE_PROFILE) return false;
      ref = (await this.configuredModel(base.id, next.model)) as string;
      profile = withModel(base, models.launchFor(base.id, ref));
    } catch {
      return false;
    }
    if (this.stopping || f.ended || f.turn.text.trim() || f.turn.toolCalls > 0) return false;
    const old = f.connection;
    const session = f.agentSessionId;
    let ticket: string | undefined;
    if (old?.profile.id === "pi") {
      // A model failure does not prove that Pi and its children have stopped.
      if (!session || requiresDesktopOwner(ctx.store, f.task.id)) return false;
      try {
        ticket = ctx.store.beginPiShutdown(f.task.id);
      } catch {
        // Keep the live connection attached for the normal endTask cleanup.
        return false;
      }
      if (!ticket) return false;
    }
    for (const off of f.offs) off();
    f.offs = [];
    delete f.connection;
    delete f.modeConfirmed;
    ctx.mcp.revoke(f.task.id);
    try {
      await old?.close();
      if (
        ticket &&
        (!session ||
          !old?.piExitVerified ||
          !ctx.store.confirmPiShutdown(f.task.id, session, ticket))
      )
        return false;
    } catch {
      return false;
    }
    if (this.stopping || f.ended || requiresDesktopOwner(ctx.store, f.task.id)) return false;
    try {
      const connection = await startAgent(profile, {
        cwd: f.cwd,
        ...(f.piTransfer && profile.id === "pi" ? ctx.store.piLaunch(f.task.id, f.piTransfer) : {}),
        ...(signal === undefined ? {} : { signal }),
      });
      if (this.stopping || f.ended) {
        await connection.close();
        return false;
      }
      f.connection = connection;
      const versionError = bridgeVersionError(profile, connection.agentVersion);
      if (versionError !== undefined) throw new Error(versionError);
      f.agentSessionId = await connection.newSession(f.cwd, mcpServers(ctx, f, connection));
      // A fallback-built session for a profile with a required mode confirms it too; the send
      // gate would stop otherwise (ADR 0007). `ownModels` profiles are skipped above anyway.
      if (profile.mode !== undefined) {
        await connection.prepareSession(
          f.agentSessionId,
          profile.mode,
          ctx.opts.modeConfirmTimeoutMs,
        );
      }
      if (this.stopping || f.ended) return false;
      f.modeConfirmed = true;
    } catch (error) {
      fenceFailedPiInit(ctx.store, f, error);
      await this.retireFailedLaunch(f);
      ctx.store.audit("task.model-switch-failed", {
        taskId: f.task.id,
        to: ref,
        message: (error as Error).message,
      });
      return false;
    }
    f.profile = profile;
    f.failed = false;
    f.task.model = ref;
    f.task.agent = `${profile.name} · ${ref}`;
    this.listen(f, f.connection, f.agentSessionId);
    const short = why.length > 200 ? `${why.slice(0, 200)}…` : why;
    ctx.store.audit("task.model-switched", {
      taskId: f.task.id,
      from: fromLabel,
      to: f.task.agent,
      why: short,
    });
    const text = ctx.texts.modelSwitched(fromLabel, f.task.agent, short);
    ctx.store.addTranscript(f.task.id, "note", text);
    // The owner talking to the task hears it now; otherwise it goes on the board (ADR 0061).
    if (f.turnFrom === "owner") await say(ctx, text, f.task.title, "alarm");
    else await notice(ctx, "model-switched", f, text, { tone: "alarm" });
    ctx.board.changed();
    return true;
  }

  /**
   * The agent's `herd_ack`: one line about what it is starting, once per turn. It answers the
   * owner's message when the owner is talking to the task; otherwise it goes where the owner chose
   * for acks, the board by default (ADR 0061).
   * @returns why it was not sent.
   */
  ack(taskId: string, text: string): string | undefined {
    const { ctx } = this;
    const f = ctx.following.get(taskId);
    if (f === undefined || f.ended || !f.busy) return "no turn is running";
    if (f.waking === true) return "not needed: this turn is AgentHerd's own check, not a request";
    if (f.acked === true) return "already sent in this turn";
    const long = tooLong(text, ACK_WORDS_MAX);
    if (long !== undefined) return long;
    f.acked = true;
    ctx.store.audit("task.ack", { taskId, text, reply: f.trigger !== undefined });
    const replyTo = f.trigger === undefined ? {} : { replyTo: f.trigger };
    // A reply to the owner's message, so it reads as the answer to that request (ADR 0049).
    if (f.turnFrom === "owner") void say(ctx, text, f.task.title, undefined, taskId, f.trigger);
    else void notice(ctx, "task-ack", f, text, replyTo);
    return undefined;
  }

  /** The owner's latest message, if it came just now; taken once. */
  private takeOwnerMessage(): MessageRef | undefined {
    const { ctx } = this;
    const m = ctx.ownerMessage;
    delete ctx.ownerMessage;
    if (m === undefined || ctx.clock.now().getTime() - m.at > OWNER_MESSAGE_FRESH_MS)
      return undefined;
    return m.ref;
  }

  /**
   * The turn ended with the agent's last word a `progress` report and no tool call after it:
   * work it started still runs in the background. Nothing is reported; the agent is asked again
   * later, up to BACKGROUND_MAX_CHECKS times (docs/spec/04-herder.md "Background work").
   */
  private stillRunning(f: Following, wake: boolean): boolean {
    const { ctx } = this;
    const report = f.report;
    const checks = wake ? (f.background?.checks ?? 0) : 0;
    this.stopBackground(f);
    if (
      !f.finished ||
      report?.state !== "progress" ||
      reportHeld(f) === false ||
      checks >= BACKGROUND_MAX_CHECKS
    ) {
      return false;
    }
    const minutes = ctx.opts.backgroundCheckMinutes ?? BACKGROUND_CHECK_MINUTES;
    f.finished = false;
    f.background = {
      checks: checks + 1,
      timer: ctx.clock.after(minutes * 60_000, () => this.wake(f, minutes)),
    };
    ctx.registry.set(f.task.id, "working");
    setReport(ctx, f, ctx.texts.backgroundRunning(report.summary));
    ctx.store.audit("task.background", { taskId: f.task.id, checks: checks + 1 });
    return true;
  }

  /** Asks the agent about its background work, unless the owner's prompt is already running. */
  private wake(f: Following, minutes: number): void {
    const background = f.background;
    if (f.ended || background === undefined) return;
    delete background.timer;
    if (f.busy || f.queue.length > 0) return;
    f.queue.push({
      text: this.ctx.texts.backgroundCheck(minutes),
      images: [],
      wake: true,
      // The result belongs to whoever asked for the work that kept running.
      ...(f.turnFrom === undefined ? {} : { from: f.turnFrom }),
      resolve: () => {},
      reject: () => {},
    });
    void this.pump(f);
  }

  private stopBackground(f: Following): void {
    f.background?.timer?.cancel();
    delete f.background;
  }

  /** A mode notification alone never makes a session ready. */
  private sendError(
    f: Following,
    connection: AgentConnection,
    sessionId: string,
  ): Error | undefined {
    if (this.stopping) return new Error("Lulu is stopping");
    if (f.ended || f.connection !== connection || f.agentSessionId !== sessionId) {
      return new Error(f.endedWhy ?? "task session is not open");
    }
    if (f.piTransfer && !this.ctx.store.matchesPiTransfer(f.task.id, f.piTransfer)) {
      this.endLater(f.task.id, "Pi transfer ownership changed");
      return new Error("Pi transfer ownership changed");
    }
    const expected = f.profile.mode;
    if (expected === undefined) return;
    const actual = connection.sessionMode(sessionId);
    if (f.modeConfirmed === true && actual === expected) return;
    const why =
      actual && actual !== expected
        ? `session mode changed to ${actual}`
        : `the session did not confirm mode ${expected}`;
    this.ctx.store.audit("session.mode-drift", { sessionId: f.task.id, expected, actual });
    this.endLater(f.task.id, why);
    return new Error(why);
  }

  private async runTurn(
    f: Following,
    text: string,
    images: OwnerImage[],
    wake = false,
    trigger?: MessageRef,
    from: PromptFrom = "owner",
  ): Promise<RunResult> {
    const { ctx } = this;
    const sessionId = f.task.id;
    const { connection, agentSessionId } = f;
    if (connection === undefined || agentSessionId === undefined) {
      throw new Error(`task ${sessionId} has no session`);
    }
    await this.syncIn(f);
    // The owner's prompt ends the wait for background work; a check keeps the count.
    if (!wake) this.stopBackground(f);
    else f.background?.timer?.cancel();
    // A herd_report speaks for the turn it came in; the next turn starts without one.
    delete f.report;
    delete f.reportAt;
    delete f.task.checklistMissing;
    delete f.notified;
    f.acked = false;
    f.waking = wake;
    f.turnFrom = from;
    if (trigger === undefined) delete f.trigger;
    else f.trigger = trigger;
    f.turn = { text: "", toolCalls: 0 };
    f.pending = "";
    // Read before this prompt is added, so the history holds only the earlier conversation.
    const history = f.needsHistory === true ? historyText(ctx.store.transcript(sessionId)) : "";
    f.needsHistory = false;
    ctx.store.addTranscript(sessionId, "prompt", withImagePaths(text, images, ctx.texts));
    f.finished = false;
    f.alarm = false;
    // An agent that takes no images gets where they are saved instead.
    let prompt = connection.acceptsImages ? text : withImagePaths(text, images, ctx.texts);
    // What a stop cut off may be half done, pushed or commented on already (ADR 0062).
    if (f.cutOff === true) {
      prompt = `${ctx.texts.cutOffCheck}\n\n${prompt}`;
      delete f.cutOff;
    }
    // Every prompt carries the length hint (ADR 0036); follow-ups were long without it.
    if (history !== "") prompt = `${ctx.texts.priorConversation(history)}\n\n${prompt}`;
    // With a Herder that speaks for the task the agent writes for it, not for a phone (ADR 0053).
    const hint =
      ctx.herder()?.voice === undefined
        ? replyHint(ctx.opts.replyHintChars ?? REPLY_HINT_CHARS, ctx.texts)
        : ctx.texts.voicedReplyHint;
    prompt = `${hint}\n\n${prompt}`;
    ctx.registry.set(sessionId, "working");
    ctx.watchdog.turnStarted(sessionId);
    const settleTools = () =>
      ctx.opts.toolProgress?.({ scope: sessionId, id: "", name: "", phase: "settle" });
    try {
      const blocked = this.sendError(f, connection, agentSessionId);
      if (blocked !== undefined) throw blocked;
      const returnGuard =
        !wake && from === "owner" && f.profile.id === "pi"
          ? ctx.store.desktopReturnGuard(sessionId)
          : undefined;
      const { stopReason } = await connection.prompt(
        agentSessionId,
        prompt,
        images.map((i) => ({ data: i.data, mimeType: i.mimeType })),
      );
      settleTools();
      ctx.watchdog.turnEnded(sessionId);
      f.finished = stopReason === "end_turn";
      f.turnsEnded = (f.turnsEnded ?? 0) + 1;
      flushReply(ctx, f);
      ctx.store.audit("turn.ended", { sessionId, stopReason });
      // The owner reads the report with the task's changes already in the project folder.
      const conflicts = await this.syncOut(f);
      ctx.registry.set(sessionId, "idle");
      await ctx.inbox.expireSession(sessionId, ctx.texts.turnEnded);
      const reply = f.turn.text;
      if (this.relay.current()?.taskId === sessionId) {
        setReport(ctx, f, ctx.texts.relayed(firstLine(reply)));
        await say(ctx, reply.trim() === "" ? ctx.texts.noReply : reply, f.task.title);
        ctx.store.audit("relay.reply", { taskId: sessionId, stopReason });
      } else if (!this.stillRunning(f, wake)) {
        // The owner already got the agent's own report of this turn when it came.
        const told = f.report !== undefined && f.notified === f.report;
        await sendReport(
          ctx,
          f,
          reply,
          () =>
            askSummary(
              ctx,
              async (summary) => {
                const blocked = this.sendError(f, connection, agentSessionId);
                if (blocked !== undefined) throw blocked;
                try {
                  await connection.prompt(agentSessionId, summary);
                } finally {
                  settleTools();
                }
              },
              f,
            ),
          !told,
        );
      }
      const delivered = reply + "\n" + (ctx.following.get(sessionId)?.report?.summary ?? "");
      if (f.finished && f.task.stage === "done" && text.includes("行的编号项。")) {
        const missing = checklistGaps(text, delivered);
        if (missing.length) {
          f.task.checklistMissing = missing;
          setReport(
            ctx,
            f,
            "待核对：报告未识别到第 " + missing.join("、") + " 项编号。" + f.task.lastReport,
          );
          ctx.store.audit("task.checklist-gap", { taskId: sessionId, missing });
        }
      }
      await this.tellConflicts(f, conflicts);
      // Pull requests the agent opened or wrote on are looked at (ADR 0047).
      ctx.github()?.turnEnded(sessionId, delivered);
      // A normal ACP stop can still be followed by a failed report or a
      // background check. Keep recovery fenced until the owner report is saved.
      if (
        !wake &&
        from === "owner" &&
        stopReason === "end_turn" &&
        f.finished &&
        f.task.stage === "done" &&
        (returnGuard !== undefined || requiresDesktopOwner(ctx.store, sessionId))
      ) {
        const lost = this.sendError(f, connection, agentSessionId);
        if (lost) throw lost;
        ctx.store.finishDesktopReturn(
          sessionId,
          agentSessionId,
          f.task.updatedAt,
          f.task.lastReport,
          returnGuard,
        );
      }
      return { sessionId, stopReason };
    } catch (error) {
      // Ending a task closes its agent, which fails the running turn; report why it ended, not
      // the agent's exit.
      const detail = (error as Error).message;
      const message =
        f.endedWhy ??
        (ctx.opts.requireOriginalSession
          ? `执行结果未确认，未自动重试。请先核实项目状态。${detail}`
          : detail);
      settleTools();
      ctx.watchdog.turnEnded(sessionId);
      flushReply(ctx, f);
      ctx.store.addTranscript(sessionId, "note", message);
      this.stopBackground(f);
      // Losing a reply does not prove that the worker never made a change.
      // Startup failures before dispatch still use the normal selection logic.
      if (
        !ctx.opts.requireOriginalSession &&
        !requiresDesktopOwner(ctx.store, sessionId) &&
        (await this.switchModel(f, message))
      ) {
        // The new agent never saw what the broken turn read; it gets those as its next prompts.
        const read = (f.steered ?? []).splice(0).map((q) => ({ ...q, late: true }));
        f.queue.unshift(...read);
        return this.runTurn(f, text, images, wake, trigger, from);
      }
      const conflicts = await this.syncOut(f);
      // The owner ended it mid-turn: stopped, not failed (ADR 0072).
      const stopped = f.ended && f.endedWhy === ctx.texts.endedByOwner;
      if (!stopped && ctx.registry.get(sessionId)?.state !== "ended") {
        ctx.registry.set(sessionId, "error");
      }
      await sendReport(
        ctx,
        f,
        stopped ? ctx.texts.stoppedByOwner : ctx.texts.failedBody(message),
        null,
      );
      await this.tellConflicts(f, conflicts);
      await this.ops.endTask(sessionId, ctx.texts.turnFailed);
      throw error;
    }
  }
}

/** Whether an ACP `tool_call` is one of the agent's `herd_report` calls. */
function isReport(name: string): boolean {
  return /(?:^|[:/_])herd_report$/.test(name);
}

/**
 * Whether the turn's last report is its last tool call: nothing ran after it. The ACP stream
 * says so when it carried the report's own call. When it did not (an agent that runs MCP tools
 * without reporting each one), the counters recorded on both sides are the only witness.
 */
export function reportHeld(f: Following): boolean {
  if (f.report === undefined) return false;
  const at = f.turn.reportedAt;
  if (at !== undefined) return at === f.turn.toolCalls;
  return f.reportAt === f.turn.toolCalls;
}

/** A task that was in the middle of work: running a turn, waiting, or not yet reported done. */
export function unfinished(f: Following): boolean {
  return f.busy || f.queue.length > 0 || (f.task.stage !== "done" && f.task.stage !== "failed");
}

/**
 * The earlier prompts and replies of a task, newest kept when long, for an agent that could not
 * open its old session. Tool calls and notes are left out.
 */
export function historyText(entries: readonly TranscriptEntry[], max = HISTORY_MAX_CHARS): string {
  const lines = entries
    .filter((e) => e.role === "prompt" || e.role === "agent")
    .map((e) => `${e.role === "prompt" ? "AgentHerd" : "you"}: ${e.text.trim()}`);
  let text = lines.join("\n\n");
  if (text.length > max) {
    text = `[… the earlier ${text.length - max} characters are left out …]\n${text.slice(text.length - max)}`;
  }
  return text;
}

/** The text with one line per image, naming the file it is saved in. */
export function withImagePaths(text: string, images: OwnerImage[], texts: CoreTexts): string {
  if (images.length === 0) return text;
  const lines = images.map((i) => texts.imageAttached(i.path));
  return [text, ...lines].filter((l) => l !== "").join("\n");
}

/** Characters of a message a task never read that the owner is shown again (ADR 0061). */
export const UNREAD_MAX = 300;

/**
 * The words of a prompt the Herder sent, without the bracketed label line it starts with and the
 * labeled parts it may add after a blank line.
 */
export function promptWords(text: string): string {
  const body = text.trim().replace(/^\[[^\]\r\n]*\]\r?\n/, "");
  const cut = body.search(/\r?\n\r?\n\[/);
  return (cut === -1 ? body : body.slice(0, cut)).trim();
}

/** Why a task may hold a lesson (ADR 0054); empty for a task that simply went well. */
export function lessonSignals(f: Following): string[] {
  const signals: string[] = [];
  if (f.task.checklistMissing?.length)
    signals.push(
      "the final report lacked item numbers " +
        f.task.checklistMissing.join(", ") +
        "; check coverage, do not assume the work was omitted",
    );
  if (f.failed || f.task.stage === "failed") signals.push("it failed");
  if (f.task.stage === "stuck" || f.report?.state === "blocked") signals.push("it got stuck");
  if (f.alarm) signals.push("the watchdog raised an alarm");
  if ((f.switches ?? 0) > 0 || (f.triedModels?.length ?? 0) > 0) {
    signals.push("its model or agent had to be switched");
  }
  if ((f.ownerTurns ?? 0) > 1) {
    signals.push(`the owner prompted it ${(f.ownerTurns ?? 0) - 1} more time(s) after the first`);
  }
  return signals;
}
