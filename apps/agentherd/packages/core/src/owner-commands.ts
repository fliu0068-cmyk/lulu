// Inbound from the owner: commands, relay messages, Herder questions and their answers.

import { randomUUID } from "node:crypto";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  AskView,
  Inbound,
  InboundFile,
  InboundImage,
  MessageRef,
  TextView,
} from "@agentherd/protocol";
import { HERD_UI_TARGET, herdUiChoices, herdUiPlain } from "@agentherd/protocol/herd-ui";
import { guardCheck, redact } from "@agentherd/rules";
import type { Timer } from "./clock.ts";
import { parseCommand } from "./commands.ts";
import { editAndTest, prepareSequence } from "./edit-and-test.ts";
import { type HerdContext, openTasks, say, steerable, type TaskOps } from "./herd-context.ts";
import type { FollowQuestion, OwnerImage, OwnerSurface } from "./herder-port.ts";
import { HERDER_RETRY_TARGET } from "./herder-port.ts";
import { DEFAULT_TIMEOUT_MINUTES, type OwnerInputSource } from "./inbox.ts";
import { MAILBOX_TARGET } from "./mailbox.ts";
import { forgetMemory, memoryListText, restoreMemory } from "./memory-commands.ts";
import { ProjectGrants } from "./project-grants.ts";
import type { Relay } from "./relay.ts";
import { RequestGrants } from "./request-grants.ts";
import { OwnerRequest } from "./request-lifecycle.ts";
import { WORKSPACE_TARGET } from "./task-runner.ts";
import type { Task } from "./tasks.ts";
import { taskTitle } from "./tasks.ts";
import { WAIT_TARGET } from "./waiting.ts";

/** Longest owner message that goes in whole; the rest is saved as a file (ADR 0083). */
export const OWNER_TEXT_MAX = 8000;

/** How many Herder replies keep their choices open at once; older ones expire (ADR 0074). */
export const CHOICES_OPEN_MAX = 20;

interface OpenChoices {
  ref: MessageRef | undefined;
  view: TextView;
  answers: { action: string; label: string; question?: string }[];
}

export class OwnerCommands {
  /** Open questions from the Herder, by ask id. */
  private readonly asks = new Map<
    string,
    {
      ref: MessageRef;
      view: AskView;
      timer: Timer;
      resume: boolean;
      follow: FollowQuestion | undefined;
    }
  >();
  /** Herder replies whose herd-ui choices can still be picked, by target (ADR 0074). */
  private readonly choices = new Map<string, OpenChoices>();

  private readonly ctx: HerdContext;
  private readonly relay: Relay;
  private readonly tasks: TaskOps;
  private readonly grants?: RequestGrants;
  readonly projects?: ProjectGrants;

  constructor(ctx: HerdContext, relay: Relay, tasks: TaskOps) {
    this.ctx = ctx;
    this.relay = relay;
    this.tasks = tasks;
    const { opts } = ctx;
    if (opts.channel.id === "weixin" && opts.prepareGrant && opts.bindingCurrent) {
      const owner = opts.binding.ownerId,
        generation = opts.followUpScope;
      this.grants = new RequestGrants(
        opts.channel,
        ctx.clock,
        () =>
          opts.binding.ownerId === owner &&
          opts.followUpScope === generation &&
          opts.bindingCurrent?.() === true,
        owner,
        opts.secrets,
      );
      this.projects = new ProjectGrants(
        ctx,
        () => this.grants?.live() === true,
        (paths) => this.scopeAllowed(paths, true),
        (paths) => this.testAllowed("运行受限测试", paths),
      );
    }
  }

  stopGrants(): void {
    this.projects?.stop();
    this.grants?.stop();
  }

  private scopeAllowed(paths: string[], editing: boolean) {
    const { ctx } = this;
    const { opts } = ctx;
    if (!this.grants?.live() || !paths.length) return false;
    if (paths.some((path) => redact(path, opts.secrets) !== path)) return false;
    if (
      guardCheck(
        { kind: editing ? "edit" : "move", title: editing ? "Edit text" : "Archive", paths },
        { cwd: opts.home, home: opts.userHome },
        opts.extraGuards,
      ).hit
    )
      return false;
    // Bounded file choices never relax a deny rule or a custom guard.
    return !opts.extraGuards?.length && !ctx.store.listRules().some((r) => r.action === "deny");
  }

  private async projectMessage(text: string, grants: RequestGrants) {
    try {
      if (!this.projects) throw Error("No paired profile");
      if (text === "查看项目授权") {
        const list = await this.projects.list();
        if (!list.length)
          return await grants.result(
            "当前没有项目授权。申请长期允许精确修改文案，请发送：授权项目「/项目目录」。",
          );
        for (const entry of list) {
          await grants.result(
            [
              entry.root,
              "精确修改文案，含子目录 · " + (entry.active ? "生效中" : "暂不可用"),
              ...(entry.test
                ? [
                    "受限测试 · " +
                      entry.test.join("、") +
                      (entry.testActive ? " · 已核对" : " · 暂不可用，请重新核对"),
                  ]
                : []),
              (entry.source === "weixin" ? "微信" : "Mac") +
                " 确认 · " +
                new Date(entry.created).toLocaleDateString("zh-CN"),
              "发「撤销项目授权 " + entry.code + "」可撤销。",
            ].join("\n"),
          );
        }
        return;
      }
      if (text.startsWith("撤销项目授权")) {
        const code = /^撤销项目授权\s+([a-f0-9]{8})[。.!！]?$/iu.exec(text)?.[1];
        const revoked = code && this.projects.revoke(code);
        return await grants.result(
          revoked
            ? "已撤销项目授权。后续操作需重新审批，已开始的一处修改可能完成，运行中的受限检查将停止。"
            : "未找到唯一有效的项目授权。请发「查看项目授权」核对编号。",
        );
      }
      const comparison = /\s*并核对文案\s*「([^「」]+)」\s*与参考稿\s*「([^「」]+)」[。.]?$/u.exec(
        text,
      );
      const match =
        /^授权项目\s*「([^「」]+)」(?:\s*并允许受限测试\s*「([^「」]+)」(?:\s*只读\s*(「[^「」]+」(?:\s*、\s*「[^「」]+」){0,7}))?)?$/u.exec(
          comparison ? text.slice(0, comparison.index) : text,
        );
      const root = match?.[1];
      const names = match?.[2]
        ? [
            match[2],
            ...Array.from((match[3] ?? "").matchAll(/「([^「」]+)」/gu), (m) => m[1] ?? ""),
          ]
        : undefined;
      if (!root) throw Error("Expected one project");
      const pair = comparison ? { target: comparison[1]!, reference: comparison[2]! } : undefined;
      await grants.offer(await this.projects.offer(root, names, pair));
    } catch {
      if (text.includes("并核对文案"))
        return await grants.result(
          "无法确认这两份文件的范围。请点名项目内的文案和项目外的参考稿，只支持普通 .md 或 .txt 文件。未保存许可。",
        );
      await grants.result(
        "未能核实项目授权。请检查目录、配对和拒绝规则。项目不能与已有授权重叠。示例：授权项目「/项目目录」。",
      );
    }
  }

  private async scopedMessage(
    inbound: Extract<Inbound, { kind: "message" }>,
    source: OwnerInputSource,
    pairedInput: boolean,
  ): Promise<void> {
    const { ctx, grants } = this;
    const { opts } = ctx;
    if (
      !grants ||
      !opts.prepareGrant ||
      !opts.bindingCurrent?.() ||
      inbound.replyTo ||
      inbound.images?.length ||
      inbound.files?.length
    ) {
      await say(ctx, "需要配对有效且独立发送的文字指令。未执行。");
      return;
    }
    const text = inbound.text.trim();
    if (/^核对文案\s*「/u.test(text)) {
      if (!pairedInput) return;
      try {
        const match = /^核对文案\s*「([^「」]+)」\s*与参考稿\s*「([^「」]+)」[。.]?$/u.exec(text);
        if (!match || !this.projects) throw Error("Missing comparison scope");
        await grants.offer(
          await this.projects.compareOnce(
            { target: match[1]!, reference: match[2]! },
            inbound,
            source,
          ),
        );
      } catch {
        await grants.result(
          "未核对。请确认项目授权有效，项目文案和外部参考稿均为点名的普通 .md 或 .txt 文件。",
        );
      }
      return;
    }
    if (/^(?:授权项目|查看项目授权|撤销项目授权)/u.test(text)) {
      if (!pairedInput) return;
      if (
        source === "channel" &&
        text.startsWith("授权项目") &&
        opts.ownerSentAt?.(inbound) === undefined
      )
        return await grants.result("需要本次连接后单独发送的项目指令。未申请授权。");
      return await this.projectMessage(text, grants);
    }
    if (/^撤销授权[。.!！]?$/u.test(text)) {
      const result = await grants.revokeOnly();
      if (result === "many")
        await say(ctx, "有多份授权，未撤销。请发送「撤销授权 编号」，编号见对应卡片。");
      if (result === "none") await say(ctx, "当前没有可撤销的单次授权。");
      return;
    }
    if (text.startsWith("撤销授权")) {
      const code = /^撤销授权\s+([a-f0-9]{8})[。.!！]?$/iu.exec(text)?.[1];
      if (!code || !(await grants.revoke(code)))
        await say(ctx, "找不到唯一有效的授权。请核对卡片上的撤销编号。");
      return;
    }
    if (/^调整(?:目录|缓存|测试)/u.test(text)) {
      const m = /^调整(目录|缓存|测试)\s+([a-fA-F0-9]{8})(?:\s+([\s\S]+))?$/u.exec(text);
      if (
        !m ||
        !(await grants.revise(
          m[2] ?? "",
          m[3] ?? "",
          m[1] === "测试" ? "inputs" : m[1] === "缓存" ? "cache" : "folders",
        ))
      )
        await say(ctx, "找不到唯一有效的授权卡。未更改目录。");
      return;
    }
    const editing = text.startsWith("修改文案");
    const combined = editing && /并运行已授权测试[。.]?$/u.test(text);
    if (editing && /」\s*[,，]\s*然后/u.test(text)) {
      if (!pairedInput) return;
      try {
        const request = editAndTest(text);
        if (
          !request ||
          !opts.prepareTest ||
          redact(text, opts.secrets) !== text ||
          (source === "channel" && opts.ownerSentAt?.(inbound) === undefined)
        )
          throw Error("A fresh owner instruction is required");
        const plan = await prepareSequence(
          request,
          opts.prepareGrant,
          opts.prepareTest,
          (paths) => this.scopeAllowed(paths, true),
          (paths) => this.testAllowed(request.task, paths),
        );
        await grants.offer(plan);
      } catch {
        await grants.result(
          "无法核实整条指令，未修改，未运行命令。请核对文案、项目、配对和测试环境。",
        );
      }
      return;
    }
    try {
      if (editing && redact(text, opts.secrets) !== text) throw Error("Sensitive request");
      const edit =
        editing &&
        pairedInput &&
        this.projects?.edit(text, inbound, source, this.pendingEditQuestion());
      if (edit) {
        // The other surface can revoke while the helper verifies metadata.
        void edit.then(
          (result) => grants.result(result),
          () =>
            grants.result(
              combined
                ? "无法核实项目或文案，未修改，测试未启动。请检查项目授权、文件和拒绝规则。"
                : "项目或文案无法核实，未修改。请检查项目授权、文件和拒绝规则。",
            ),
        );
        return;
      }
      if (combined) {
        if (pairedInput)
          await grants.result("没有匹配的有效项目授权，未修改，测试未启动。请先查看项目授权。");
        return;
      }
      const plan = await opts.prepareGrant(text, (paths) => this.scopeAllowed(paths, editing));
      await grants.offer(plan);
    } catch {
      await say(
        ctx,
        combined
          ? "无法核实本次指令，未修改，测试未启动。请检查项目授权、文件和拒绝规则。"
          : editing
            ? "未修改。请检查文件、权限和拒绝规则。仅支持已有的普通 .md 或 .txt 文件，请勿包含敏感信息。例如：修改文案「/项目/说明.md」把「旧标题」改为「新标题」。"
            : "未执行。请确认配对、Mac 文件权限和拒绝规则。请指定 1 至 8 个来源和一个目标，目录须已存在且互不包含。例如：按月归档「/来源一」、「/来源二」到「/目标」。",
      );
    }
  }

  private testAllowed(text: string, paths: string[]) {
    const { ctx } = this;
    const { opts } = ctx;
    const root = paths[0];
    if (
      !root ||
      !opts.bindingCurrent?.() ||
      opts.extraGuards?.length ||
      ctx.store.listRules().some((rule) => rule.action === "deny")
    )
      return false;
    const home = resolve(opts.userHome);
    const profile = resolve(opts.home);
    if (
      paths.some(
        (path) =>
          path === home ||
          home.startsWith(path + "/") ||
          path === profile ||
          path.startsWith(profile + "/") ||
          profile.startsWith(path + "/") ||
          redact(path, opts.secrets) !== path,
      )
    )
      return false;
    const commands = text.startsWith("运行受限测试")
      ? ["node"]
      : text.startsWith("安装依赖并测试")
        ? ["npm install", "npm test"]
        : ["npm test"];
    return commands.every(
      (command) =>
        !guardCheck(
          { kind: "execute", title: "Project test", paths, command },
          { cwd: root, home },
          opts.extraGuards,
        ).hit,
    );
  }

  private async projectTest(inbound: Extract<Inbound, { kind: "message" }>) {
    const { ctx, grants } = this;
    const { opts } = ctx;
    const text = inbound.text.trim();
    if (
      !grants ||
      !opts.prepareTest ||
      !opts.bindingCurrent?.() ||
      inbound.replyTo ||
      inbound.images?.length ||
      inbound.files?.length ||
      redact(text, opts.secrets) !== text
    ) {
      await say(ctx, "请在有效配对下单独发送文字测试指令，未运行命令。");
      return;
    }
    try {
      const plan = await opts.prepareTest(text, (paths) => this.testAllowed(text, paths));
      if (!plan.task) throw Error("Missing test scope");
      await grants.offer(plan);
    } catch {
      await say(
        ctx,
        "未启动测试。请检查原目录、文件、配对、拒绝规则和本机运行环境。首次申请请点名项目顶层的 .test.cjs 和同目录 .cjs 模块。如需其他目录的模块，先只指定入口，再按卡片说明调整测试。未切换权限。",
      );
    }
  }

  /** Owner input from the channel or desktop. Errors are recorded rather than thrown back. */
  async handle(inbound: Inbound, source: OwnerInputSource, pairedInput = false): Promise<void> {
    const { ctx } = this;
    try {
      if (inbound.from !== ctx.opts.binding.ownerId) {
        // The inbox drops and audits everything that does not come from the owner.
        await ctx.inbox.handle(inbound, source);
        return;
      }
      if (inbound.kind === "action") {
        if (inbound.target.startsWith("grant:")) {
          if (!pairedInput) return;
          // The phone reads messages in order. Consume the decision now and let
          // the next message revoke the grant while a file operation is running.
          const test =
            inbound.action === "grant-restricted" ||
            inbound.action === "grant-checked" ||
            inbound.action === "grant-machine";
          const comparison =
            inbound.action === "grant-project" && this.grants?.hasComparison(inbound.target);
          if (
            test ||
            comparison ||
            inbound.action === "grant-step" ||
            inbound.action === "grant-folders"
          ) {
            void this.grants?.answer(inbound, source).catch(() => {
              void say(ctx, "操作结果未确认，请核对原目录。").catch(() => {});
            });
            return;
          }
          return await this.grants?.answer(inbound, source);
        }
        if (this.asks.has(inbound.target))
          return await this.onAskAnswer(inbound.target, inbound.action, source);
        if (inbound.target === HERDER_RETRY_TARGET) return ctx.herder()?.retry?.();
        if (inbound.target.startsWith(HERD_UI_TARGET)) {
          return await this.onChoice(inbound.target, inbound.action);
        }
        if (inbound.target.startsWith(MAILBOX_TARGET)) {
          return await ctx.mailbox()?.answer(inbound.target, inbound.action);
        }
        if (inbound.target.startsWith(WAIT_TARGET)) {
          return await ctx.waits().answer(inbound.target, inbound.action);
        }
        if (inbound.target.startsWith(WORKSPACE_TARGET)) {
          return await this.tasks.takeTaskVersion(inbound.target.slice(WORKSPACE_TARGET.length));
        }
        if (inbound.action === "relay") return await this.relay.start(inbound.target);
        if (inbound.action === "end-relay") return await this.relay.end("ended by you");
        await ctx.inbox.handle(inbound, source);
        return;
      }
      if (/^(?:安装依赖并测试|整机运行测试|运行受限测试)\s*「/u.test(inbound.text.trim())) {
        if (pairedInput) await this.projectTest(inbound);
        return;
      }
      if (
        (ctx.opts.channel.id === "weixin" &&
          /^(?:调整目录|调整缓存|调整测试|按月份?归档|撤销授权)/u.test(inbound.text.trim())) ||
        /^(?:(?:修改文案|核对文案)\s*「|授权项目|查看项目授权|撤销项目授权)/u.test(
          inbound.text.trim(),
        )
      )
        return /^调整(?:缓存|测试)/u.test(inbound.text.trim()) && !pairedInput
          ? undefined
          : await this.scopedMessage(inbound, source, pairedInput);
      // "都批" or "批 1、3" answers the open approval card (ADR 0056).
      if (
        (inbound.images ?? []).length === 0 &&
        (inbound.files ?? []).length === 0 &&
        !(source === "channel" && ctx.opts.channel.id === "weixin") &&
        (await ctx.inbox.handleText(inbound.text, source))
      ) {
        return;
      }
      // The task this message starts or continues acknowledges it with a reply (ADR 0049).
      if (inbound.ref !== undefined) {
        ctx.ownerMessage = { ref: inbound.ref, at: ctx.clock.now().getTime() };
      }
      const text = [this.cutLong(inbound.text), ...this.saveFiles(inbound.files ?? [])]
        .filter((t) => t !== "")
        .join("\n");
      // A reply to a task's message goes to that task (ADR 0043).
      const replyTask =
        inbound.replyTo === undefined ? undefined : ctx.outbox.taskOfReply(inbound.replyTo);
      const quoted = inbound.replyTo ? ctx.followUps?.reference(inbound.replyTo.id) : undefined;
      // A quote of a closed task must never steer a different, active relay.
      if (
        source === "channel" &&
        ctx.opts.channel.id === "weixin" &&
        inbound.replyTo &&
        !quoted &&
        (replyTask ? !ctx.following.has(replyTask) : this.relay.current() !== undefined)
      ) {
        await say(ctx, "引用没有对应的活动任务，请指定要继续的任务。");
        return;
      }
      const surface =
        ctx.opts.channel.id !== "weixin" ? undefined : source === "channel" ? "weixin" : "desktop";
      await this.onOwnerMessage(
        text,
        this.saveImages(inbound.images ?? []),
        replyTask,
        surface,
        quoted,
        inbound,
      );
    } catch (error) {
      ctx.store.audit("inbound.error", { message: (error as Error).message });
    }
  }

  /** Sends a question with buttons; the answer goes to the Herder. */
  async ask(
    text: string,
    options: string[],
    resume = false,
    follow?: FollowQuestion,
  ): Promise<string> {
    const askId = `ask-${randomUUID()}`;
    const view: AskView = {
      kind: "ask",
      askId,
      text,
      options: options.map((label, i) => ({ action: String(i), label })),
    };
    const ref = await this.ctx.opts.channel.send(view);
    const minutes = this.ctx.opts.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES;
    // Nobody answered: the card closes and the Herder hears it, without asking again (ADR 0056).
    const timer = this.ctx.clock.after(minutes * 60_000, () => {
      void this.closeAsk(askId, this.ctx.texts.askTimedOut(minutes), {
        why: `nobody answered in ${minutes} minutes. Do not ask it again; mention it once if it still matters, and do not act on it.`,
        audit: "herder.ask.timed-out",
      });
    });
    this.asks.set(askId, { ref, view, timer, resume, follow });
    return askId;
  }

  /**
   * Sends a Herder reply. One whose herd-ui offers choices gets a target, so a tap on an answer
   * (in the pet or the channel) comes back here and goes to the Herder as the owner's answer
   * (ADR 0074). The choices stay open until one is picked; the oldest expire past CHOICES_OPEN_MAX.
   */
  async herderSays(text: string): Promise<void> {
    const answers = herdUiChoices(text);
    if (answers.length === 0) return say(this.ctx, text);
    const target = `${HERD_UI_TARGET}${randomUUID()}`;
    const view: TextView = { kind: "text", text, target };
    const ref = await this.ctx.outbox.send(view);
    this.choices.set(target, { ref, view, answers });
    for (const old of this.choices.keys()) {
      if (this.choices.size <= CHOICES_OPEN_MAX) break;
      this.choices.delete(old);
    }
  }

  private async onChoice(target: string, action: string): Promise<void> {
    const { ctx } = this;
    const open = this.choices.get(target);
    const answer = open?.answers.find((a) => a.action === action);
    if (open === undefined || answer === undefined) {
      ctx.store.audit("herder.choice.expired", { target, action });
      await say(ctx, ctx.texts.choiceExpired);
      return;
    }
    this.choices.delete(target);
    ctx.store.audit("herder.choice", { answer: answer.label });
    if (open.ref !== undefined) {
      try {
        await ctx.opts.channel.update(open.ref, { ...open.view, chosen: answer.label });
      } catch (error) {
        ctx.store.audit("send.error", { kind: "text", message: (error as Error).message });
      }
    }
    const question = answer.question ?? firstPlainLine(open.view.text);
    ctx.herder()?.ownerAnswer(question, answer.label);
  }

  // Capture the question at intake. A later question must survive even
  // if the project or its files take time to verify.
  private pendingEditQuestion() {
    const waiting = [...this.asks.entries()].filter(([, q]) => q.follow === "action" && !q.resume);
    const id = waiting.length === 1 ? waiting[0]?.[0] : undefined;
    if (!id) return;
    return () => {
      // Retire the card and timer synchronously. No model turn, path or
      // replacement text is needed to settle an explicit project action.
      void this.closeAsk(id, this.ctx.texts.answeredInChat, { audit: "herder.ask.project-edit" });
    };
  }

  /** Only a closure with a reason is reported to the Herder. */
  private async closeAsk(
    askId: string,
    final: string,
    how: { why?: string; audit: string },
  ): Promise<void> {
    const { ctx } = this;
    const ask = this.asks.get(askId);
    if (ask === undefined) return;
    this.asks.delete(askId);
    ask.timer.cancel();
    ctx.store.audit(how.audit, { askId });
    try {
      await ctx.opts.channel.update(ask.ref, { ...ask.view, final });
    } catch (error) {
      ctx.store.audit("send.error", { kind: "ask", message: (error as Error).message });
    }
    if (how.why) ctx.herder()?.event({ kind: "ask-closed", title: ask.view.text, text: how.why });
  }

  /**
   * A message longer than {@link OWNER_TEXT_MAX} (a pasted log, a whole document) keeps its start;
   * the whole is saved under `<home>/attachments`, so the Herder's conversation stays small and a
   * task can still read all of it (ADR 0083).
   */
  private cutLong(text: string): string {
    if (text.length <= OWNER_TEXT_MAX) return text;
    const dir = join(this.ctx.opts.home, "attachments");
    mkdirSync(dir, { recursive: true });
    const id = randomUUID().slice(0, 8);
    const path = join(dir, `${new Date().toISOString().slice(0, 10)}-${id}-message.txt`);
    writeFileSync(path, text);
    this.ctx.store.audit("owner.long-message", { path, chars: text.length });
    const head = text.slice(0, OWNER_TEXT_MAX);
    return `${head}\n${this.ctx.texts.longMessage(text.length - head.length, path)}`;
  }

  /** Saves the owner's images under `<home>/attachments`, so agents can open them as files. */
  private saveImages(images: InboundImage[]): OwnerImage[] {
    if (images.length === 0) return [];
    const dir = join(this.ctx.opts.home, "attachments");
    mkdirSync(dir, { recursive: true });
    return images.map((image) => {
      const ext = image.mimeType.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
      const path = join(dir, `${new Date().toISOString().slice(0, 10)}-${randomUUID()}.${ext}`);
      writeFileSync(path, image.data);
      this.ctx.store.audit("owner.image", { path, bytes: image.data.byteLength });
      return { mimeType: image.mimeType, data: Buffer.from(image.data).toString("base64"), path };
    });
  }

  /**
   * Saves the owner's files under `<home>/attachments` with their own names; the text the
   * Herder or agent gets carries one line per file with where it is.
   */
  private saveFiles(files: InboundFile[]): string[] {
    if (files.length === 0) return [];
    const dir = join(this.ctx.opts.home, "attachments");
    mkdirSync(dir, { recursive: true });
    return files.map((file) => {
      const id = randomUUID().slice(0, 8);
      const path = join(
        dir,
        `${new Date().toISOString().slice(0, 10)}-${id}-${safeName(file.name)}`,
      );
      writeFileSync(path, file.data);
      this.ctx.store.audit("owner.file", { path, bytes: file.data.byteLength });
      return this.ctx.texts.fileAttached(file.name, path);
    });
  }

  private async onOwnerMessage(
    text: string,
    images: OwnerImage[] = [],
    replyTask?: string,
    surface?: OwnerSurface,
    quoted?: string,
    inbound?: object,
  ): Promise<void> {
    const { ctx } = this;
    const request = surface ? new OwnerRequest(ctx, surface, inbound) : undefined;
    const command = parseCommand(text);
    const relay = this.relay.current();
    if (relay !== undefined) this.relay.touch();
    switch (command.kind) {
      case "status":
        await ctx.board.flush(true);
        return;
      case "help":
        await say(ctx, ctx.texts.help);
        return;
      case "invalid":
        await say(ctx, ctx.texts.usage(command.usage));
        return;
      case "run":
        await this.runCommand(command.agent, command.dir, command.text, images, request);
        return;
      case "relay": {
        const matches = this.findTasks(command.query);
        if (matches.length === 1 && matches[0] !== undefined) {
          await this.relay.start(matches[0].id);
        } else if (matches.length === 0) {
          await say(ctx, ctx.texts.noMatch(command.query));
        } else {
          const list = matches.map((t) => `- ${t.id.slice(0, 8)} ${t.title}`).join("\n");
          await say(ctx, ctx.texts.manyMatches(command.query, list));
        }
        return;
      }
      case "end":
        if (relay === undefined) await say(ctx, ctx.texts.noRelay);
        else await this.relay.end("ended by you");
        return;
      case "interrupt":
        if (relay === undefined) {
          await say(ctx, ctx.texts.noRelay);
          return;
        }
        ctx.store.audit("relay.interrupt", { taskId: relay.taskId });
        void this.tasks
          .interruptTask(relay.taskId, command.text, images, "owner", request)
          .catch(() => {});
        return;
      case "herder":
        await this.toHerder(command.text, images, surface, undefined, request);
        return;
      case "memory":
        await say(ctx, memoryListText(ctx.store.memory, command.query, ctx.texts));
        return;
      case "forget":
        await say(ctx, forgetMemory(ctx.store.memory, command.target, ctx.texts));
        return;
      case "restore":
        await say(ctx, restoreMemory(ctx.store.memory, command.target, ctx.texts));
        return;
      case "text": {
        if (ctx.followUps && ctx.herder()) {
          const target = quoted ?? (replyTask ? "task:" + replyTask : undefined);
          if (target && relay && target !== "task:" + relay.taskId) {
            await say(ctx, "当前在转接另一个任务，请先结束转接，再指定要继续的任务。");
            return;
          }
          await this.toHerder(command.text, images, surface, target, request);
          return;
        }
        const taskId =
          replyTask !== undefined && ctx.following.has(replyTask) ? replyTask : relay?.taskId;
        if (taskId === undefined) {
          await this.toHerder(command.text, images, surface, undefined, request);
          return;
        }
        const f = ctx.following.get(taskId);
        ctx.store.audit(taskId === relay?.taskId ? "relay.message" : "reply.message", { taskId });
        // An agent that takes it reads the message at its next step; others at the turn's end.
        if (f?.busy === true)
          await say(ctx, steerable(f, "owner") ? ctx.texts.steered : ctx.texts.queued);
        void this.tasks.promptTask(taskId, command.text, images, "owner", request).catch(() => {});
        return;
      }
    }
  }

  private async toHerder(
    text: string,
    images: OwnerImage[] = [],
    surface?: OwnerSurface,
    quoted?: string,
    request?: OwnerRequest,
  ): Promise<void> {
    // Keep typed input as a message. Only an exact option from one live question
    // can relate a path (including spaces) to the work that prompted the question.
    const only = this.asks.size === 1 ? this.asks.values().next().value : undefined;
    const questionId =
      only &&
      !only.resume &&
      !images.length &&
      (only.follow || only.view.options.some((o) => o.label === text))
        ? only.view.askId
        : undefined;
    for (const askId of [...this.asks.keys()]) {
      await this.closeAsk(askId, this.ctx.texts.answeredInChat, {
        why: "the owner wrote in the chat instead of picking. Their message below may be the answer; do not ask it again.",
        audit: "herder.ask.answered-in-chat",
      });
    }
    const herder = this.ctx.herder();
    if (herder === undefined) await say(this.ctx, this.ctx.texts.noHerder);
    else if (request)
      herder.ownerMessage(text, images, false, questionId, surface, quoted, request);
    else if (surface || questionId) herder.ownerMessage(text, images, false, questionId, surface);
    else if (images.length === 0) herder.ownerMessage(text);
    else herder.ownerMessage(text, images);
  }

  private async onAskAnswer(
    askId: string,
    action: string,
    source: OwnerInputSource,
  ): Promise<void> {
    const { ctx } = this;
    const ask = this.asks.get(askId);
    const option = ask?.view.options.find((o) => o.action === action);
    if (ask === undefined || option === undefined) return;
    this.asks.delete(askId);
    ask.timer.cancel();
    ctx.store.audit("herder.answer", { askId, answer: option.label });
    try {
      await ctx.opts.channel.update(ask.ref, { ...ask.view, final: option.label });
    } catch (error) {
      ctx.store.audit("send.error", { kind: "ask", message: (error as Error).message });
    }
    // Restart prompts originate in the core, outside a Herder turn. They do not pick folders.
    const id = ask.resume ? undefined : askId;
    if (ctx.opts.channel.id === "weixin")
      ctx
        .herder()
        ?.ownerAnswer(
          ask.view.text,
          option.label,
          id,
          new OwnerRequest(ctx, source === "channel" ? "weixin" : "desktop"),
        );
    else ctx.herder()?.ownerAnswer(ask.view.text, option.label, id);
  }

  private async runCommand(
    agent: string,
    dir: string,
    text: string,
    images: OwnerImage[],
    request?: OwnerRequest,
  ): Promise<void> {
    const { ctx } = this;
    const { profiles, userHome } = ctx.opts;
    if (!profiles.some((p) => p.id === agent)) {
      const known = profiles.map((p) => p.id).join(", ");
      await say(ctx, ctx.texts.unknownAgent(agent, known));
      return;
    }
    const cwd = resolve(
      dir === "~" || dir.startsWith("~/") || dir.startsWith("~\\")
        ? join(userHome, dir.slice(1))
        : dir,
    );
    if (!isDirectory(cwd)) {
      await say(ctx, ctx.texts.notDirectory(cwd));
      return;
    }
    await say(ctx, ctx.texts.runAccepted(taskTitle(text)));
    try {
      const { turn } = await this.tasks.startTask(
        agent,
        cwd,
        text,
        text,
        undefined,
        images,
        undefined,
        "owner",
        undefined,
        request,
      );
      turn.catch(() => {});
    } catch {
      // startTask already sent a report.
    }
  }

  /** Open tasks whose id starts with the query, or whose title has every word of it. */
  private findTasks(query: string): Task[] {
    const q = query.trim().toLowerCase();
    const open = openTasks(this.ctx);
    const byId = open.filter((t) => t.id.startsWith(q));
    if (byId.length > 0) return byId;
    const words = q.split(/\s+/).filter((w) => w !== "");
    return open.filter((t) => words.every((w) => t.title.toLowerCase().includes(w)));
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A file name that is safe on every OS: no separators, no reserved characters, not too long. */
export function safeName(name: string): string {
  const base = [...name]
    .map((c) => (c.charCodeAt(0) < 0x20 || '\\/:*?"<>|'.includes(c) ? "_" : c))
    .join("")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (base === "") return "file";
  if (base.length <= 120) return base;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 && base.length - dot <= 10 ? base.slice(dot) : "";
  return base.slice(0, 120 - ext.length) + ext;
}

/** The first line of a reply's words, for the question a choice answers. */
function firstPlainLine(text: string): string {
  const line =
    herdUiPlain(text)
      .split("\n")
      .map((l) => l.replace(/^[#>*\-\s]+/, "").trim())
      .find((l) => l !== "") ?? "";
  return line.length <= 200 ? line : `${line.slice(0, 199)}…`;
}
