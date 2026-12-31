// One managed Python child process: spawn, hello, one bounded request at a
// time, bounded stdout framing, sanitized stderr and reaping.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  buildHelloRequest, decodeFrameLine, encodeFrame, errorFrameReason, matchTaskReply,
  validateHelloResponse, FrameTooLargeError, MAX_FRAME_BYTES, MODULE_ID, MODULE_VERSION,
  type ComputeHelloInfo, type TaskReply, type TaskRequest,
} from "./protocol.ts";
import type { ComputeReason } from "./reasons.ts";
import { buildWorkerSpawnSpec, createPrivateWorkdir, removeWorkdir } from "./runtime.ts";

export type WorkerExitReason =
  | "idle_exit"
  | "shutting_down"
  | "child_exit"
  | "protocol_violation"
  | "task_timeout"
  | "cancelled";

export interface StderrFault {
  module: string;
  category: string;
  durationMs: number;
}

/** Shared, input-free diagnostics accumulated across child restarts. */
export interface WorkerDiagnostics {
  acceptedReplies: number;
  rejectedReplies: number;
  protocolViolations: number;
  stderrLines: number;
  stderrFaults: number;
  lastFault: ComputeReason | null;
  lastExit: WorkerExitReason | null;
  lastStderrFault: StderrFault | null;
}

export function emptyWorkerDiagnostics(): WorkerDiagnostics {
  return {
    acceptedReplies: 0,
    rejectedReplies: 0,
    protocolViolations: 0,
    stderrLines: 0,
    stderrFaults: 0,
    lastFault: null,
    lastExit: null,
    lastStderrFault: null,
  };
}

export type WorkerStartResult =
  | { ok: true; hello: ComputeHelloInfo }
  | { ok: false; reason: ComputeReason };

export type WorkerRequestResult =
  | { kind: "reply"; reply: TaskReply }
  | { kind: "fault"; status: "invalid" | "unavailable" | "timed_out"; reason: ComputeReason };

interface Inflight {
  request: TaskRequest;
  timer: NodeJS.Timeout;
  abort: (() => void) | undefined;
  settle: (result: WorkerRequestResult) => void;
  settled: boolean;
}

const STDERR_LIMIT_BYTES = 8192;
const STDERR_PATTERN = /^compute\.worker (fatal|error) class=([A-Za-z_][A-Za-z0-9_]*) duration_ms=(\d+)$/;
const EXIT_GRACE_MS = 250;
const KILL_GRACE_MS = 300;

export interface ManagedWorkerOptions {
  interpreter: string;
  workerPath: string;
  workdir: string;
  maxFrameBytes?: number;
  diagnostics: WorkerDiagnostics;
}

export class ManagedPythonWorker {
  readonly #spec: { command: string; args: string[]; cwd: string; env: Record<string, string> };
  readonly #workdir: string;
  readonly #maxFrameBytes: number;
  readonly #diagnostics: WorkerDiagnostics;
  #child: ChildProcessWithoutNullStreams | undefined;
  #buffer: Buffer = Buffer.alloc(0);
  #stderrBuffer = "";
  #stderrBytes = 0;
  #hello: ComputeHelloInfo | undefined;
  #starting: Promise<WorkerStartResult> | undefined;
  #inflight: Inflight | undefined;
  #stopping: WorkerExitReason | undefined;
  #stopPromise: Promise<void> | undefined;
  #exited = false;
  #lastRequestId: string | undefined;
  #onStopped: ((reason: WorkerExitReason) => void) | undefined;
  #stopNotified = false;

  constructor(options: ManagedWorkerOptions) {
    this.#spec = buildWorkerSpawnSpec(options.interpreter, options.workerPath, options.workdir);
    this.#workdir = options.workdir;
    this.#maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
    this.#diagnostics = options.diagnostics;
  }

  get pid(): number | null {
    return this.#child?.pid ?? null;
  }

  get hello(): ComputeHelloInfo | undefined {
    return this.#hello;
  }

  get ready(): boolean {
    return this.#hello !== undefined && this.#child !== undefined && !this.#exited && this.#stopping === undefined;
  }

  get stopping(): boolean {
    return this.#stopping !== undefined || this.#stopPromise !== undefined;
  }

  /** Spawn the child and complete the C06 hello handshake within the timeout. */
  start(handshakeTimeoutMs: number): Promise<WorkerStartResult> {
    if (this.#starting) return this.#starting;
    this.#starting = this.#doStart(handshakeTimeoutMs).finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  async #doStart(handshakeTimeoutMs: number): Promise<WorkerStartResult> {
    if (this.ready) return { ok: true, hello: this.#hello as ComputeHelloInfo };
    if (this.#child || this.#exited) return { ok: false, reason: "protocol_violation" };
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.#spec.command, this.#spec.args, {
        cwd: this.#spec.cwd,
        env: this.#spec.env,
        stdio: "pipe",
        shell: false,
        detached: false,
        windowsHide: true,
      });
    } catch {
      this.#diagnostics.lastExit = "child_exit";
      removeWorkdir(this.#workdir);
      return { ok: false, reason: "spawn_failed" };
    }
    this.#child = child;
    this.#exited = false;
    this.#stopNotified = false;
    this.#buffer = Buffer.alloc(0);
    child.stdout.on("data", (chunk: Buffer) => this.#onStdout(chunk));
    child.stderr.on("data", (chunk: Buffer) => this.#onStderr(chunk));
    child.on("error", () => this.#onChildError());
    child.on("close", (code, signal) => this.#onClose(code, signal));
    child.stdin.on("error", () => {
      // EPIPE after a child exit is handled by the close event.
    });

    const helloResponse = new Promise<WorkerStartResult>((resolve) => {
      const timer = setTimeout(() => {
        resolve({ ok: false, reason: "handshake_timeout" });
      }, handshakeTimeoutMs);
      timer.unref();
      this.#helloWaiter = {
        timer,
        settle: (result) => {
          clearTimeout(timer);
          this.#helloWaiter = undefined;
          resolve(result);
        },
      };
    });

    let frame: Buffer;
    try {
      frame = encodeFrame(buildHelloRequest(), this.#maxFrameBytes);
    } catch (error) {
      if (error instanceof FrameTooLargeError) {
        void this.stop("protocol_violation");
        return { ok: false, reason: "frame_too_large" };
      }
      throw error;
    }
    try {
      child.stdin.write(frame);
    } catch {
      // The close event reports the failure.
    }

    const result = await helloResponse;
    if (!result.ok) {
      await this.stop("protocol_violation");
      return result;
    }
    // A hello that does not declare this exact worker module cannot be used,
    // even if individual capabilities look present.
    if (result.hello.modules[MODULE_ID] !== MODULE_VERSION) {
      await this.stop("protocol_violation");
      return { ok: false, reason: "module_version_mismatch" };
    }
    this.#hello = result.hello;
    return { ok: true, hello: result.hello };
  }

  #helloWaiter: { timer: NodeJS.Timeout; settle: (result: WorkerStartResult) => void } | undefined;

  #onChildError(): void {
    if (this.#exited) return;
    this.#exited = true;
    if (this.#helloWaiter) {
      this.#helloWaiter.settle({ ok: false, reason: "spawn_failed" });
    }
    if (this.#inflight) this.#settleFault("unavailable", "spawn_failed");
    this.#notifyStopped("child_exit");
  }

  #onClose(code: number | null, signal: NodeJS.Signals | null): void {
    void code;
    void signal;
    const wasStopping = this.#stopping;
    this.#exited = true;
    if (this.#helloWaiter) {
      this.#helloWaiter.settle({ ok: false, reason: "child_exit" });
    }
    if (this.#inflight) {
      if (wasStopping === "task_timeout") this.#settleFault("timed_out", "task_timeout");
      else if (wasStopping === "cancelled") this.#settleFault("unavailable", "cancelled");
      else if (wasStopping === "shutting_down") this.#settleFault("unavailable", "shutting_down");
      else if (wasStopping === "protocol_violation") this.#settleFault("invalid", "protocol_violation");
      else this.#settleFault("unavailable", "child_exit");
    }
    if (!wasStopping) {
      this.#diagnostics.lastExit = "child_exit";
    }
    this.#child = undefined;
    this.#hello = undefined;
    this.#buffer = Buffer.alloc(0);
    this.#stderrBuffer = "";
    this.#notifyStopped(wasStopping ?? "child_exit");
  }

  #notifyStopped(reason: WorkerExitReason): void {
    if (this.#stopNotified) return;
    this.#stopNotified = true;
    this.#onStopped?.(reason);
  }

  #onStdout(chunk: Buffer): void {
    if (this.#exited || this.stopping) return;
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    for (;;) {
      const newline = this.#buffer.indexOf(0x0a);
      if (newline === -1) break;
      const line = this.#buffer.subarray(0, newline + 1);
      this.#buffer = this.#buffer.subarray(newline + 1);
      if (line.length > this.#maxFrameBytes) {
        this.#protocolViolation("frame_too_large");
        return;
      }
      this.#onLine(line);
      if (this.#exited || this.stopping) return;
    }
    if (this.#buffer.length > this.#maxFrameBytes - 1) {
      this.#protocolViolation("frame_too_large");
    }
  }

  #onLine(line: Buffer): void {
    const decoded = decodeFrameLine(line);
    if (!decoded.ok) {
      this.#protocolViolation(decoded.reason);
      return;
    }
    const errorReason = errorFrameReason(decoded.value);
    if (errorReason !== null) {
      this.#protocolViolation(errorReason);
      return;
    }
    if (!this.#hello && this.#helloWaiter) {
      const hello = validateHelloResponse(decoded.value);
      if (!hello.ok) {
        this.#helloWaiter.settle({ ok: false, reason: hello.reason });
        return;
      }
      this.#helloWaiter.settle({ ok: true, hello: hello.hello });
      return;
    }
    if (!this.#inflight) {
      // A reply with no current request is never accepted. Classify a repeat
      // of the last completed request as duplicate, anything else unexpected.
      const value = decoded.value as Record<string, unknown>;
      const duplicate = typeof value.request_id === "string" && value.request_id === this.#lastRequestId;
      this.#protocolViolation(duplicate ? "duplicate_reply" : "unexpected_reply");
      return;
    }
    const inflight = this.#inflight;
    const matched = matchTaskReply(decoded.value, inflight.request);
    if (!matched.ok) {
      this.#diagnostics.rejectedReplies++;
      this.#diagnostics.protocolViolations++;
      this.#diagnostics.lastFault = matched.reason;
      this.#settleFault("invalid", matched.reason);
      void this.stop("protocol_violation");
      return;
    }
    this.#diagnostics.acceptedReplies++;
    this.#lastRequestId = inflight.request.request_id;
    this.#settleReply(matched.reply);
    this.#onIdle?.();
  }

  #settleReply(reply: TaskReply): void {
    const inflight = this.#inflight;
    if (!inflight || inflight.settled) return;
    inflight.settled = true;
    this.#inflight = undefined;
    clearTimeout(inflight.timer);
    inflight.abort?.();
    inflight.settle({ kind: "reply", reply });
  }

  #settleFault(status: "invalid" | "unavailable" | "timed_out", reason: ComputeReason): void {
    const inflight = this.#inflight;
    if (!inflight || inflight.settled) return;
    inflight.settled = true;
    this.#inflight = undefined;
    clearTimeout(inflight.timer);
    inflight.abort?.();
    this.#diagnostics.lastFault = reason;
    inflight.settle({ kind: "fault", status, reason });
  }

  #protocolViolation(reason: ComputeReason): void {
    this.#diagnostics.protocolViolations++;
    this.#diagnostics.lastFault = reason;
    if (reason === "duplicate_reply" || reason === "unexpected_reply") this.#diagnostics.rejectedReplies++;
    this.#settleFault("invalid", reason);
    void this.stop("protocol_violation");
  }

  #onIdle: (() => void) | undefined;

  onIdle(callback: (() => void) | undefined): void {
    this.#onIdle = callback;
  }

  /** Called once when the child exits (or a spawn error is observed). */
  onStopped(callback: ((reason: WorkerExitReason) => void) | undefined): void {
    this.#onStopped = callback;
  }

  #onStderr(chunk: Buffer): void {
    this.#diagnostics.stderrLines += chunk.toString("utf8").split("\n").filter((line) => line.length > 0).length;
    this.#stderrBytes += chunk.length;
    if (this.#stderrBytes > STDERR_LIMIT_BYTES) {
      // Never store raw stderr; a flood is a protocol failure.
      this.#protocolViolation("protocol_violation");
      return;
    }
    this.#stderrBuffer += chunk.toString("utf8");
    for (;;) {
      const newline = this.#stderrBuffer.indexOf("\n");
      if (newline === -1) break;
      const line = this.#stderrBuffer.slice(0, newline);
      this.#stderrBuffer = this.#stderrBuffer.slice(newline + 1);
      const match = STDERR_PATTERN.exec(line);
      if (match) {
        this.#diagnostics.stderrFaults++;
        this.#diagnostics.lastStderrFault = {
          module: "compute.worker",
          category: match[2]!,
          durationMs: Number(match[3]),
        };
      }
    }
  }

  /** Submit exactly one request. The timeout is host-enforced on the monotonic timer path. */
  request(request: TaskRequest, timeoutMs: number, signal?: AbortSignal): Promise<WorkerRequestResult> {
    if (!this.ready || this.#inflight) {
      return Promise.resolve({ kind: "fault", status: "unavailable", reason: "worker_unavailable" });
    }
    if (signal?.aborted) {
      return Promise.resolve({ kind: "fault", status: "unavailable", reason: "cancelled" });
    }
    let frame: Buffer;
    try {
      frame = encodeFrame(request, this.#maxFrameBytes);
    } catch (error) {
      if (error instanceof FrameTooLargeError) {
        return Promise.resolve({ kind: "fault", status: "invalid", reason: "frame_too_large" });
      }
      throw error;
    }
    return new Promise<WorkerRequestResult>((resolve) => {
      const timer = setTimeout(() => {
        this.#settleFault("timed_out", "task_timeout");
        void this.stop("task_timeout");
      }, Math.max(1, timeoutMs));
      const onAbort = (): void => {
        this.#settleFault("unavailable", "cancelled");
        void this.stop("cancelled");
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#inflight = {
        request,
        timer,
        abort: signal ? () => signal.removeEventListener("abort", onAbort) : undefined,
        settle: resolve,
        settled: false,
      };
      try {
        this.#child?.stdin.write(frame);
      } catch {
        this.#settleFault("unavailable", "child_exit");
        void this.stop("protocol_violation");
      }
    });
  }

  /**
   * Stop accepting work, reject the in-flight task with the matching stable
   * reason, close stdin, then escalate to SIGTERM/SIGKILL and wait for close.
   */
  stop(reason: WorkerExitReason): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise;
    if (!this.#child) {
      this.#diagnostics.lastExit = reason;
      removeWorkdir(this.#workdir);
      return Promise.resolve();
    }
    this.#stopping = reason;
    if (this.#inflight) {
      if (reason === "task_timeout") this.#settleFault("timed_out", "task_timeout");
      else if (reason === "cancelled") this.#settleFault("unavailable", "cancelled");
      else if (reason === "shutting_down") this.#settleFault("unavailable", "shutting_down");
      else if (reason === "protocol_violation") {
        const last = this.#diagnostics.lastFault;
        this.#settleFault("invalid", last ?? "protocol_violation");
      } else this.#settleFault("unavailable", "child_exit");
    }
    if (this.#helloWaiter) this.#helloWaiter.settle({ ok: false, reason: "child_exit" });
    this.#stopPromise = this.#doStop(reason).finally(() => {
      this.#stopping = undefined;
      this.#stopPromise = undefined;
    });
    return this.#stopPromise;
  }

  async #doStop(reason: WorkerExitReason): Promise<void> {
    const child = this.#child;
    this.#diagnostics.lastExit = reason;
    if (!child) return;
    const closed = new Promise<void>((resolve) => {
      if (this.#exited) {
        resolve();
        return;
      }
      child.once("close", () => resolve());
    });
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    if (!(await settleWithin(closed, EXIT_GRACE_MS))) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      if (!(await settleWithin(closed, KILL_GRACE_MS))) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        await settleWithin(closed, KILL_GRACE_MS);
      }
    }
    this.#child = undefined;
    this.#hello = undefined;
    this.#exited = true;
    removeWorkdir(this.#workdir);
    this.#notifyStopped(reason);
  }
}

function settleWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(false);
    }, ms);
    timer.unref();
    promise.then(() => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Unique, opaque request ids generated by the host (never from task input). */
export function nextRequestId(): string {
  return "r-" + randomBytes(8).toString("hex");
}
