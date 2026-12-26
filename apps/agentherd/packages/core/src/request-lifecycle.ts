// The identity travels with the owner's message in memory. It authorizes no action.
import { randomUUID } from "node:crypto";
import type { Following, HerdContext } from "./herd-context.ts";
import type { OwnerSurface } from "./herder-port.ts";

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
  | "delivery"
  | "rule"
  | "binding";
export class OwnerRequest {
  readonly id = randomUUID();
  #task?: Following;
  #reserved = false;
  #newPage = false;

  #end?: RequestEnd;
  readonly #currentBinding: () => boolean;
  readonly #ctx: HerdContext;
  readonly surface: OwnerSurface;
  readonly #approved = new Set<string>();
  readonly #completed = new Set<string>();

  constructor(ctx: HerdContext, surface: OwnerSurface) {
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
    ctx.store.audit("request.started", {
      requestId: this.id,
      taskId: task.task.id,
      surface: this.surface,
    });
  }

  get reason(): RequestEnd | undefined {
    return this.#end;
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
    if (
      this.#newPage &&
      this.active &&
      this.#approved.has(toolCallId) &&
      !this.#completed.has(toolCallId)
    )
      this.close("page-failed");
  }

  allow(toolCallId: string): void {
    if (this.active) this.#approved.add(toolCallId);
  }
  complete(toolCallId: string): void {
    if (this.active && this.#approved.has(toolCallId)) this.#completed.add(toolCallId);
  }

  close(reason: RequestEnd): void {
    if (this.#end) return;
    // This assignment must precede any callback into the worker or the channel.
    this.#end = reason;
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
