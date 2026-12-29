import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { join } from "node:path";
import {
  failures,
  type OwnerError,
  type ReplyWindow,
  type ServiceStatus,
} from "../shared/personal-owner.ts";

export class ControlFailure extends Error {
  readonly code: OwnerError;
  constructor(code: OwnerError) {
    super(code);
    this.code = code;
  }
}
type Command =
  | {
      op:
        | "status"
        | "model"
        | "tokenPlan"
        | "restoreDeepSeek"
        | "login"
        | "start"
        | "stop"
        | "invite";
    }
  | { op: "revoke"; device: string };
type Frame = Record<string, unknown>;
type Child = ChildProcessWithoutNullStreams;

function requireFrame(condition: unknown): asserts condition {
  if (!condition) throw new ControlFailure("invalid");
}

function prompt() {
  return spawn(join(import.meta.dirname, "lulu-private-prompt"), [], {
    stdio: "pipe",
    env: { LC_ALL: "C" },
  });
}

// Never use readline: both the line and the scan as a whole must be bounded.
function listen(child: Child, receive: (frame: Frame) => void, fail: () => void, limit: number) {
  let pending = Buffer.alloc(0),
    size = 0;
  child.stderr.resume();
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.stderr.on("error", fail);
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > limit) return fail();
    pending = Buffer.concat([pending, chunk]);
    try {
      for (let end = pending.indexOf(10); end >= 0; end = pending.indexOf(10)) {
        const line = pending.subarray(0, end);
        pending = pending.subarray(end + 1);
        const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
        requireFrame(value && typeof value === "object" && !Array.isArray(value));
        receive(value);
      }
    } catch {
      fail();
    }
  });
  child.stdout.once("end", () => {
    if (pending.length) fail();
  });
}

function write(child: Child, frame: Frame) {
  requireFrame(child.stdin.writable);
  child.stdin.write(`${JSON.stringify(frame)}\n`);
}

export function exchange(
  open: () => Child,
  command: Command,
  signal: AbortSignal,
  native = prompt,
): Promise<Frame> {
  return new Promise((resolve, reject) => {
    let remote: Child | undefined, helper: Child | undefined;
    let result: Frame | undefined,
      finished = false,
      shown = false,
      verifying = false,
      challenges = 0;
    const credential = command.op === "model" || command.op === "tokenPlan";
    const interactive = command.op === "login" || credential;
    const timer = setTimeout(
      () => fail(interactive ? "expired" : "unavailable"),
      interactive ? 180000 : 22000,
    );
    const workers = new Map<Child, Promise<void>>();
    function track(child: Child) {
      workers.set(child, new Promise<void>((done) => child.once("close", () => done())));
      return child;
    }
    async function end() {
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      await Promise.all(
        [...workers].map(async ([child, closed]) => {
          child.stdin.end();
          const force = setTimeout(() => child.kill("SIGKILL"), 350);
          await closed;
          clearTimeout(force);
        }),
      );
    }
    function fail(code: OwnerError) {
      if (finished) return;
      void end().then(() => reject(new ControlFailure(code)));
    }
    function cancel() {
      if (remote && command.op === "login" && remote.stdin.writable)
        write(remote, { op: "cancel" });
      fail("cancelled");
    }
    function onPrompt(frame: Frame) {
      if (finished || result) return;
      requireFrame(Object.keys(frame).length === 1);
      if (frame.op === "cancel") return cancel();
      if (credential && !remote) {
        requireFrame(typeof frame.key === "string" && /^[!-~]{12,512}$/u.test(frame.key));
        if (command.op === "tokenPlan") requireFrame(/^sk-sp-/u.test(frame.key));
        return send({ op: command.op, key: frame.key });
      }
      requireFrame(
        command.op === "login" &&
          verifying &&
          remote &&
          typeof frame.code === "string" &&
          /^[0-9]{3,12}$/u.test(frame.code),
      );
      verifying = false;
      write(remote, { op: "verify", code: frame.code });
    }
    function show(frame: Frame) {
      if (!helper) {
        helper = track(native());
        const failed = () => fail("prompt");
        listen(helper, onPrompt, failed, 4096);
        helper.once("close", () => {
          if (!result && !(credential && remote)) failed();
        });
      }
      write(helper, frame);
    }
    function onReply(frame: Frame) {
      if (finished) return;
      requireFrame(!result);
      if (frame.event !== undefined) {
        requireFrame(command.op === "login" && !verifying);
        if (frame.event === "qr") {
          requireFrame(
            Object.keys(frame).length === 2 &&
              typeof frame.png === "string" &&
              frame.png.length <= 200000 &&
              /^data:image\/png;base64,[a-zA-Z0-9+/]+=*$/u.test(frame.png),
          );
          shown = true;
          return show({ event: "qr", png: frame.png });
        }
        requireFrame(
          shown && frame.event === "verify" && Object.keys(frame).length === 1 && ++challenges <= 5,
        );
        verifying = true;
        return show({ event: "verify" });
      }
      requireFrame(typeof frame.ok === "boolean");
      if (!frame.ok) {
        const code = failures.find((c) => c === frame.error);
        return fail(code ?? "unavailable");
      }
      requireFrame(command.op !== "login" || (shown && !verifying));
      if (command.op !== "status" && command.op !== "invite")
        requireFrame(Object.keys(frame).length === 1);
      result = frame;
      remote?.stdin.end();
    }
    function send(frame: Frame) {
      remote = track(open());
      const failed = () => fail("unavailable");
      listen(remote, onReply, failed, command.op === "login" ? 1005000 : 70000);
      remote.once("close", (code) => {
        if (finished) return;
        if (code !== 0 || !result) return failed();
        const reply = result;
        void end().then(() => resolve(reply));
      });
      write(remote, frame);
    }
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (credential) show({ op: "model" });
      else send(command);
    } catch {
      fail(credential ? "prompt" : "unavailable");
    }
  });
}

function choice<T extends string>(value: unknown, allowed: readonly T[]): T {
  const item = allowed.find((v) => v === value);
  requireFrame(item);
  return item;
}
function count(value: unknown) {
  if (value === null) return null;
  requireFrame(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}

function replyWindowOf(value: unknown): ReplyWindow {
  requireFrame(value && typeof value === "object" && !Array.isArray(value));
  const frame = value as Frame;
  const state = choice(frame.state, ["waiting", "open", "elapsed", "limited", "unknown"]);
  const asOf = count(frame.asOf);
  const lastInboundAt = count(frame.lastInboundAt);
  const expiresAt = count(frame.expiresAt);
  const accepted = count(frame.accepted);
  const uncertain = count(frame.uncertain);
  requireFrame(asOf !== null && Number.isFinite(new Date(asOf).getTime()));
  requireFrame(accepted !== null && uncertain !== null);
  if (lastInboundAt === null || expiresAt === null) {
    requireFrame(
      lastInboundAt === null && expiresAt === null && (state === "waiting" || state === "unknown"),
    );
    requireFrame(accepted === 0 && uncertain === 0);
  } else {
    requireFrame(
      state !== "waiting" &&
        expiresAt === lastInboundAt + 86_400_000 &&
        Number.isFinite(new Date(expiresAt).getTime()),
    );
    if (state === "open" || state === "limited")
      requireFrame(lastInboundAt <= asOf && asOf < expiresAt);
    if (state === "elapsed") requireFrame(asOf >= expiresAt);
  }
  return { state, asOf, lastInboundAt, expiresAt, accepted, uncertain };
}

export function statusOf(frame: Frame): ServiceStatus {
  const service = choice(frame.service, ["stopped", "starting", "running", "failed"]);
  const model = choice(frame.model, ["missing", "configured", "exhausted", "unavailable"]);
  const weixin = choice(frame.weixin, [
    "unbound",
    "scanning",
    "recovering",
    "polling",
    "offline",
    "expired",
  ]);
  const { canSend, ongoingCanSend } = frame;
  const remainingSends = count(frame.remainingSends);
  const attempts = count(frame.attempts);
  const limit = count(frame.limit);
  const active = service === "running" && weixin === "polling";
  requireFrame(
    typeof canSend === "boolean" &&
      (!canSend ||
        (active &&
          attempts !== null &&
          limit !== null &&
          limit > 0 &&
          remainingSends !== null &&
          remainingSends > 0 &&
          remainingSends <= 6)),
  );
  const status: ServiceStatus = {
    service,
    model,
    weixin,
    canSend,
    attempts,
    limit,
    remainingSends,
  };
  if ("replyWindow" in frame) {
    status.replyWindow = replyWindowOf(frame.replyWindow);
    if (canSend || ongoingCanSend) requireFrame(status.replyWindow.state === "open");
  }
  if ("modelRoute" in frame)
    status.modelRoute = choice(frame.modelRoute, [
      "deepseek-flash",
      "deepseek-v4.1-flash-1214",
    ] as const);
  if (!("usagePolicy" in frame || "submissions" in frame || "ongoingCanSend" in frame))
    return status;

  const usagePolicy = choice(frame.usagePolicy, ["pilot", "ongoing", "unavailable"]);
  const submissions = count(frame.submissions);
  requireFrame(typeof ongoingCanSend === "boolean");
  if (usagePolicy === "ongoing") {
    requireFrame(!canSend && remainingSends === null && limit === null);
    requireFrame(
      !ongoingCanSend ||
        (active &&
          attempts !== null &&
          submissions !== null &&
          submissions < Number.MAX_SAFE_INTEGER),
    );
    status.canSend = ongoingCanSend;
  } else {
    requireFrame(!ongoingCanSend);
    if (usagePolicy === "pilot") {
      requireFrame(
        limit !== null &&
          limit > 0 &&
          submissions !== null &&
          remainingSends === Math.max(0, 6 - submissions),
      );
    } else requireFrame(!canSend && remainingSends === 0);
  }
  return { ...status, usagePolicy, submissions };
}

export function invitationOf(frame: Frame) {
  const { origin, cert, invite } = frame;
  requireFrame(
    typeof origin === "string" &&
      typeof cert === "string" &&
      typeof invite === "string" &&
      /^[A-Za-z0-9_-]{43}$/u.test(invite),
  );
  return { origin, cert, invite };
}
