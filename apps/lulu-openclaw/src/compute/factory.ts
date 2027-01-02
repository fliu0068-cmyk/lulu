// W05 service-level compute runtime assembly.
//
// The factory resolves the pinned manifest/checksum and the pinned CPython
// 3.12.16 interpreter *before* constructing the managed `ComputeClient`. When
// the runtime is unavailable it never spawns a child: it records a stable
// reason and optionally degrades to the clean-room TypeScript fallback that
// the caller explicitly opted into. There is no automatic model, network,
// delivery or compute retry here.
//
// Callers still own the final write decision: `guard`/versions, W03 controls
// and the transaction re-check remain mandatory, exactly as for `ComputeClient`.
import {
  ComputeClient,
  type ComputeClientOptions,
  type ComputeDiagnostics,
  type ComputeHealth,
  type ComputeStartResult,
} from "./client.ts";
import { fallbackCompute } from "./fallback.ts";
import {
  OPERATIONS,
  validateOperationPayload,
  type ComputeOperation,
  type OperationInput,
  type OperationOutput,
} from "./operations.ts";
import { validateRequestInput, type ComputeHelloInfo } from "./protocol.ts";
import type { ComputeReason } from "./reasons.ts";
import {
  defaultBaseDir,
  loadComputeBundle,
  resolveInterpreter,
  type BundleResult,
  type ComputeBundle,
  type InterpreterResolution,
} from "./runtime.ts";

export type ComputeFallbackMode = "never" | "unavailable";

/**
 * Managed-runtime unavailability reasons for which the pure TS fallback is
 * allowed when the caller opts in with `fallback: "unavailable"`.
 *
 * Deliberately excluded: `invalid`, `stale` and `timed_out` results are never
 * masked by the fallback, and neither are caller cancellation (`cancelled`),
 * shutdown (`closed`, `shutting_down`) or capacity pressure (`queue_full`).
 */
export const COMPUTE_FALLBACK_REASONS: readonly ComputeReason[] = Object.freeze([
  "interpreter_unavailable",
  "interpreter_version_mismatch",
  "manifest_invalid",
  "worker_checksum_mismatch",
  "spawn_failed",
  "handshake_timeout",
  "protocol_major_mismatch",
  "protocol_mismatch",
  "module_version_mismatch",
  "missing_capability",
  "worker_unavailable",
  "child_exit",
  "internal_error",
  "busy",
] as const);

const FALLBACK_REASON_SET: ReadonlySet<string> = new Set(COMPUTE_FALLBACK_REASONS);

export type ComputeRuntimeState = "uninitialized" | "starting" | "ready" | "unavailable" | "closed";
export type ComputeAdviceSource = "managed" | "fallback" | "none";

export interface ComputeRuntimeOptions {
  /** Interpreter override. An explicit value is authoritative and never substituted. */
  readonly python?: string;
  /** Base directory for private per-child working directories (default os.tmpdir()). */
  readonly directory?: string;
  readonly idleMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly taskTimeoutMs?: number;
  readonly maxQueue?: number;
  readonly now?: () => number;
  /** Stable event names and numeric/enumerated fields only; never input text. */
  readonly log?: (event: string, fields?: Readonly<Record<string, string | number | boolean>>) => void;
  /** Caller opt-in. `"never"` (default) fails closed when managed compute is unavailable. */
  readonly fallback?: ComputeFallbackMode;
  /** Operations for which fallback is allowed; defaults to all five. */
  readonly fallbackOperations?: readonly ComputeOperation[];
  /** @internal Test seam: replace manifest/checksum verification. */
  readonly verifyBundle?: () => BundleResult;
  /** @internal Test seam: replace interpreter resolution. */
  readonly resolve?: (override?: string) => Promise<InterpreterResolution>;
  /** @internal Test seam: wrap construction of the managed client. */
  readonly clientFor?: (options: ComputeClientOptions) => ComputeClient;
}

export interface ComputeRuntimeStart {
  readonly ok: boolean;
  readonly state: "ready" | "unavailable" | "closed";
  readonly reason: ComputeReason | null;
  readonly capabilities: readonly ComputeOperation[];
  readonly missing: readonly ComputeOperation[];
  readonly fallback: ComputeFallbackMode;
  readonly fallbackOperations: readonly ComputeOperation[];
  readonly hello?: ComputeHelloInfo;
}

export interface ComputeRuntimeHealth {
  readonly state: ComputeRuntimeState;
  /** True only while the managed child is negotiated and ready right now. */
  readonly managedAvailable: boolean;
  readonly fallback: ComputeFallbackMode;
  readonly capabilities: readonly ComputeOperation[];
  readonly missing: readonly ComputeOperation[];
  readonly lastReason: ComputeReason | null;
  readonly lastSource: ComputeAdviceSource | null;
  readonly client: ComputeHealth | null;
}

export interface ComputeRuntimeBootstrapDiagnostics {
  readonly bundle: "ok" | "not_checked" | ComputeReason;
  readonly interpreter: "ok" | "not_checked" | ComputeReason;
  readonly interpreterVersion: string | null;
  readonly interpreterFound: string | null;
  readonly manifestVersion: number | null;
  readonly protocol: string | null;
  readonly workerSha256: string | null;
}

export interface ComputeRuntimeDiagnostics {
  readonly state: ComputeRuntimeState;
  readonly fallback: ComputeFallbackMode;
  readonly fallbackOperations: readonly ComputeOperation[];
  readonly capabilities: readonly ComputeOperation[];
  readonly missing: readonly ComputeOperation[];
  readonly lastReason: ComputeReason | null;
  readonly lastSource: ComputeAdviceSource | null;
  readonly requests: number;
  readonly managedRequests: number;
  readonly managedOk: number;
  readonly fallbackUsed: number;
  readonly unavailable: number;
  readonly invalid: number;
  readonly timedOut: number;
  readonly stale: number;
  readonly bootstrap: ComputeRuntimeBootstrapDiagnostics;
  readonly client: ComputeDiagnostics | null;
}

/** One bounded request to the host compute port (all five C06 operations). */
export interface HostComputeRequest {
  readonly operation: ComputeOperation;
  readonly jobId: string;
  readonly generation: number;
  readonly expectedVersions: Readonly<Record<string, string | number>>;
  /** Absolute host wall-clock deadline. Defaults to `now() + taskTimeoutMs`. */
  readonly deadline?: number;
  readonly payload: unknown;
  /** Scope/generation re-check; called before sending and again on the reply. */
  readonly guard?: () => boolean;
  readonly signal?: AbortSignal;
}

/**
 * Advice returned by the host port. The shape is structurally compatible with
 * the core `ResearchComputePort` and `ReflectionComputePort` advice objects;
 * `source` and `managedReason` are extra diagnostics for the caller.
 */
export interface HostComputeAdvice {
  readonly status: "ok" | "invalid" | "unavailable" | "timed_out" | "stale";
  readonly operation: ComputeOperation;
  readonly jobId: string;
  readonly generation: number;
  readonly requestId: string | null;
  readonly expectedVersions: Readonly<Record<string, number>>;
  readonly payload?: unknown;
  readonly usedRoots?: readonly string[];
  readonly reason?: ComputeReason;
  readonly source: ComputeAdviceSource;
  /** Set when `source` is `"fallback"`: the managed result reason it replaced. */
  readonly managedReason?: ComputeReason;
}

export interface HostComputePort {
  available(operation: ComputeOperation): boolean;
  submit(input: HostComputeRequest): Promise<HostComputeAdvice>;
}

interface AdviceBase {
  readonly operation: ComputeOperation;
  readonly jobId: string;
  readonly generation: number;
  readonly requestId: string | null;
  readonly expectedVersions: Record<string, number>;
}

function echoVersions(value: unknown): Record<string, number> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const out: Record<string, number> = {};
  for (const [key, version] of Object.entries(value)) {
    if (typeof version === "number" && Number.isFinite(version)) out[key] = version;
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
    throw new TypeError(`Invalid compute runtime option: ${name}`);
  }
  return resolved;
}

function fallbackOperationsOf(value: readonly ComputeOperation[] | undefined): ComputeOperation[] {
  if (value === undefined) return [...OPERATIONS];
  const out: ComputeOperation[] = [];
  for (const operation of value) {
    if (!OPERATIONS.includes(operation)) throw new TypeError("Invalid compute runtime fallback operation");
    if (!out.includes(operation)) out.push(operation);
  }
  return out;
}

export class ComputeRuntime {
  readonly port: HostComputePort;
  readonly #python: string | undefined;
  readonly #directory: string;
  readonly #idleMs: number;
  readonly #handshakeTimeoutMs: number;
  readonly #taskTimeoutMs: number;
  readonly #maxQueue: number;
  readonly #now: () => number;
  readonly #log: (event: string, fields?: Readonly<Record<string, string | number | boolean>>) => void;
  readonly #fallback: ComputeFallbackMode;
  readonly #fallbackOperations: ReadonlySet<ComputeOperation>;
  readonly #verifyBundle: () => BundleResult;
  readonly #resolve: (override?: string) => Promise<InterpreterResolution>;
  readonly #clientFor: (options: ComputeClientOptions) => ComputeClient;
  #client: ComputeClient | undefined;
  #state: ComputeRuntimeState = "uninitialized";
  #starting: Promise<ComputeRuntimeStart> | undefined;
  #lastReason: ComputeReason | null = null;
  #lastSource: ComputeAdviceSource | null = null;
  #bundle: "ok" | "not_checked" | ComputeReason = "not_checked";
  #interpreter: "ok" | "not_checked" | ComputeReason = "not_checked";
  #interpreterVersion: string | null = null;
  #interpreterFound: string | null = null;
  #manifestVersion: number | null = null;
  #protocol: string | null = null;
  #workerSha256: string | null = null;
  #capabilities: ComputeOperation[] = [];
  #missing: ComputeOperation[] = [...OPERATIONS];
  #requestSeq = 0;
  #requests = 0;
  #managedRequests = 0;
  #managedOk = 0;
  #fallbackUsed = 0;
  #unavailable = 0;
  #invalid = 0;
  #timedOut = 0;
  #stale = 0;

  constructor(options: ComputeRuntimeOptions = {}) {
    const fallback = options.fallback ?? "never";
    if (fallback !== "never" && fallback !== "unavailable") {
      throw new TypeError("Invalid compute runtime option: fallback");
    }
    const ops = fallbackOperationsOf(options.fallbackOperations);
    this.#python = options.python;
    this.#directory = options.directory ?? defaultBaseDir();
    this.#idleMs = positiveInteger(options.idleMs, 300_000, "idleMs");
    this.#handshakeTimeoutMs = positiveInteger(options.handshakeTimeoutMs, 5_000, "handshakeTimeoutMs");
    this.#taskTimeoutMs = positiveInteger(options.taskTimeoutMs, 2_000, "taskTimeoutMs");
    this.#maxQueue = positiveInteger(options.maxQueue, 8, "maxQueue", 1024);
    this.#now = options.now ?? (() => Date.now());
    this.#log = options.log ?? (() => {});
    this.#fallback = fallback;
    this.#fallbackOperations = new Set(ops);
    this.#verifyBundle = options.verifyBundle ?? loadComputeBundle;
    this.#resolve = options.resolve ?? resolveInterpreter;
    this.#clientFor = options.clientFor ?? ((clientOptions) => new ComputeClient(clientOptions));
    this.port = {
      available: (operation) => this.available(operation),
      submit: (input) => this.submit(input),
    };
  }

  /** Verify the bundle and interpreter, then spawn/hello only if both pass. Idempotent; explicitly retryable. */
  async start(): Promise<ComputeRuntimeStart> {
    if (this.#state === "closed") return this.#status(false, "closed");
    if (this.#state === "ready" && this.#client) return this.#status(true, null);
    if (this.#starting) return this.#starting;
    const starting = this.#startInternal().finally(() => {
      if (this.#starting === starting) this.#starting = undefined;
    });
    this.#starting = starting;
    return starting;
  }

  /** Whether `submit` can produce a result for this operation (managed capability or opted-in fallback). */
  available(operation: ComputeOperation): boolean {
    if (this.#state === "closed") return false;
    if (this.#fallback === "unavailable" && this.#fallbackOperations.has(operation)) return true;
    return this.#capabilities.includes(operation);
  }

  health(): ComputeRuntimeHealth {
    const client = this.#client?.health() ?? null;
    return {
      state: this.#state,
      managedAvailable: client?.state === "ready",
      fallback: this.#fallback,
      capabilities: [...this.#capabilities],
      missing: [...this.#missing],
      lastReason: this.#lastReason,
      lastSource: this.#lastSource,
      client,
    };
  }

  diagnostics(): ComputeRuntimeDiagnostics {
    return {
      state: this.#state,
      fallback: this.#fallback,
      fallbackOperations: [...this.#fallbackOperations],
      capabilities: [...this.#capabilities],
      missing: [...this.#missing],
      lastReason: this.#lastReason,
      lastSource: this.#lastSource,
      requests: this.#requests,
      managedRequests: this.#managedRequests,
      managedOk: this.#managedOk,
      fallbackUsed: this.#fallbackUsed,
      unavailable: this.#unavailable,
      invalid: this.#invalid,
      timedOut: this.#timedOut,
      stale: this.#stale,
      bootstrap: {
        bundle: this.#bundle,
        interpreter: this.#interpreter,
        interpreterVersion: this.#interpreterVersion,
        interpreterFound: this.#interpreterFound,
        manifestVersion: this.#manifestVersion,
        protocol: this.#protocol,
        workerSha256: this.#workerSha256,
      },
      client: this.#client?.diagnostics() ?? null,
    };
  }

  /**
   * Submit one bounded request. Never rejects for interpreter, protocol,
   * timeout, cancellation or child failures; those are structured results.
   */
  async submit(request: HostComputeRequest): Promise<HostComputeAdvice> {
    this.#requests++;
    const operation = request.operation;
    const base: AdviceBase = {
      operation,
      jobId: typeof request.jobId === "string" ? request.jobId : "",
      generation: typeof request.generation === "number" ? request.generation : 0,
      requestId: null,
      expectedVersions: echoVersions(request.expectedVersions),
    };
    const deadline = typeof request.deadline === "number"
      ? request.deadline
      : this.#now() + this.#taskTimeoutMs;
    if (this.#state === "closed") return this.#failure(base, "unavailable", "closed", "none");
    const envelopeReason = validateRequestInput({
      jobId: request.jobId, operation, generation: request.generation,
      expectedVersions: request.expectedVersions, deadline,
    });
    if (envelopeReason !== null) return this.#failure(base, "invalid", envelopeReason, "none");
    const payloadReason = validateOperationPayload(operation, request.payload);
    if (payloadReason !== null) return this.#failure(base, "invalid", payloadReason, "none");
    if (request.signal?.aborted) return this.#failure(base, "unavailable", "cancelled", "none");
    if (!safeGuard(request.guard)) return this.#failure(base, "stale", "stale_generation", "none");
    if (this.#state === "starting" && this.#starting) {
      await this.#starting;
      if (request.signal?.aborted) return this.#failure(base, "unavailable", "cancelled", "none");
      if (this.#now() >= deadline) return this.#failure(base, "timed_out", "deadline_exceeded", "none");
      if (this.#isClosed()) return this.#failure(base, "unavailable", "closed", "none");
    }
    if (this.#state === "ready" && this.#client) {
      this.#managedRequests++;
      const result = await this.#client.submit({
        jobId: request.jobId,
        operation,
        generation: request.generation,
        expectedVersions: request.expectedVersions as Readonly<Record<string, number>>,
        deadline,
        payload: request.payload as OperationInput[ComputeOperation],
        ...(request.guard ? { guard: request.guard } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      });
      if (result.status === "ok") {
        this.#managedOk++;
        this.#lastSource = "managed";
        this.#lastReason = null;
        return {
          ...base,
          requestId: result.requestId,
          status: "ok",
          payload: result.payload,
          usedRoots: [...result.usedRoots],
          source: "managed",
        };
      }
      if (result.status === "unavailable") {
        return this.#degrade(base, result.reason, result.requestId, request, deadline);
      }
      this.#noteFailure(result.status);
      this.#lastSource = "managed";
      this.#lastReason = result.reason;
      return { ...base, requestId: result.requestId, status: result.status, reason: result.reason, source: "managed" };
    }
    // No managed client: either bootstrap preflight failed or start() failed.
    const reason: ComputeReason = this.#state === "uninitialized" ? "worker_unavailable" : (this.#lastReason ?? "worker_unavailable");
    return this.#degrade(base, reason, this.#nextRequestId(), request, deadline);
  }

  /** Stop accepting work, reject pending requests and reap the managed child. Idempotent. */
  async close(): Promise<void> {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.#capabilities = [];
    this.#missing = [...OPERATIONS];
    const starting = this.#starting;
    if (starting) {
      try {
        await starting;
      } catch {
        // start() reports failures as results; nothing to propagate here.
      }
    }
    const client = this.#client;
    this.#client = undefined;
    if (client) await client.close().catch(() => {});
    this.#log("compute-runtime-closed", {
      requests: this.#requests, managed: this.#managedRequests, fallback: this.#fallbackUsed,
    });
  }

  async #startInternal(): Promise<ComputeRuntimeStart> {
    this.#state = "starting";
    await this.#disposeClient();
    const preflight = await this.#preflight();
    if (this.#isClosed()) return this.#status(false, "closed");
    if (!preflight.ok) {
      this.#state = "unavailable";
      this.#capabilities = [];
      this.#missing = [...OPERATIONS];
      this.#lastReason = preflight.reason;
      this.#lastSource = null;
      this.#log("compute-runtime-unavailable", { stage: 1, reason: preflight.reason });
      return this.#status(false, preflight.reason);
    }
    let client: ComputeClient;
    try {
      client = this.#clientFor({
        python: preflight.interpreter,
        directory: this.#directory,
        idleMs: this.#idleMs,
        handshakeTimeoutMs: this.#handshakeTimeoutMs,
        taskTimeoutMs: this.#taskTimeoutMs,
        maxQueue: this.#maxQueue,
        now: this.#now,
        log: this.#log,
      });
    } catch {
      this.#state = "unavailable";
      this.#capabilities = [];
      this.#missing = [...OPERATIONS];
      this.#lastReason = "spawn_failed";
      this.#lastSource = null;
      this.#log("compute-runtime-unavailable", { stage: 2, reason: "spawn_failed" });
      return this.#status(false, "spawn_failed");
    }
    this.#client = client;
    let started: ComputeStartResult;
    try {
      started = await client.start();
    } catch {
      started = { ok: false, reason: "spawn_failed" };
    }
    if (this.#isClosed()) {
      await this.#disposeClient();
      return this.#status(false, "closed");
    }
    if (!started.ok) {
      const reason = started.reason ?? "worker_unavailable";
      this.#state = "unavailable";
      this.#capabilities = [];
      this.#missing = [...OPERATIONS];
      this.#lastReason = reason;
      this.#lastSource = null;
      await this.#disposeClient();
      this.#log("compute-runtime-unavailable", { stage: 2, reason });
      return this.#status(false, reason);
    }
    this.#state = "ready";
    this.#lastReason = null;
    this.#lastSource = null;
    this.#capabilities = [...(started.capabilities ?? started.hello?.capabilities ?? [])];
    this.#missing = [...(started.missing ?? OPERATIONS.filter((operation) => !this.#capabilities.includes(operation)))];
    this.#log("compute-runtime-ready", {
      capabilities: this.#capabilities.length,
      fallback: this.#fallback === "unavailable" ? 1 : 0,
    });
    return this.#status(true, null, started.hello);
  }

  async #preflight(): Promise<{ ok: true; interpreter: string } | { ok: false; reason: ComputeReason }> {
    this.#bundle = "not_checked";
    this.#interpreter = "not_checked";
    this.#interpreterVersion = null;
    this.#interpreterFound = null;
    this.#manifestVersion = null;
    this.#protocol = null;
    this.#workerSha256 = null;
    let bundle: BundleResult;
    try {
      bundle = this.#verifyBundle();
    } catch {
      bundle = { ok: false, reason: "manifest_invalid" };
    }
    if (!bundle.ok) {
      this.#bundle = bundle.reason;
      return { ok: false, reason: bundle.reason };
    }
    this.#bundle = "ok";
    const manifest: ComputeBundle["manifest"] = bundle.bundle.manifest;
    this.#manifestVersion = manifest.manifestVersion;
    this.#protocol = manifest.protocol;
    this.#workerSha256 = manifest.checksums[manifest.entry] ?? null;
    let resolved: InterpreterResolution;
    try {
      resolved = await this.#resolve(this.#python);
    } catch {
      resolved = { ok: false, reason: "interpreter_unavailable", found: null };
    }
    if (!resolved.ok) {
      this.#interpreter = resolved.reason;
      this.#interpreterFound = resolved.found;
      return { ok: false, reason: resolved.reason };
    }
    this.#interpreter = "ok";
    this.#interpreterVersion = resolved.version;
    return { ok: true, interpreter: resolved.executable };
  }

  #status(ok: boolean, reason: ComputeReason | null, hello?: ComputeHelloInfo): ComputeRuntimeStart {
    return {
      ok,
      state: this.#state === "ready" ? "ready" : this.#state === "closed" ? "closed" : "unavailable",
      reason,
      capabilities: [...this.#capabilities],
      missing: [...this.#missing],
      fallback: this.#fallback,
      fallbackOperations: [...this.#fallbackOperations],
      ...(hello ? { hello } : {}),
    };
  }

  #isClosed(): boolean {
    return this.#state === "closed";
  }

  #nextRequestId(): string {
    this.#requestSeq += 1;
    return `runtime-${this.#requestSeq}`;
  }

  #failure(base: AdviceBase, status: "invalid" | "unavailable" | "timed_out" | "stale", reason: ComputeReason, source: ComputeAdviceSource): HostComputeAdvice {
    this.#noteFailure(status);
    if (source !== "none") this.#lastSource = source;
    this.#lastReason = reason;
    return { ...base, requestId: base.requestId ?? this.#nextRequestId(), status, reason, source };
  }

  #noteFailure(status: "invalid" | "unavailable" | "timed_out" | "stale"): void {
    if (status === "invalid") this.#invalid++;
    else if (status === "unavailable") this.#unavailable++;
    else if (status === "timed_out") this.#timedOut++;
    else this.#stale++;
  }

  /** Managed runtime unavailable: degrade only when the caller opted in and the reason allows it. */
  #degrade(base: AdviceBase, reason: ComputeReason, requestId: string, request: HostComputeRequest, deadline: number): HostComputeAdvice {
    const requestWithId = { ...base, requestId };
    if (this.#fallback !== "unavailable" || !FALLBACK_REASON_SET.has(reason)
      || !this.#fallbackOperations.has(base.operation)) {
      this.#unavailable++;
      this.#lastSource = "managed";
      this.#lastReason = reason;
      return { ...requestWithId, status: "unavailable", reason, source: "managed" };
    }
    // Only the fallback branch is gated here: a managed cancellation keeps
    // the "managed" result source returned by the runtime client above.
    if (request.signal?.aborted) return this.#failure(base, "unavailable", "cancelled", "none");
    if (this.#now() >= deadline) return this.#failure(base, "timed_out", "deadline_exceeded", "none");
    if (!safeGuard(request.guard)) {
      this.#stale++;
      this.#lastSource = "none";
      this.#lastReason = "stale_generation";
      return { ...requestWithId, status: "stale", reason: "stale_generation", source: "none", managedReason: reason };
    }
    const fallback = fallbackCompute(base.operation, request.payload);
    if (!safeGuard(request.guard)) {
      this.#stale++;
      this.#lastSource = "none";
      this.#lastReason = "stale_generation";
      return { ...requestWithId, status: "stale", reason: "stale_generation", source: "none", managedReason: reason };
    }
    if (!fallback.ok) {
      this.#invalid++;
      this.#lastSource = "fallback";
      this.#lastReason = fallback.reason;
      return { ...requestWithId, status: "invalid", reason: fallback.reason, source: "fallback", managedReason: reason };
    }
    this.#fallbackUsed++;
    this.#lastSource = "fallback";
    this.#lastReason = reason;
    this.#log("compute-runtime-fallback", { operation: base.operation, reason });
    return {
      ...requestWithId,
      status: "ok",
      payload: fallback.payload as OperationOutput[ComputeOperation],
      usedRoots: [...fallback.payload.used_roots],
      source: "fallback",
      managedReason: reason,
    };
  }

  async #disposeClient(): Promise<void> {
    const client = this.#client;
    this.#client = undefined;
    if (client) await client.close().catch(() => {});
  }
}

/**
 * Service-level bootstrap. Resolves the pinned bundle/checksum and CPython
 * 3.12.16, starts the managed client only when both pass, and returns the
 * runtime even when unavailable (never rejects for missing/broken Python).
 * The caller passes `runtime.port` to W08/W09 or its own consumer, and must
 * `await runtime.close()` during host shutdown.
 */
export async function createComputeRuntime(options: ComputeRuntimeOptions = {}): Promise<ComputeRuntime> {
  const runtime = new ComputeRuntime(options);
  await runtime.start();
  return runtime;
}
