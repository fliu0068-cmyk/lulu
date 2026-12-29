import { bounded } from "./bounded.ts";
import { linkOriginal } from "./originals.ts";
import type { PersonalService } from "./run.ts";
import { clean, digest } from "./store.ts";
import type { Message } from "./types.ts";

type Target = { version: 1; device: string; project: string; task: string };
type Ticket = Target & { session: string; request: string; expiresAt: number };
export type ProjectFrame =
  | (Target & { op: "hello" })
  | (Ticket & { op: "run" | "status" | "cancel" });
export interface ProjectRoute {
  owner: string;
  device: string;
  project: string;
  exchange: (frame: Readonly<ProjectFrame>, signal: AbortSignal) => Promise<unknown>;
}

const alias = /^[a-z][a-z0-9-]{0,47}$/u;
const operation =
  /^\/project ([a-z][a-z0-9-]{0,47}) (?:run ([a-z][a-z0-9-]{0,47})|(status|cancel))$/u;
export const isProjectCommand = (text: string) => /^\/project(?:\s|$)/u.test(text);
export const projectUnavailable = "当前未连接可用的项目扩展。没有创建任务，连接后也不会自动执行。";
const uncertain = "项目结果还未核实。请引用任务记录查询状态，不要重复创建。";
const maximumAge = 5 * 60_000;
function fields(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid device response");
  return value as Record<string, unknown>;
}
function matches(expected: Target | Ticket, value: Record<string, unknown>) {
  return Object.entries(expected).every(([name, field]) => value[name] === field);
}
// A transport can acknowledge a job, or lose its reply, while the handler is
// still running. Keep the withdrawal listener with the ticket, across turns.
const watches = new WeakMap<PersonalService, Map<string, () => void>>();
function watchRun(
  service: PersonalService,
  request: string,
  execution: AbortSignal,
  unwatch: () => void,
) {
  execution.throwIfAborted();
  const pending = watches.get(service) ?? new Map<string, () => void>();
  watches.set(service, pending);
  const release = () => {
    execution.removeEventListener("abort", release);
    pending.delete(request);
    unwatch();
  };
  pending.set(request, release);
  execution.addEventListener("abort", release, { once: true });
}

function checkedReply(service: PersonalService, frame: ProjectFrame, value: unknown) {
  const result = fields(value);
  if (frame.op === "hello") return result;
  const { op: _op, ...ticket } = frame;
  if (!matches(ticket, result)) throw Error("Invalid project ticket");
  if (result.state === "done") {
    const text = result.output;
    if (
      typeof text !== "string" ||
      !text.trim() ||
      Buffer.byteLength(text) > 128 * 1024 ||
      text.includes("\0") ||
      Buffer.from(text).toString() !== text ||
      clean(text) !== text ||
      result.sha256 !== digest(text)
    )
      throw Error("Invalid project result");
  }
  if (result.state === "done" || result.state === "cancelled" || result.state === "rejected")
    watches.get(service)?.get(ticket.request)?.();
  return result;
}

function original(service: PersonalService, input: Message) {
  const ref = input.replyTo && service.timeline.get(input.owner, input.replyTo);
  if (!ref || ref.kind === "deleted") return;
  const source =
    ref.role === "owner"
      ? ref
      : ref.replyTo
        ? service.timeline.get(input.owner, ref.replyTo)
        : undefined;
  if (source?.role !== "owner" || source.source === "history" || source.kind === "deleted") return;
  if (
    ref !== source &&
    ref.id !== service.timeline.findEvent(input.owner, `project:reserve:${source.id}`)?.id
  )
    return;
  return source;
}

/** Only a first-seen, verified cancellation may bypass the latest-turn check.
 * A late phone message can narrow a registered job without taking over chat. */
export function claimProjectCancellation(
  service: PersonalService,
  route: ProjectRoute,
  input: Message,
  lifetime: AbortSignal,
  late = false,
) {
  const { owner, seq } = input;
  if (route.owner !== owner || operation.exec(input.text)?.[3] !== "cancel") return;
  const { store, timeline } = service;
  const binding = store.binding(owner);
  if (lifetime.aborted || binding?.blocked || binding?.recovering || store.db.isTransaction) return;
  const claimed = store.db
    .prepare(`UPDATE personal_inbox SET status='resolved',actionable=0,reason='project cancellation'
      WHERE owner=? AND seq=? AND status=? AND actionable=? AND reason IS ?
        AND (generation IS NULL OR generation=?)`)
    .run(
      owner,
      seq,
      late ? "resolved" : "pending",
      late ? 0 : 1,
      late ? "superseded" : null,
      binding?.generation ?? null,
    );
  if (!claimed.changes) return;
  const active = store.db.prepare("SELECT status FROM personal_inbox WHERE owner=? AND seq=?");
  const current = () =>
    !lifetime.aborted &&
    store.head(owner).stopped < seq &&
    active.get(owner, seq)?.status === "resolved" &&
    (!input.replyTo || timeline.get(owner, input.replyTo)?.kind !== "deleted");
  return projectCommand(service, route, input, true, current, lifetime, lifetime);
}

/** A reserved command is an explicit owner control. The interpreter, quotes and
 * assistant replies never create a second authorization. No extension is imported. */
export async function projectCommand(
  service: PersonalService,
  route: ProjectRoute | undefined,
  input: Message,
  actionable: boolean,
  current: () => boolean,
  signal: AbortSignal,
  shutdown: AbortSignal,
) {
  if (!isProjectCommand(input.text)) return false;
  const { owner } = input;
  const { store, timeline, inbox, artifacts } = service;
  const binding = inbox.binding(owner);
  const connected = () => {
    const now = inbox.binding(owner);
    return !now?.blocked && !now?.recovering && now?.generation === binding?.generation;
  };
  const withdrawn = new AbortController();
  const live = () => !signal.aborted && !withdrawn.signal.aborted && current() && connected();
  const note = (text: string) => {
    if (!signal.aborted && current())
      store.write(() => {
        inbox.resolve(owner, input.seq, "unrelated");
        timeline.publish(owner, `project-note:${input.id}`, text, "status", input.id);
      });
    return true;
  };
  const parsed = operation.exec(input.text);
  if (parsed?.[2] && !actionable)
    return note("项目任务未提交，也不会自动执行。需要时请重新发送指令。");
  if (!parsed || !actionable || !live() || input.role !== "owner" || input.source === "history")
    return note("项目指令未执行。请单独说明项目和已配置的操作。");
  const [, project, start, control] = parsed;
  if (
    !project ||
    !route ||
    route.owner !== owner ||
    route.project !== project ||
    !alias.test(route.device)
  )
    return note(projectUnavailable);
  const source = start ? input : original(service, input);
  const sourceOp = source && operation.exec(source.text);
  const task = sourceOp?.[2];
  if (!source || !task || sourceOp[1] !== project || (start && input.replyTo))
    return note("请引用同一项目的任务记录查询或取消。创建新任务时请单独发送指令。");
  const expiresAt = source.at + maximumAge;
  const validTime = () =>
    Number.isSafeInteger(expiresAt) && store.now() >= source.at && store.now() < expiresAt;
  const reservedKey = `project:reserve:${source.id}`;
  const saved = timeline.findEvent(owner, reservedKey);
  if (start && (!validTime() || saved))
    return note(saved ? uncertain : "项目指令已过期，没有执行。");
  if (!start && !saved) return note("没有可核实的项目任务记录。");
  const target: Target = { version: 1, device: route.device, project, task };
  const request = digest(JSON.stringify(["lulu-project", owner, source.id, source.version]));
  if (start) {
    // Only this invocation may launch. A drain or crash can revisit this row for a
    // non-submission receipt, but it must never obtain fresh execution authority.
    const claimed = store.db
      .prepare(`UPDATE personal_inbox SET actionable=0,reason='project not submitted'
      WHERE owner=? AND seq=? AND status='processing' AND actionable=1 AND reason IS NULL`)
      .run(owner, input.seq);
    if (!claimed.changes) return note("项目任务未提交，也不会自动执行。");
  }
  const stopped = store.db.prepare("SELECT status FROM personal_inbox WHERE owner=? AND seq=?");
  const unwatch = store.subscribe((changed) => {
    if (changed !== owner || withdrawn.signal.aborted) return;
    if (
      !connected() ||
      (control === "cancel" && !current()) ||
      store.head(owner).stopped >= input.seq ||
      stopped.get(owner, source.seq)?.status === "stopped"
    )
      withdrawn.abort();
  });
  let dispatched = false;
  const call = (frame: ProjectFrame) => {
    const exchange = async (abort: AbortSignal) =>
      checkedReply(service, frame, await route.exchange(Object.freeze(frame), abort));
    return bounded(
      (wait) => {
        if (frame.op !== "run") return exchange(wait);
        // New chat can stop waiting for a reply. Only withdrawal, shutdown or
        // the ticket deadline can stop the submitted job through this signal.
        const left = frame.expiresAt - store.now();
        if (left <= 0 || left > maximumAge) throw Error("Expired project request");
        const execution = AbortSignal.any([withdrawn.signal, shutdown, AbortSignal.timeout(left)]);
        watchRun(service, frame.request, execution, unwatch);
        dispatched = true;
        return bounded(exchange, execution);
      },
      AbortSignal.any([signal, withdrawn.signal, AbortSignal.timeout(15_000)]),
    );
  };
  let reserved = !!saved;
  try {
    const hello = await call({ ...target, op: "hello" });
    if (!live()) return true;
    const session = hello.session;
    if (
      !matches(target, hello) ||
      hello.online !== true ||
      typeof session !== "string" ||
      !/^[A-Za-z0-9_-]{16,100}$/u.test(session)
    )
      return note(saved ? uncertain : projectUnavailable);
    const ticket: Ticket = { ...target, session, request, expiresAt };
    const fingerprint = digest(JSON.stringify(ticket));
    if (saved && saved.fingerprint !== fingerprint) return note(uncertain);
    if (start) {
      if (!validTime()) return note("项目指令已过期，没有执行。");
      store.write(() => {
        inbox.resolve(owner, input.seq, "unrelated");
        store.db
          .prepare("UPDATE personal_inbox SET reason=NULL WHERE owner=? AND seq=?")
          .run(owner, input.seq);
        timeline.append(owner, {
          eventKey: reservedKey,
          role: "assistant",
          source: "service",
          kind: "status",
          fingerprint,
          replyTo: source.id,
          text: `已登记项目任务 ${project} / ${task}。可引用这条消息查询或取消。`,
        });
      });
      reserved = true;
    }
    if (!live() || (start && !validTime())) return true;
    const result = await call({
      ...ticket,
      op: start ? "run" : control === "cancel" ? "cancel" : "status",
    });
    if (!live()) return true;
    if (timeline.get(owner, source.id)?.kind === "deleted") return note(uncertain);
    if (result.state === "running") return note("项目任务正在执行。可引用任务记录查询进度或取消。");
    if (result.state === "cancelled") return note("设备已确认取消该项目任务。");
    if (result.state === "rejected") return note("设备拒绝了这个项目操作。");
    if (result.state !== "done" || typeof result.output !== "string") return note(uncertain);
    const text = result.output;
    store.write(() => {
      const file = artifacts.save(owner, {
        requestId: `project:${request}`,
        sourceMessage: source.id,
        kind: "document",
        title: `${project}-${task}.txt`,
        bytes: Buffer.from(text),
      });
      const check = artifacts.read(owner, file.artifactId, file.version);
      if (!check || check.digest !== digest(text)) throw Error("Invalid project result");
      const receipt = timeline.publish(
        owner,
        `project-result:${request}`,
        `项目任务已完成，成果已保存为 ${file.title}。`,
        "status",
        source.id,
      );
      linkOriginal(store, owner, receipt.id, file);
      inbox.resolve(owner, input.seq, "unrelated");
      if (!start) {
        const answer = timeline.publish(
          owner,
          `project-note:${input.id}`,
          "已核实原任务的成果，未重新执行。",
          "status",
          input.id,
        );
        linkOriginal(store, owner, answer.id, file);
      }
    });
    return true;
  } catch {
    return note(reserved ? uncertain : projectUnavailable);
  } finally {
    if (!dispatched) unwatch();
  }
}
