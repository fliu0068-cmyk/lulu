// `lulu.compute.v1` wire framing and envelope checks (C06).
//
// UTF-8, one JSON frame per line, 256 KiB per frame including the newline.
// The worker never receives a command, module name, path, credential or
// recipient from task input: the host fixes the interpreter and entry point.
import {
  OPERATIONS, isComputeOperation, MAX_SAFE_INT, MAX_EPOCH_MS, MAX_VERSION_KEYS,
  type ComputeOperation,
} from "./operations.ts";
import { isComputeReason, type ComputeReason } from "./reasons.ts";

export const PROTOCOL = "lulu.compute.v1" as const;
export const PROTOCOL_MAJOR = 1;
export const MAX_FRAME_BYTES = 262_144;
export const HANDSHAKE_TIMEOUT_MS = 5_000;
export const TASK_TIMEOUT_MS = 2_000;
export const IDLE_EXIT_MS = 300_000;
export const MODULE_ID = "lulu.compute.worker";
export const MODULE_VERSION = "1.0.0";

export const HELLO_KEYS = [
  "protocol", "type", "protocol_major", "expected_capabilities", "expected_modules",
] as const;
const TASK_REQUEST_KEYS = [
  "protocol", "request_id", "job_id", "operation", "generation", "expected_versions", "deadline", "payload",
] as const;
const REPLY_ENVELOPE_KEYS = [
  "protocol", "request_id", "job_id", "operation", "generation", "expected_versions", "status",
] as const;
const HELLO_OK_KEYS = [
  "protocol", "type", "status", "protocol_major", "capabilities", "modules",
  "dependency_summary", "limits",
] as const;
const HELLO_FAILURE_KEYS = ["protocol", "type", "status", "reason"] as const;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

export class FrameTooLargeError extends Error {
  constructor() {
    super("compute frame too large");
    this.name = "FrameTooLargeError";
  }
}

export interface HelloRequestFrame {
  protocol: typeof PROTOCOL;
  type: "hello";
  protocol_major: number;
  expected_capabilities: ComputeOperation[];
  expected_modules: Record<string, string>;
}

export interface ComputeHelloInfo {
  protocolMajor: number;
  capabilities: ComputeOperation[];
  modules: Record<string, string>;
  dependencySummary: { python: string; stdlibOnly: boolean; modules: string[] };
  limits: { maxFrameBytes: number; taskTimeoutMs: number; idleExitMs: number };
}

export type HelloResult =
  | { ok: true; hello: ComputeHelloInfo }
  | { ok: false; reason: ComputeReason };

export interface TaskRequest {
  protocol: typeof PROTOCOL;
  request_id: string;
  job_id: string;
  operation: ComputeOperation;
  generation: number;
  expected_versions: Record<string, number>;
  deadline: number;
  payload: unknown;
}

export type TaskReply =
  | {
    protocol: string;
    request_id: string;
    job_id: string;
    operation: string;
    generation: number;
    expected_versions: Record<string, number>;
    status: "ok";
    payload: unknown;
  }
  | {
    protocol: string;
    request_id: string;
    job_id: string;
    operation: string;
    generation: number;
    expected_versions: Record<string, number>;
    status: "invalid" | "unavailable" | "timed_out";
    reason: ComputeReason;
  };

export type ReplyMatch =
  | { ok: true; reply: TaskReply }
  | { ok: false; reason: ComputeReason };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const own = Object.keys(value);
  if (own.length !== keys.length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) return false;
  }
  return true;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64 && ID_PATTERN.test(value);
}

function validVersions(value: unknown): value is Record<string, number> {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length > MAX_VERSION_KEYS) return false;
  for (const key of keys) {
    const version = value[key];
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(key)) return false;
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) return false;
  }
  return true;
}

function sameVersions(left: Record<string, number>, right: Record<string, number>): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

export function encodeFrame(frame: unknown, maxBytes: number = MAX_FRAME_BYTES): Buffer {
  const bytes = Buffer.from(JSON.stringify(frame) + "\n", "utf8");
  if (bytes.length > maxBytes) throw new FrameTooLargeError();
  return bytes;
}

export type DecodeResult = { ok: true; value: unknown } | { ok: false; reason: ComputeReason };

export function decodeFrameLine(line: Buffer | string): DecodeResult {
  let text: string;
  if (typeof line === "string") {
    text = line;
  } else {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(line);
    } catch {
      return { ok: false, reason: "invalid_frame" };
    }
  }
  try {
    const value: unknown = JSON.parse(text);
    if (!isRecord(value)) return { ok: false, reason: "invalid_frame" };
    return { ok: true, value };
  } catch {
    return { ok: false, reason: "invalid_frame" };
  }
}

export function buildHelloRequest(): HelloRequestFrame {
  return {
    protocol: PROTOCOL,
    type: "hello",
    protocol_major: PROTOCOL_MAJOR,
    expected_capabilities: [...OPERATIONS],
    expected_modules: { [MODULE_ID]: MODULE_VERSION },
  };
}

export function validateHelloResponse(value: unknown): HelloResult {
  if (!isRecord(value)) return { ok: false, reason: "invalid_frame" };
  if (value.protocol !== PROTOCOL) {
    return {
      ok: false,
      reason: typeof value.protocol === "string" && value.protocol.startsWith("lulu.compute.")
        ? "protocol_major_mismatch"
        : "protocol_mismatch",
    };
  }
  if (value.type !== "hello") return { ok: false, reason: "protocol_violation" };
  if (value.status === "invalid" || value.status === "unavailable") {
    if (!exactKeys(value, HELLO_FAILURE_KEYS)) return { ok: false, reason: "protocol_violation" };
    return { ok: false, reason: isComputeReason(value.reason) ? value.reason : "protocol_violation" };
  }
  if (value.status !== "ok") return { ok: false, reason: "protocol_violation" };
  if (!exactKeys(value, HELLO_OK_KEYS)) return { ok: false, reason: "protocol_violation" };
  if (value.protocol_major !== PROTOCOL_MAJOR) {
    return { ok: false, reason: "protocol_major_mismatch" };
  }
  if (!Array.isArray(value.capabilities)) return { ok: false, reason: "protocol_violation" };
  const capabilities: ComputeOperation[] = [];
  for (const capability of value.capabilities) {
    if (!isComputeOperation(capability) || capabilities.includes(capability)) {
      return { ok: false, reason: "protocol_violation" };
    }
    capabilities.push(capability);
  }
  if (!isRecord(value.modules)) return { ok: false, reason: "protocol_violation" };
  const modules: Record<string, string> = {};
  for (const [key, version] of Object.entries(value.modules)) {
    if (!validId(key) || typeof version !== "string" || version.length === 0 || version.length > 64) {
      return { ok: false, reason: "protocol_violation" };
    }
    modules[key] = version;
  }
  if (!isRecord(value.dependency_summary)) return { ok: false, reason: "protocol_violation" };
  const summaryKeys = Object.keys(value.dependency_summary);
  if (summaryKeys.length !== 3 || !summaryKeys.every((key) => ["python", "stdlib_only", "modules"].includes(key))) {
    return { ok: false, reason: "protocol_violation" };
  }
  const python = value.dependency_summary.python;
  const stdlibOnly = value.dependency_summary.stdlib_only;
  const moduleList = value.dependency_summary.modules;
  if (typeof python !== "string" || python.length === 0 || python.length > 32 || typeof stdlibOnly !== "boolean") {
    return { ok: false, reason: "protocol_violation" };
  }
  if (!Array.isArray(moduleList) || moduleList.length > 64 || !moduleList.every((name) => typeof name === "string" && name.length <= 64)) {
    return { ok: false, reason: "protocol_violation" };
  }
  if (!isRecord(value.limits)) return { ok: false, reason: "protocol_violation" };
  const limitKeys = Object.keys(value.limits);
  if (limitKeys.length !== 3 || !limitKeys.every((key) => ["max_frame_bytes", "task_timeout_ms", "idle_exit_ms"].includes(key))) {
    return { ok: false, reason: "protocol_violation" };
  }
  const maxFrameBytes = value.limits.max_frame_bytes;
  const taskTimeoutMs = value.limits.task_timeout_ms;
  const idleExitMs = value.limits.idle_exit_ms;
  if (typeof maxFrameBytes !== "number" || !Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1 || maxFrameBytes > MAX_FRAME_BYTES) {
    return { ok: false, reason: "protocol_violation" };
  }
  if (typeof taskTimeoutMs !== "number" || !Number.isSafeInteger(taskTimeoutMs) || taskTimeoutMs < 1) {
    return { ok: false, reason: "protocol_violation" };
  }
  if (typeof idleExitMs !== "number" || !Number.isSafeInteger(idleExitMs) || idleExitMs < 1) {
    return { ok: false, reason: "protocol_violation" };
  }
  return {
    ok: true,
    hello: {
      protocolMajor: PROTOCOL_MAJOR,
      capabilities,
      modules,
      dependencySummary: { python, stdlibOnly, modules: moduleList as string[] },
      limits: { maxFrameBytes, taskTimeoutMs, idleExitMs },
    },
  };
}

export interface TaskRequestInput {
  requestId: string;
  jobId: string;
  operation: ComputeOperation;
  generation: number;
  expectedVersions: Record<string, number>;
  deadline: number;
  payload: unknown;
}

export function buildTaskRequest(input: TaskRequestInput): TaskRequest {
  return {
    protocol: PROTOCOL,
    request_id: input.requestId,
    job_id: input.jobId,
    operation: input.operation,
    generation: input.generation,
    expected_versions: { ...input.expectedVersions },
    deadline: input.deadline,
    payload: input.payload,
  };
}

/** Validate the envelope fields a caller may supply before a request is sent. */
export function validateRequestInput(input: {
  jobId: unknown;
  operation: unknown;
  generation: unknown;
  expectedVersions: unknown;
  deadline: unknown;
}): ComputeReason | null {
  if (!validId(input.jobId)) return "invalid_value";
  if (!isComputeOperation(input.operation)) return "unknown_operation";
  if (typeof input.generation !== "number" || !Number.isSafeInteger(input.generation) || input.generation < 0) {
    return "invalid_value";
  }
  if (!validVersions(input.expectedVersions)) return "invalid_value";
  if (
    typeof input.deadline !== "number" || !Number.isSafeInteger(input.deadline)
    || input.deadline < 0 || input.deadline > MAX_EPOCH_MS
  ) {
    return "invalid_value";
  }
  return null;
}

function parseReplyEnvelope(value: unknown): { ok: true; reply: TaskReply } | { ok: false; reason: ComputeReason } {
  if (!isRecord(value)) return { ok: false, reason: "invalid_frame" };
  if (value.protocol !== PROTOCOL) {
    return {
      ok: false,
      reason: typeof value.protocol === "string" && value.protocol.startsWith("lulu.compute.")
        ? "protocol_major_mismatch"
        : "protocol_mismatch",
    };
  }
  const status = value.status;
  if (status !== "ok" && status !== "invalid" && status !== "unavailable" && status !== "timed_out") {
    return { ok: false, reason: "protocol_violation" };
  }
  const keys = status === "ok" ? [...REPLY_ENVELOPE_KEYS, "payload"] : [...REPLY_ENVELOPE_KEYS, "reason"];
  if (!exactKeys(value, keys)) return { ok: false, reason: "protocol_violation" };
  if (!validId(value.request_id) || !validId(value.job_id)) return { ok: false, reason: "protocol_violation" };
  if (typeof value.operation !== "string" || value.operation.length === 0 || value.operation.length > 64) {
    return { ok: false, reason: "protocol_violation" };
  }
  if (typeof value.generation !== "number" || !Number.isSafeInteger(value.generation) || value.generation < 0) {
    return { ok: false, reason: "protocol_violation" };
  }
  if (!validVersions(value.expected_versions)) return { ok: false, reason: "protocol_violation" };
  if (status === "ok") {
    return {
      ok: true,
      reply: {
        protocol: PROTOCOL,
        request_id: value.request_id,
        job_id: value.job_id,
        operation: value.operation,
        generation: value.generation,
        expected_versions: value.expected_versions as Record<string, number>,
        status: "ok",
        payload: value.payload,
      },
    };
  }
  if (!isComputeReason(value.reason)) return { ok: false, reason: "protocol_violation" };
  return {
    ok: true,
    reply: {
      protocol: PROTOCOL,
      request_id: value.request_id,
      job_id: value.job_id,
      operation: value.operation,
      generation: value.generation,
      expected_versions: value.expected_versions as Record<string, number>,
      status,
      reason: value.reason,
    },
  };
}

/** Match one reply against the one request that is currently in flight. */
export function matchTaskReply(value: unknown, request: TaskRequest): ReplyMatch {
  const parsed = parseReplyEnvelope(value);
  if (!parsed.ok) return parsed;
  const reply = parsed.reply;
  if (reply.request_id !== request.request_id) return { ok: false, reason: "wrong_request_id" };
  if (reply.job_id !== request.job_id) return { ok: false, reason: "wrong_job_id" };
  if (reply.operation !== request.operation) return { ok: false, reason: "wrong_operation" };
  if (reply.generation !== request.generation) return { ok: false, reason: "stale_generation" };
  if (!sameVersions(reply.expected_versions, request.expected_versions)) {
    return { ok: false, reason: "versions_mismatch" };
  }
  return { ok: true, reply };
}

export function errorFrameReason(value: unknown): ComputeReason | null {
  if (!isRecord(value) || value.type !== "error" || value.status !== "invalid") return null;
  if (!exactKeys(value, ["protocol", "type", "status", "reason"])) return null;
  if (value.protocol !== PROTOCOL) return null;
  return isComputeReason(value.reason) ? value.reason : "protocol_violation";
}

export function isTaskRequest(value: unknown): value is TaskRequest {
  return isRecord(value)
    && exactKeys(value, TASK_REQUEST_KEYS)
    && value.protocol === PROTOCOL
    && validId(value.request_id)
    && validId(value.job_id)
    && isComputeOperation(value.operation)
    && typeof value.generation === "number"
    && Number.isSafeInteger(value.generation)
    && value.generation >= 0
    && value.generation <= MAX_SAFE_INT
    && validVersions(value.expected_versions)
    && typeof value.deadline === "number"
    && Number.isSafeInteger(value.deadline)
    && value.deadline >= 0
    && value.deadline <= MAX_EPOCH_MS;
}
