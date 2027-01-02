// Public host-side client for W06/W08/W09. One bounded task at a time, one
// child at a time, no automatic retry of a failed or timed-out request, and
// no store writes. Results are advice; the caller rechecks scope, versions
// and its own transaction before applying anything.
import {
  HANDSHAKE_TIMEOUT_MS, IDLE_EXIT_MS, MAX_FRAME_BYTES, TASK_TIMEOUT_MS,
  buildTaskRequest, validateRequestInput,
  type ComputeHelloInfo, type TaskRequest,
} from "./protocol.ts";
import {
  OPERATIONS, validateOperationPayload, validateOperationOutput,
  type ComputeOperation, type OperationInput, type OperationOutput,
} from "./operations.ts";
import type { ComputeReason } from "./reasons.ts";
import {
  createPrivateWorkdir, defaultBaseDir, loadComputeBundle, removeWorkdir, resolveInterpreter,
  type ComputeBundle,
} from "./runtime.ts";
import {
  ManagedPythonWorker, emptyWorkerDiagnostics, nextRequestId,
  type StderrFault, type WorkerDiagnostics, type WorkerExitReason,
} from "./worker.ts";
import type { WorkerStartResult } from "./worker.ts";

export interface ComputeRequest<Op extends ComputeOperation = ComputeOperation> {
  /** Opaque host job id; the host maps it to local identity. */
  jobId: string;
  operation: Op;
  /** Claim generation held by the host. The worker only echoes it. */
  generation: number;
  expectedVersions: Readonly<Record<string, number>>;
  /** Absolute deadline in host wall ms. The host also caps every task at `taskTimeoutMs`. */
  deadline: number;
  payload: OperationInput[Op];
  /**
   * Optional host recheck for scope/generation. Called before sending and
   * again when the reply arrives. Returning false makes the result `stale`.
   * Callers must still verify versions in the same transaction before writing.
   */
  guard?: () => boolean;
  signal?: AbortSignal;
}

export interface ComputeOkResult<Op extends ComputeOperation = ComputeOperation> {
  status: "ok";
  requestId: string;
  jobId: string;
  operation: Op;
  generation: number;
  expectedVersions: Record<string, number>;
  payload: OperationOutput[Op];
  usedRoots: string[];
}

export interface ComputeFailureResult<Op extends ComputeOperation = ComputeOperation> {
  status: "invalid" | "unavailable" | "timed_out" | "stale";
  requestId: string;
  jobId: string;
  operation: Op;
  generation: number;
  expectedVersions: Record<string, number>;
  reason: ComputeReason;
}

export type ComputeResult<Op extends ComputeOperation = ComputeOperation> =
  | ComputeOkResult<Op>
  | ComputeFailureResult<Op>;

export type ComputeState = "stopped" | "starting" | "ready" | "unhealthy" | "closed";

export interface ComputeHealth {
  state: ComputeState;
  pid: number | null;
  capabilities: ComputeOperation[];
  missing: ComputeOperation[];
  queueDepth: number;
  inFlight: boolean;
  lastExit: WorkerExitReason | null;
  lastFault: ComputeReason | null;
}

export interface ComputeDiagnostics {
  state: ComputeState;
  requests: number;
  accepted: number;
  rejected: number;
  timeouts: number;
  stale: number;
  queueDepth: number;
  childStarts: number;
  acceptedReplies: number;
  rejectedReplies: number;
  protocolViolations: number;
  stderrLines: number;
  stderrFaults: number;
  lastFault: ComputeReason | null;
  lastExit: WorkerExitReason | null;
  lastStderrFault: StderrFault | null;
  capabilities: ComputeOperation[];
  missing: ComputeOperation[];
}

export interface ComputeStartResult {
  ok: boolean;
  hello?: ComputeHelloInfo;
  capabilities?: ComputeOperation[];
  missing?: ComputeOperation[];
  reason?: ComputeReason;
}

export interface ComputeClientOptions {
  /** Interpreter override. Defaults to LULU_PYTHON, then python3.12, then /opt/homebrew/bin/python3.12. */
  python?: string;
  /** Base directory for private per-child working directories (default os.tmpdir()). */
  directory?: string;
  idleMs?: number;
  handshakeTimeoutMs?: number;
  taskTimeoutMs?: number;
  maxFrameBytes?: number;
  maxQueue?: number;
  now?: () => number;
  /** Receives stable event names and numeric/enumerated fields only, never input text. */
  log?: (event: string, fields?: Readonly<Record<string, string | number | boolean>>) => void;
  /** @internal Test-only fixed worker script. Never derived from task input. */
  testEntry?: string;
}

interface PendingRequest {
  requestId: string;
  jobId: string;
  operation: ComputeOperation;
  generation: number;
  expectedVersions: Record<string, number>;
  deadline: number;
  payload: unknown;
  guard?: () => boolean;
  signal?: AbortSignal;
  settle: (result: ComputeResult) => void;
  settled: boolean;
  queued: boolean;
  deadlineTimer?: NodeJS.Timeout;
  cleanup: (() => void)[];
}

function echoVersions(value: unknown): Record<string, number> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const out: Record<string, number> = {};
  for (const [key, version] of Object.entries(value)) {
    if (typeof version === "number") out[key] = version;
  }
  return out;
}

function safeGuard(guard: (() => boolean) | undefined): boolean {
  if (!guard) return true;
  try {
    return guard() === true;
  } catch {
    return false;
  }
}

function positiveInteger(value: number | undefined, fallback: number, name: string, max = Number.MAX_SAFE_INTEGER): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > max) {
    throw new TypeError(`Invalid compute option: ${name}`);
  }
  return resolved;
}

export class ComputeClient {
  readonly #python: string | undefined;
  readonly #directory: string;
  readonly #idleMs: number;
  readonly #handshakeTimeoutMs: number;
  readonly #taskTimeoutMs: number;
  readonly #maxFrameBytes: number;
  readonly #maxQueue: number;
  readonly #now: () => number;
  readonly #log: (event: string, fields?: Readonly<Record<string, string | number | boolean>>) => void;
  readonly #testEntry: string | undefined;
  readonly #diagnostics: WorkerDiagnostics = emptyWorkerDiagnostics();
  readonly #queue: PendingRequest[] = [];
  #worker: ManagedPythonWorker | undefined;
  #retiring: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #workerStart: Promise<WorkerStartResult> | undefined;
  #bundle: ComputeBundle | undefined;
  #interpreter: string | undefined;
  #hello: ComputeHelloInfo | undefined;
  #idleTimer: NodeJS.Timeout | undefined;
  #inflight: PendingRequest | undefined;
  #draining = false;
  #closed = false;
  #childStarts = 0;
  #requests = 0;
  #accepted = 0;
  #rejected = 0;
  #timeouts = 0;
  #stale = 0;

  constructor(options: ComputeClientOptions = {}) {
    this.#python = options.python;
    this.#directory = options.directory ?? defaultBaseDir();
    this.#idleMs = positiveInteger(options.idleMs, IDLE_EXIT_MS, "idleMs");
    this.#handshakeTimeoutMs = positiveInteger(options.handshakeTimeoutMs, HANDSHAKE_TIMEOUT_MS, "handshakeTimeoutMs");
    this.#taskTimeoutMs = positiveInteger(options.taskTimeoutMs, TASK_TIMEOUT_MS, "taskTimeoutMs");
    this.#maxFrameBytes = positiveInteger(options.maxFrameBytes, MAX_FRAME_BYTES, "maxFrameBytes", MAX_FRAME_BYTES);
    this.#maxQueue = positiveInteger(options.maxQueue, 8, "maxQueue", 1024);
    this.#now = options.now ?? (() => Date.now());
    this.#log = options.log ?? (() => {});
    this.#testEntry = options.testEntry;
  }

  /** Spawn the child and complete hello; idempotent. */
  async start(): Promise<ComputeStartResult> {
    if (this.#closed) return { ok: false, reason: "closed" };
    const result = await this.#ensureWorker();
    if (!result.ok) return { ok: false, reason: result.reason };
    this.#scheduleIdle();
    return this.#describeStart(result.hello);
  }

  hello(): ComputeHelloInfo | null {
    return this.#hello ? { ...this.#hello, capabilities: [...this.#hello.capabilities] } : null;
  }

  available(operation: ComputeOperation): boolean {
    return this.#hello?.capabilities.includes(operation) ?? false;
  }

  health(): ComputeHealth {
    const state = this.#state();
    return {
      state,
      pid: this.#worker?.pid ?? null,
      capabilities: this.#hello ? [...this.#hello.capabilities] : [],
      missing: this.#hello ? OPERATIONS.filter((operation) => !this.#hello?.capabilities.includes(operation)) : [],
      queueDepth: this.#queue.length,
      inFlight: this.#inflight !== undefined,
      lastExit: this.#diagnostics.lastExit,
      lastFault: this.#diagnostics.lastFault,
    };
  }

  diagnostics(): ComputeDiagnostics {
    return {
      state: this.#state(),
      requests: this.#requests,
      accepted: this.#accepted,
      rejected: this.#rejected,
      timeouts: this.#timeouts,
      stale: this.#stale,
      queueDepth: this.#queue.length,
      childStarts: this.#childStarts,
      acceptedReplies: this.#diagnostics.acceptedReplies,
      rejectedReplies: this.#diagnostics.rejectedReplies,
      protocolViolations: this.#diagnostics.protocolViolations,
      stderrLines: this.#diagnostics.stderrLines,
      stderrFaults: this.#diagnostics.stderrFaults,
      lastFault: this.#diagnostics.lastFault,
      lastExit: this.#diagnostics.lastExit,
      lastStderrFault: this.#diagnostics.lastStderrFault,
      capabilities: this.#hello ? [...this.#hello.capabilities] : [],
      missing: this.#hello ? OPERATIONS.filter((operation) => !this.#hello?.capabilities.includes(operation)) : [],
    };
  }

  /**
   * Submit one bounded request. Never throws for protocol, interpreter,
   * timeout, cancellation or child-exit failures; those become results.
   */
  submit<Op extends ComputeOperation>(request: ComputeRequest<Op>): Promise<ComputeResult<Op>> {
    this.#requests++;
    const requestId = nextRequestId();
    const operation = request.operation as ComputeOperation;
    const generation = typeof request.generation === "number" && Number.isSafeInteger(request.generation)
      ? request.generation
      : 0;
    const base = {
      requestId,
      jobId: typeof request.jobId === "string" ? request.jobId : "",
      operation,
      generation,
      expectedVersions: echoVersions(request.expectedVersions),
    };
    const envelopeReason = validateRequestInput({
      jobId: request.jobId,
      operation: request.operation,
      generation: request.generation,
      expectedVersions: request.expectedVersions,
      deadline: request.deadline,
    });
    if (this.#closed) {
      return Promise.resolve({ ...base, status: "unavailable", reason: "closed" } as ComputeResult<Op>);
    }
    if (envelopeReason !== null) {
      this.#rejected++;
      return Promise.resolve({ ...base, status: "invalid", reason: envelopeReason } as ComputeResult<Op>);
    }
    const payloadReason = validateOperationPayload(operation, request.payload);
    if (payloadReason !== null) {
      this.#rejected++;
      return Promise.resolve({ ...base, status: "invalid", reason: payloadReason } as ComputeResult<Op>);
    }
    // The caller may retain and mutate the payload object while this request
    // waits behind the in-flight task. Send an owned snapshot of the validated
    // input, never the caller's object.
    let payloadSnapshot: unknown;
    try {
      payloadSnapshot = structuredClone(request.payload);
    } catch {
      this.#rejected++;
      return Promise.resolve({ ...base, status: "invalid", reason: "invalid_payload" } as ComputeResult<Op>);
    }
    if (this.#now() >= request.deadline) {
      this.#timeouts++;
      return Promise.resolve({ ...base, status: "timed_out", reason: "deadline_exceeded" } as ComputeResult<Op>);
    }
    if (request.signal?.aborted) {
      this.#rejected++;
      return Promise.resolve({ ...base, status: "unavailable", reason: "cancelled" } as ComputeResult<Op>);
    }
    if (!safeGuard(request.guard)) {
      this.#stale++;
      return Promise.resolve({ ...base, status: "stale", reason: "stale_generation" } as ComputeResult<Op>);
    }
    if (this.#queue.length >= this.#maxQueue) {
      this.#rejected++;
      this.#log("compute-queue-full", { depth: this.#queue.length });
      return Promise.resolve({ ...base, status: "unavailable", reason: "queue_full" } as ComputeResult<Op>);
    }
    return new Promise<ComputeResult<Op>>((resolve) => {
      const pending: PendingRequest = {
        ...base,
        deadline: request.deadline,
        payload: payloadSnapshot,
        ...(request.guard ? { guard: request.guard } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
        settle: (result) => resolve(result as ComputeResult<Op>),
        settled: false,
        queued: true,
        cleanup: [],
      };
      this.#queue.push(pending);
      if (request.signal) {
        const onAbort = (): void => {
          if (pending.settled || this.#inflight === pending) return;
          const index = this.#queue.indexOf(pending);
          if (index >= 0) this.#queue.splice(index, 1);
          this.#settle(pending, this.#failure(pending, "unavailable", "cancelled"));
        };
        request.signal.addEventListener("abort", onAbort, { once: true });
        pending.cleanup.push(() => request.signal?.removeEventListener("abort", onAbort));
      }
      const wait = pending.deadline - this.#now();
      pending.deadlineTimer = setTimeout(() => {
        if (pending.settled || this.#inflight === pending) return;
        const index = this.#queue.indexOf(pending);
        if (index >= 0) this.#queue.splice(index, 1);
        this.#settle(pending, this.#failure(pending, "timed_out", "deadline_exceeded"));
      }, Math.max(1, wait));
      pending.deadlineTimer.unref();
      this.#drain();
    });
  }

  /** Stop accepting work, reject queued/in-flight requests and reap the child. */
  close(): Promise<void> {
    // Every caller shares one shutdown promise, so a second close cannot
    // return while the first is still stopping/reaping the child.
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#clearIdle();
    for (const pending of this.#queue.splice(0)) {
      this.#settle(pending, this.#failure(pending, "unavailable", "shutting_down"));
    }
    this.#closing = this.#shutdown();
    return this.#closing;
  }

  async #shutdown(): Promise<void> {
    const starting = this.#workerStart;
    if (starting) {
      try {
        await starting;
      } catch {
        // handled below
      }
    }
    if (this.#retiring) await this.#retiring;
    const worker = this.#worker;
    this.#worker = undefined;
    this.#hello = undefined;
    if (worker) {
      await worker.stop("shutting_down").catch(() => {});
    } else {
      this.#diagnostics.lastExit = this.#diagnostics.lastExit ?? "shutting_down";
    }
    if (this.#retiring) await this.#retiring;
    this.#log("compute-closed", { accepted: this.#accepted, rejected: this.#rejected });
  }

  #retire(worker: ManagedPythonWorker, reason: WorkerExitReason): void {
    const promise = worker.stop(reason).catch(() => {}).finally(() => {
      if (this.#retiring === promise) this.#retiring = undefined;
    });
    this.#retiring = promise;
  }

  #state(): ComputeState {
    if (this.#closed) return "closed";
    if (this.#worker?.ready) return "ready";
    if (this.#workerStart) return "starting";
    if (this.#worker) return "unhealthy";
    return "stopped";
  }

  #describeStart(hello: ComputeHelloInfo): ComputeStartResult {
    const capabilities = [...hello.capabilities];
    const missing = OPERATIONS.filter((operation) => !capabilities.includes(operation));
    return { ok: true, hello, capabilities, missing };
  }

  #clearIdle(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }

  #scheduleIdle(): void {
    this.#clearIdle();
    if (this.#closed || !this.#worker?.ready || this.#inflight || this.#draining || this.#queue.length > 0) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      const worker = this.#worker;
      if (!worker || !worker.ready || this.#inflight || this.#queue.length > 0) return;
      this.#worker = undefined;
      this.#hello = undefined;
      this.#log("compute-idle-exit", { childStarts: this.#childStarts });
      this.#retire(worker, "idle_exit");
    }, this.#idleMs);
    this.#idleTimer.unref();
  }

  #settle(pending: PendingRequest, result: ComputeResult): void {
    if (pending.settled) return;
    pending.settled = true;
    pending.queued = false;
    if (pending.deadlineTimer) {
      clearTimeout(pending.deadlineTimer);
      pending.deadlineTimer = undefined;
    }
    for (const cleanup of pending.cleanup) cleanup();
    pending.cleanup = [];
    if (result.status === "ok") this.#accepted++;
    else if (result.status === "timed_out") this.#timeouts++;
    else if (result.status === "stale") this.#stale++;
    else this.#rejected++;
    pending.settle(result);
  }

  #failure(
    pending: PendingRequest,
    status: "invalid" | "unavailable" | "timed_out" | "stale",
    reason: ComputeReason,
  ): ComputeFailureResult {
    return {
      status,
      requestId: pending.requestId,
      jobId: pending.jobId,
      operation: pending.operation,
      generation: pending.generation,
      expectedVersions: pending.expectedVersions,
      reason,
    };
  }

  #ensureWorker(): Promise<WorkerStartResult> {
    if (this.#worker?.ready) return Promise.resolve({ ok: true, hello: this.#hello as ComputeHelloInfo });
    if (this.#workerStart) return this.#workerStart;
    const starting = this.#spawnAndHandshake().finally(() => {
      if (this.#workerStart === starting) this.#workerStart = undefined;
    });
    this.#workerStart = starting;
    return starting;
  }

  async #spawnAndHandshake(): Promise<WorkerStartResult> {
    if (this.#closed) return { ok: false, reason: "closed" };
    if (this.#retiring) await this.#retiring;
    if (this.#worker) {
      const old = this.#worker;
      this.#worker = undefined;
      this.#hello = undefined;
      await old.stop("child_exit").catch(() => {});
    }
    let interpreter = this.#interpreter;
    if (!interpreter) {
      const resolved = await resolveInterpreter(this.#python);
      if (this.#closed) return { ok: false, reason: "closed" };
      if (!resolved.ok) {
        this.#log("compute-interpreter-unavailable", { reason: resolved.reason });
        return { ok: false, reason: resolved.reason };
      }
      interpreter = resolved.executable;
      this.#interpreter = interpreter;
    }
    let workerPath: string;
    if (this.#testEntry) {
      workerPath = this.#testEntry;
    } else {
      if (!this.#bundle) {
        const bundle = loadComputeBundle();
        if (!bundle.ok) {
          this.#log("compute-bundle-invalid", { reason: bundle.reason });
          return { ok: false, reason: bundle.reason };
        }
        this.#bundle = bundle.bundle;
      }
      workerPath = this.#bundle.workerPath;
    }
    const workdir = createPrivateWorkdir(this.#directory);
    if (!workdir.ok) {
      this.#log("compute-workdir-failed", { reason: workdir.reason });
      return { ok: false, reason: workdir.reason };
    }
    const worker = new ManagedPythonWorker({
      interpreter,
      workerPath,
      workdir: workdir.path,
      maxFrameBytes: this.#maxFrameBytes,
      diagnostics: this.#diagnostics,
    });
    worker.onIdle(() => {
      if (this.#worker === worker) this.#scheduleIdle();
    });
    worker.onStopped(() => {
      if (this.#worker === worker) {
        this.#worker = undefined;
        this.#hello = undefined;
      }
    });
    this.#worker = worker;
    const started = await worker.start(this.#handshakeTimeoutMs);
    if (!started.ok) {
      if (this.#worker === worker) {
        this.#worker = undefined;
        this.#hello = undefined;
      }
      await worker.stop("protocol_violation").catch(() => {});
      removeWorkdir(workdir.path);
      this.#log("compute-start-failed", { reason: started.reason });
      return started;
    }
    if (this.#closed || this.#worker !== worker) {
      await worker.stop("shutting_down").catch(() => {});
      return { ok: false, reason: "closed" };
    }
    this.#hello = started.hello;
    this.#childStarts++;
    this.#log("compute-ready", {
      capabilities: started.hello.capabilities.length,
      python: started.hello.dependencySummary.python,
    });
    return started;
  }

  #drain(): void {
    if (this.#draining || this.#closed) return;
    this.#draining = true;
    void this.#drainLoop().finally(() => {
      this.#draining = false;
      if (!this.#closed && this.#queue.length > 0) {
        this.#drain();
      } else if (!this.#closed && !this.#inflight) {
        this.#scheduleIdle();
      }
    });
  }

  async #drainLoop(): Promise<void> {
    while (!this.#closed && this.#queue.length > 0) {
      const pending = this.#queue.shift();
      if (!pending) break;
      pending.queued = false;
      if (pending.settled) continue;
      if (this.#now() >= pending.deadline) {
        this.#settle(pending, this.#failure(pending, "timed_out", "deadline_exceeded"));
        continue;
      }
      if (pending.signal?.aborted) {
        this.#settle(pending, this.#failure(pending, "unavailable", "cancelled"));
        continue;
      }
      if (!safeGuard(pending.guard)) {
        this.#settle(pending, this.#failure(pending, "stale", "stale_generation"));
        continue;
      }
      const started = await this.#ensureWorker();
      if (!started.ok) {
        this.#settle(pending, this.#failure(pending, "unavailable", started.reason));
        continue;
      }
      const worker = this.#worker;
      if (!worker || !worker.ready) {
        this.#settle(pending, this.#failure(pending, "unavailable", "worker_unavailable"));
        continue;
      }
      if (!started.hello.capabilities.includes(pending.operation)) {
        this.#settle(pending, this.#failure(pending, "unavailable", "missing_capability"));
        continue;
      }
      if (this.#closed) {
        this.#settle(pending, this.#failure(pending, "unavailable", "shutting_down"));
        continue;
      }
      if (this.#now() >= pending.deadline) {
        this.#settle(pending, this.#failure(pending, "timed_out", "deadline_exceeded"));
        continue;
      }
      if (pending.signal?.aborted) {
        this.#settle(pending, this.#failure(pending, "unavailable", "cancelled"));
        continue;
      }
      if (!safeGuard(pending.guard)) {
        this.#settle(pending, this.#failure(pending, "stale", "stale_generation"));
        continue;
      }
      const remaining = pending.deadline - this.#now();
      const timeoutMs = Math.min(remaining, this.#taskTimeoutMs);
      const deadlineBound = remaining <= this.#taskTimeoutMs;
      if (pending.deadlineTimer) {
        clearTimeout(pending.deadlineTimer);
        pending.deadlineTimer = undefined;
      }
      this.#clearIdle();
      this.#inflight = pending;
      const request: TaskRequest = buildTaskRequest({
        requestId: pending.requestId,
        jobId: pending.jobId,
        operation: pending.operation,
        generation: pending.generation,
        expectedVersions: pending.expectedVersions,
        deadline: pending.deadline,
        payload: pending.payload,
      });
      const outcome = await worker.request(request, timeoutMs, pending.signal);
      this.#inflight = undefined;
      if (this.#closed && outcome.kind === "reply") {
        this.#settle(pending, this.#failure(pending, "unavailable", "shutting_down"));
        continue;
      }
      if (outcome.kind === "fault") {
        const reason: ComputeReason = outcome.reason === "task_timeout" && deadlineBound
          ? "deadline_exceeded"
          : outcome.reason;
        this.#settle(pending, this.#failure(pending, outcome.status, reason));
        if (this.#worker === worker && !worker.ready) {
          this.#worker = undefined;
          this.#hello = undefined;
          const exitReason: WorkerExitReason = reason === "cancelled"
            ? "cancelled"
            : reason === "task_timeout" || reason === "deadline_exceeded"
              ? "task_timeout"
              : reason === "shutting_down"
                ? "shutting_down"
                : "protocol_violation";
          this.#retire(worker, exitReason);
        }
        continue;
      }
      const reply = outcome.reply;
      if (reply.status !== "ok") {
        this.#settle(pending, this.#failure(pending, reply.status, reply.reason));
        continue;
      }
      if (this.#now() >= pending.deadline) {
        this.#settle(pending, this.#failure(pending, "timed_out", "deadline_exceeded"));
        if (this.#worker === worker) this.#worker = undefined;
        this.#retire(worker, "task_timeout");
        continue;
      }
      if (!safeGuard(pending.guard)) {
        this.#settle(pending, this.#failure(pending, "stale", "stale_generation"));
        continue;
      }
      const outputReason = validateOperationOutput(
        pending.operation,
        pending.payload as OperationInput[ComputeOperation],
        reply.payload,
      );
      if (outputReason !== null) {
        this.#diagnostics.rejectedReplies++;
        this.#diagnostics.lastFault = outputReason;
        this.#settle(pending, this.#failure(pending, "invalid", outputReason));
        if (this.#worker === worker) this.#worker = undefined;
        this.#retire(worker, "protocol_violation");
        continue;
      }
      const payload = reply.payload as OperationOutput[ComputeOperation];
      this.#settle(pending, {
        status: "ok",
        requestId: pending.requestId,
        jobId: pending.jobId,
        operation: pending.operation,
        generation: pending.generation,
        expectedVersions: pending.expectedVersions,
        payload,
        usedRoots: [...payload.used_roots],
      } as ComputeResult);
    }
  }
}
