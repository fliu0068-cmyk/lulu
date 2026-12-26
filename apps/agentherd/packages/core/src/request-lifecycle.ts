// The identity travels with the owner's message in memory. It authorizes no action.

import { randomUUID } from "node:crypto";
import type { Item } from "@agentherd/protocol";
import type { Following, HerdContext } from "./herd-context.ts";
import type { OwnerSurface } from "./herder-port.ts";
import { approvedPage, HeadingRevision, type PageWrite } from "./page-revision.ts";

/** Remember the pairing that was live when this request or Herder was created. */
export function captureBinding(ctx: HerdContext) {
  const owner = ctx.opts.binding.ownerId;
  const generation = ctx.opts.followUpScope;
  return () => {
    try {
      return (
        (!ctx.opts.bindingCurrent || ctx.opts.bindingCurrent() === true) &&
        ctx.opts.binding.ownerId === owner &&
        ctx.opts.followUpScope === generation
      );
    } catch {
      return false;
    }
  };
}

export type RequestEnd =
  | "deny"
  | "skip"
  | "timeout"
  | "cancel"
  | "finished"
  | "failed"
  | "page-failed"
  | "revision-failed"
  | "delivery"
  | "rule"
  | "binding";
export class OwnerRequest {
  readonly id = randomUUID();
  #task?: Following;
  #reserved = false;
  #newPage = false;
  #headingOnly = false;
  #baseItem?: string;
  readonly #writes = new Map<string, PageWrite>();
  revision?: HeadingRevision;

  /** A semantic hint can only narrow an owner turn. The permission path still checks the diff. */
  limitToHeading(): void {
    this.#headingOnly = true;
  }

  prepareRevision(words: string): string {
    const f = this.#task;
    if (
      !f ||
      this.#newPage ||
      f.workspace?.kind !== "scratch" ||
      this.#ctx.opts.channel.id !== "weixin" ||
      f.profile.id !== "pi"
    )
      return "";
    const page = this.#ctx.store.pageBase(f.task.id);
    // The Herder can narrow implicit requests. A missing hint cannot turn
    // an explicit heading edit into a whole-page write.
    const mentionsHeading = /标题|题头|\b(?:head(?:ing|line)|title|h1)\b/iu.test(words);
    if (!this.#headingOnly && (!page || !mentionsHeading)) return "";
    try {
      if (!page || page.itemId !== this.#baseItem) throw Error("Page changed before dispatch");
      this.revision = new HeadingRevision(this.#ctx, f, page);
      return this.revision.prompt();
    } catch {
      this.close("revision-failed");
      throw Error("The original page or its heading could not be verified");
    }
  }

  checkRevision(): void {
    if (this.revision && ![...this.#writes.values()].some((write) => write.completed))
      this.close("revision-failed");
  }

  #end?: RequestEnd;
  readonly #stop = new AbortController();
  readonly #currentBinding: () => boolean;
  readonly #ctx: HerdContext;
  readonly surface: OwnerSurface;
  readonly #approved = new Set<string>();
  readonly #completed = new Set<string>();

  readonly windowRequest?: ReturnType<NonNullable<HerdContext["opts"]["windowRequest"]>>;
  readonly pagePickup?: ReturnType<NonNullable<HerdContext["opts"]["pagePickup"]>>;

  constructor(ctx: HerdContext, surface: OwnerSurface, inbound?: object) {
    if (surface === "weixin" && inbound) this.windowRequest = ctx.opts.windowRequest?.(inbound);
    if (surface === "weixin" && inbound) this.pagePickup = ctx.opts.pagePickup?.(inbound);
    this.#ctx = ctx;
    this.surface = surface;
    this.#currentBinding = captureBinding(ctx);
  }

  reserve(ctx: HerdContext): void {
    if (ctx !== this.#ctx || this.#reserved || this.#end || !this.#currentBinding())
      throw Error("This owner request is no longer current");
    this.#reserved = true;
  }

  bind(ctx: HerdContext, task: Following): void {
    if (ctx !== this.#ctx || this.#task || this.#end || !this.#currentBinding())
      throw Error("This owner request is no longer current");
    this.#task = task;
    const base = ctx.store.pageBase(task.task.id);
    if (base?.completed) this.#baseItem = base.itemId;
    ctx.store.audit("request.started", {
      requestId: this.id,
      taskId: task.task.id,
      surface: this.surface,
    });
  }

  get reason(): RequestEnd | undefined {
    return this.#end;
  }

  /** The Herder can still be running when the worker or the owner closes this request. */
  get interrupted(): boolean {
    if (!this.#currentBinding()) {
      this.close("binding");
      return true;
    }
    return this.#stop.signal.aborted;
  }

  /** Retire a pending message even if a model response never arrives. */
  onInterrupt(retire: () => void): () => void {
    const signal = this.#stop.signal;
    if (this.interrupted) retire();
    else signal.addEventListener("abort", retire, { once: true });
    return () => signal.removeEventListener("abort", retire);
  }

  /** A reopen can outlive the original pairing or an owner's cancellation. */
  checkBinding(): void {
    if (!this.#end && !this.#currentBinding()) this.close("binding");
    if (this.#end) throw Error("This owner request is no longer current");
  }

  get active(): boolean {
    if (!this.#end && !this.#currentBinding()) this.close("binding");
    return !this.#end && !!this.#task && !this.#task.ended && this.#task.request === this;
  }

  expectNewPage(): void {
    this.#newPage = true;
  }
  failTool(toolCallId: string): void {
    // Leave the durable record pending. A late completed event for this
    // failed call cannot turn it into a downloadable version.
    this.#writes.delete(toolCallId);
    if (
      (this.#newPage || this.revision) &&
      this.active &&
      this.#approved.has(toolCallId) &&
      !this.#completed.has(toolCallId)
    )
      this.close(this.revision ? "revision-failed" : "page-failed");
  }

  /** Invalidate the previous receipt before releasing the permission to Pi. */
  beginWrite(toolCallId: string, item: Item): boolean {
    if (!this.active || !this.#task) return false;
    const page = approvedPage(this.#ctx, this.#task, item, this.id, toolCallId);
    if (!page) return !this.revision;
    if (this.#writes.has(toolCallId) || this.#approved.has(toolCallId)) return false;
    this.#ctx.store.recordPage(item.sessionId, page);
    this.#writes.set(toolCallId, page);
    return true;
  }

  allow(toolCallId: string): void {
    if (this.active) this.#approved.add(toolCallId);
  }

  complete(toolCallId: string): void {
    if (!this.active || !this.#approved.has(toolCallId) || this.#completed.has(toolCallId)) return;
    this.#completed.add(toolCallId);
    const write = this.#writes.get(toolCallId);
    if (!this.#task || !write) return;
    try {
      write.completed = this.#ctx.store.recordPage(this.#task.task.id, {
        ...write,
        completed: true,
      });
    } catch {
      this.#ctx.store.audit("page.receipt-failed", { itemId: write.itemId });
    }
  }

  close(reason: RequestEnd): void {
    if (this.#end) return;
    // This assignment must precede any callback into the worker or the channel.
    this.#end = reason;
    // Normal completion and failed admission still need their own reports.
    if (reason !== "finished" && reason !== "failed") this.#stop.abort();
    const f = this.#task;
    if (!f) return;
    const ctx = this.#ctx;
    const taskId = f.task.id;
    if (reason !== "finished" && reason !== "failed" && reason !== "cancel") {
      const { connection, agentSessionId } = f;
      // Allow the initiating ACP request to receive its explicit deny first.
      queueMicrotask(() => {
        if (
          f.request !== this ||
          !f.busy ||
          f.ended ||
          !connection ||
          f.connection !== connection ||
          !agentSessionId
        )
          return;
        void connection
          .cancel(agentSessionId)
          .catch(() => ctx.store.audit("request.cancel-error", { taskId, requestId: this.id }));
      });
    }
    void ctx.inbox
      .expireRequest(taskId, this)
      .catch(() => ctx.store.audit("request.expire-error", { taskId, requestId: this.id }));
    ctx.store.audit("request.closed", {
      taskId,
      requestId: this.id,
      reason,
      approved: this.#approved.size,
      completed: this.#completed.size,
    });
  }

  summary(): string | undefined {
    if (!this.#end || this.#end === "finished" || this.#end === "failed") return;
    const en = this.#ctx.opts.locale === "en";
    if (this.#end === "revision-failed" && this.#approved.size > 0)
      return en
        ? "The heading update could not be verified. The file may have changed. Check the local copy before retrying. No update is available to collect."
        : "未能核对主标题改动。文件可能已变化，请先检查本地文件再重试。本次没有已核实的新版可取。";
    if (this.#end === "revision-failed")
      return en
        ? "Could not verify a heading-only revision of this version. Check the file and its main heading. There is no verified update to collect."
        : "未能核实在这个版本上只改主标题。请检查文件是否已变化、是否只有一个纯文字主标题。本次没有已核实的新版可取。";
    if (this.#end === "page-failed")
      return en
        ? "Could not create and verify the new page. Check for an existing file with the same name. No pickup is available."
        : "未能创建并核对新网页。请检查是否已有同名文件。本次没有可取的文件。";
    const label = {
      deny: en ? "You declined" : "你已拒绝",
      skip: en ? "You skipped this step" : "你已跳过这一步",
      timeout: en ? "Approval timed out" : "审批超时",
      cancel: en ? "Cancelled" : "已取消",
      rule: en ? "Blocked by an owner rule" : "已按你的拒绝规则拦截",
      delivery: en ? "Approval could not be delivered" : "审批卡未能发出",
      binding: en ? "Pairing changed" : "配对已变化",
    }[this.#end];
    const done = this.#completed.size;
    const unsure = this.#approved.size - done;
    return en
      ? label +
          ". This request stopped. Earlier tool calls reported complete: " +
          done +
          ". Unconfirmed: " +
          unsure +
          "."
      : label +
          "，本次请求已停止。此前工具回报完成 " +
          done +
          " 项，结果未确认 " +
          unsure +
          " 项。";
  }
}
