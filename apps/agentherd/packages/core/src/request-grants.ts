// A plan is supplied by a trusted executor. Neither the model nor a channel
// supplies paths at decision time. A change produces a completely new offer.
import { randomUUID } from "node:crypto";
import type { Channel, Inbound, ItemView, MessageRef } from "@agentherd/protocol";
import { redact } from "@agentherd/rules";
import type { Clock, Timer } from "./clock.ts";
import type { OwnerInputSource } from "./inbox.ts";
import type { ProjectRoot } from "./project-grants.ts";

const labels = {
  step: "仅允许本步",
  folders: "按目录允许",
  project: "始终允许这个项目",
  restricted: "仅运行受限测试",
  checked: "修改并运行受限测试",
  machine: "本次整机全权",
};
export type GrantMode = keyof typeof labels;
type Revision = "cache" | "folders" | "inputs";
export type ScopeCheck = (paths: string[]) => boolean;
export interface PrepareGrant {
  (text: string, check: ScopeCheck, project?: ProjectRoot): Promise<GrantPlan>;
  projectIdentity?: (root: string) => Promise<string>;
  compareText?: (
    project: ProjectRoot,
    target: string,
    reference: string,
    check: ScopeCheck,
  ) => Promise<(signal: AbortSignal) => Promise<"same" | "different">>;
}
export interface GrantPlan {
  title: string;
  step: string;
  detail: string;
  roots: readonly { path: string; use: string; recursive: boolean; file?: boolean }[];
  modes: readonly GrantMode[];
  task?: "restricted" | "machine" | "edit-machine" | "edit-restricted";
  /** A one-use snapshot. Never stored as a project permission. */
  machineInputs?: {
    root: string;
    identity: string;
    install: boolean;
    current: () => Promise<boolean>;
  };
  /** These two files are for one read. Neither is a durable grant root. */
  comparison?: { target: string; reference: string };
  /** Evidence from the restricted launcher with its cache at the project root. */
  restrictedInputs?: {
    identity: string;
    names: string[];
    fingerprint: string;
    current?: () => Promise<boolean>;
  };
  /** A structured outcome is required before a second operation is eligible. */
  edit?: (signal: AbortSignal) => Promise<{ changed: boolean; summary: string }>;
  revise?: (text: string, kind?: Revision) => Promise<GrantPlan>;
  /** Only an exact edit prepared with the same verified directory may carry this ticket. */
  project?: ProjectRoot;
  execute: (mode: GrantMode, signal: AbortSignal, source?: OwnerInputSource) => Promise<string>;
}
interface Offer {
  view: ItemView;
  plan: GrantPlan;
  deadline: number;
  timer: Timer;
  ref?: MessageRef;
  final?: string;
}

function describe(plan: GrantPlan, id: string, secrets?: Record<string, string>): ItemView {
  const modes = [...new Set(plan.modes)];
  const project = modes.includes("project");
  const pair = plan.comparison;
  if (pair) {
    const root = plan.roots[0];
    if (
      modes.length !== 2 ||
      modes[0] !== "step" ||
      modes[1] !== "project" ||
      plan.roots.length !== 1 ||
      !root?.recursive ||
      root.file ||
      plan.revise ||
      plan.task ||
      plan.project ||
      plan.edit ||
      !pair.target.startsWith(root.path + "/") ||
      pair.reference === root.path ||
      pair.reference.startsWith(root.path + "/") ||
      [pair.target, pair.reference].some(
        (path) =>
          !path.startsWith("/") ||
          /[\p{C}\p{Zl}\p{Zp}「」]/u.test(path) ||
          path
            .slice(1)
            .split("/")
            .some((part) => !part || part.startsWith(".") || part.trim() !== part),
      )
    )
      throw Error("Expected one project and a separate read-only comparison");
  } else if (project && (modes.length !== 1 || plan.roots.length !== 1 || plan.revise))
    throw Error("A project decision must stand alone");
  if (plan.task === "edit-machine" || plan.task === "edit-restricted") {
    const limited = plan.task === "edit-restricted";
    const [edit, root, ...inputs] = plan.roots;
    if (
      modes.length !== 2 ||
      modes[0] !== "step" ||
      modes[1] !== (limited ? "checked" : "machine") ||
      plan.revise ||
      plan.project ||
      !edit?.file ||
      edit.recursive ||
      !root ||
      root.file ||
      root.recursive !== (plan.task === "edit-machine") ||
      !edit.path.startsWith(root.path + "/")
    )
      throw Error("Expected one edit and a separate explicit test choice");
    if (limited) {
      const cache = inputs.pop();
      if (
        !cache ||
        cache.path !== root.path ||
        cache.file ||
        cache.recursive ||
        inputs.length < 1 ||
        inputs.length > 9 ||
        inputs.some(
          (r) =>
            !r.file ||
            r.recursive ||
            !r.path.startsWith(root.path + "/") ||
            r.path.slice(root.path.length + 1).includes("/"),
        )
      )
        throw Error("Expected named test inputs and a project-local cache");
    } else if (inputs.length) throw Error("Unexpected machine roots");
  } else if (
    modes.some((m) => m === "machine" || m === "restricted" || m === "checked") ||
    plan.task
  ) {
    if (
      !plan.task ||
      modes.length !== 1 ||
      modes[0] !== plan.task ||
      (plan.task === "machine" && plan.revise)
    )
      throw Error("Test scopes require their own explicit decision");
  }
  const lines = [
    plan.detail,
    "本步：" + plan.step,
    ...plan.roots.map(
      (r) => r.path + " · " + r.use + (r.file ? "" : r.recursive ? " · 含子目录" : " · 不含子目录"),
    ),
    ...(pair
      ? [
          pair.target + " · 本次只读的项目文案",
          pair.reference + " · 参考稿仅本次只读，不含同目录的其他文件，不保存参考目录权限。",
          "选「仅允许本步」只核对一次。选「始终允许这个项目」会在核对完成后保存项目许可，即使两份文案不同。",
        ]
      : []),
    ...(plan.task
      ? [
          "仅本次，5 分钟内决定，执行满 5 分钟停止调度并终止本次进程组。不会保存为项目许可。不授予管理员权限。审批和结果会同步到本人微信。",
        ]
      : [
          project
            ? (pair ? "只有项目许可" : "") +
              "长期有效，重启后仍会核对项目和配对。发「查看项目授权」查看或撤销。"
            : modes.includes("folders")
              ? "按目录只允许这一次归档。本步只做上面一项。"
              : "只允许上面这一步。",
          "5 分钟内决定，执行最多 5 分钟。只在本机处理，不上传文件。审批和结果会同步到本人微信。",
        ]),
    project && !pair
      ? "确认前可发「撤销授权 " + id.slice(6, 14) + "」取消这张申请。"
      : "发「撤销授权」停止后续操作。多份时发「撤销授权 " +
        id.slice(6, 14) +
        "」。已完成的改动保留。",
  ];
  if (plan.revise && plan.task === "restricted")
    lines.push(
      "调整后旧卡失效。只改缓存，或列全要保留的模块和缓存。外部模块仅本次可执行，不授予目录读取权。核对新卡后再决定。",
      "调整缓存 " + id.slice(6, 14) + " 「/临时缓存」",
      "调整测试 " + id.slice(6, 14) + " 只读「/项目/公共库/工具.cjs」缓存「/临时缓存」",
      "移除全部模块时，把只读部分换成「不读模块」四个字，不带引号。",
    );
  else if (plan.revise)
    lines.push(
      "增减目录时请列全要保留的来源和目标。旧卡失效，核对新卡后再决定。示例：\n调整目录 " +
        id.slice(6, 14) +
        " 「/来源一」、「/来源二」到「/目标」",
    );
  const body = lines.join("\n");
  const all = plan.title + "\n" + body;
  if (
    !modes.length ||
    modes.some((mode) => !Object.hasOwn(labels, mode)) ||
    !plan.roots.length ||
    all.length > 1900 ||
    redact(all, secrets) !== all ||
    /[\p{Cf}\r\u2028\u2029]/u.test(all) ||
    plan.roots.some((r) => !r.path.startsWith("/") || /[\p{C}]/u.test(r.path))
  )
    throw Error("Cannot show a full scope");
  return {
    kind: "item",
    itemId: id,
    title: plan.title,
    body,
    risk: project || modes.includes("machine") ? "high" : "medium",
    options: [
      ...modes.map((mode) => ({ action: "grant-" + mode, label: labels[mode] })),
      { action: "deny", label: "拒绝" },
    ],
  };
}

export class RequestGrants {
  private readonly pending = new Map<string, Offer>();
  private readonly running = new Map<string, AbortController>();
  private stopped = false;
  private readonly channel: Channel;
  private readonly clock: Clock;
  private readonly current: () => boolean;
  private readonly owner: string;
  private readonly secrets: Record<string, string> | undefined;
  constructor(
    channel: Channel,
    clock: Clock,
    current: () => boolean,
    owner: string,
    secrets?: Record<string, string>,
  ) {
    this.channel = channel;
    this.clock = clock;
    this.current = current;
    this.owner = owner;
    this.secrets = secrets;
  }
  live() {
    try {
      return !this.stopped && this.current();
    } catch {
      return false;
    }
  }
  hasComparison(id: string): boolean {
    return !!this.pending.get(id)?.plan.comparison;
  }
  async offer(input: GrantPlan): Promise<void> {
    if (!this.live()) return;
    const id = "grant:" + randomUUID();
    const plan = { ...input, roots: input.roots.map((r) => ({ ...r })), modes: [...input.modes] };
    const view = describe(plan, id, this.secrets);
    const offer: Offer = {
      view,
      plan,
      deadline: this.clock.now().getTime() + 300000,
      timer: this.clock.after(300000, () => {
        void this.finish(offer, "审批超时，未执行。");
      }),
    };
    this.pending.set(id, offer);
    try {
      offer.ref = await this.channel.send(view);
      if (offer.final) await this.update(offer);
    } catch {
      this.remove(offer);
      throw Error("Could not deliver the scope");
    }
  }
  private remove(o: Offer) {
    this.pending.delete(o.view.itemId);
    o.timer.cancel();
  }
  private async update(o: Offer) {
    if (o.ref && o.final && this.live())
      await this.channel.update(o.ref, { ...o.view, options: [], final: o.final }).catch(() => {});
  }
  private async finish(o: Offer, final: string) {
    if (!this.pending.has(o.view.itemId)) return;
    this.remove(o);
    o.final = final;
    await this.update(o);
  }
  private identify(code: string): string | undefined {
    if (!this.live() || !/^[0-9a-f]{8}$/i.test(code)) return;
    const matches = [...this.pending.keys(), ...this.running.keys()].filter(
      (id) => id.slice(6, 14) === code.toLowerCase(),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  async revokeOnly(): Promise<"many" | "none" | "revoked"> {
    if (!this.live()) return "none";
    // Resolve and consume synchronously. Never choose the newest card or a different grant
    // when an explicit reference is stale, partial or malformed.
    const ids = [...this.pending.keys(), ...this.running.keys()];
    if (ids.length > 1) return "many";
    return ids[0] && (await this.revokeId(ids[0])) ? "revoked" : "none";
  }
  async revoke(code: string): Promise<boolean> {
    return this.revokeId(this.identify(code));
  }
  private async revokeId(id: string | undefined): Promise<boolean> {
    if (!id) return false;
    const offer = this.pending.get(id);
    if (offer) {
      await this.finish(offer, "授权已撤销，未执行。");
      return true;
    }
    const run = this.running.get(id);
    if (!run || run.signal.aborted) return false;
    run.abort();
    await this.result(
      "已撤销授权 " + id.slice(6, 14) + "。正在处理的一项可能完成，已完成的改动保留。",
    );
    return true;
  }
  async revise(code: string, text: string, target: Revision = "folders"): Promise<boolean> {
    const id = this.identify(code);
    const offer = id ? this.pending.get(id) : undefined;
    if (
      !offer?.plan.revise ||
      !offer.ref ||
      (offer.plan.task === "restricted") !== (target !== "folders")
    )
      return false;
    await this.answer(
      {
        kind: "action",
        from: this.owner,
        action: "grant-revise",
        text,
        target: offer.view.itemId,
      },
      undefined,
      target,
    );
    return true;
  }
  async answer(
    input: Extract<Inbound, { kind: "action" }>,
    source?: OwnerInputSource,
    revision?: Revision,
  ) {
    const o = this.pending.get(input.target);
    if (!o || input.from !== this.owner || !o.ref) return;
    if (!this.live() || this.clock.now().getTime() >= o.deadline)
      return this.finish(o, "已失效，未执行。");
    if (input.action === "grant-revise" && o.plan.revise && (revision || input.text?.trim())) {
      await this.finish(o, "原说明已失效，未执行。");
      if (!this.live()) return;
      try {
        if (!input.text?.trim()) throw Error("Missing replacement");
        await this.offer(await o.plan.revise(input.text.trim(), revision));
      } catch {
        await this.result(
          revision === "inputs"
            ? "无法核实新的测试范围，未执行。请重新申请并列全模块和缓存。"
            : "新目录无法核实，未执行。请重新指定完整范围。",
        );
      }
      return;
    }
    if (input.action === "deny") return this.finish(o, "你已拒绝，本次请求已停止。");
    const mode = o.plan.modes.find((m) => input.action === "grant-" + m);
    if (!mode) return;
    // Consume synchronously, before another surface can answer. No dispatch
    // after shutdown or a binding change while the original card is closing.
    const controller = new AbortController();
    this.running.set(input.target, controller);
    let summary: string;
    try {
      await this.finish(
        o,
        mode === "project"
          ? o.plan.comparison
            ? "正在核对文案及项目身份。发「撤销授权 " +
              input.target.slice(6, 14) +
              "」可停止后续操作。"
            : "正在核对项目身份，保存结果将单独通知。"
          : "已选择「" +
              labels[mode] +
              "」。发「撤销授权」停止后续操作。多份时发「撤销授权 " +
              input.target.slice(6, 14) +
              "」。",
      );
      if (!this.live() || controller.signal.aborted) return;
      if (this.clock.now().getTime() >= o.deadline)
        return await this.result("授权已过期，未执行。");
      const timeout = this.clock.after(5 * 60_000, () => controller.abort("expired"));
      try {
        summary =
          mode === "project"
            ? await o.plan.execute(mode, controller.signal, source)
            : await o.plan.execute(mode, controller.signal);
      } catch {
        summary =
          mode === "project"
            ? "未能确认是否已保存，请发送「查看项目授权」核对。"
            : "执行结果未确认，未自动重试。请核对原目录。";
      } finally {
        timeout.cancel();
      }
    } finally {
      this.running.delete(input.target);
    }
    await this.result(summary);
  }
  async result(text: string) {
    if (this.live())
      await this.channel.send({ kind: "text", text: redact(text, this.secrets) }).catch(() => {});
  }
  stop() {
    this.stopped = true;
    for (const o of this.pending.values()) this.remove(o);
    for (const run of this.running.values()) run.abort("shutdown");
  }
}
