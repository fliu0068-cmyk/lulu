// Stable reason codes shared by the TypeScript host and the Python worker.
// A failure never carries exception text, input text or a provider message.

export const COMPUTE_REASONS = [
  // negotiation
  "protocol_major_mismatch",
  "protocol_mismatch",
  "missing_capability",
  "module_version_mismatch",
  "manifest_invalid",
  "worker_checksum_mismatch",
  "interpreter_unavailable",
  "interpreter_version_mismatch",
  "spawn_failed",
  "handshake_timeout",
  "hello_required",
  "hello_already_done",
  // frames and payloads
  "frame_too_large",
  "invalid_frame",
  "unknown_operation",
  "unknown_field",
  "missing_field",
  "invalid_type",
  "invalid_value",
  "limit_exceeded",
  "unknown_reference",
  "duplicate_request",
  "invalid_payload",
  "invalid_output",
  "used_roots_invalid",
  "output_too_large",
  // matching and freshness
  "wrong_request_id",
  "wrong_job_id",
  "wrong_operation",
  "versions_mismatch",
  "stale_generation",
  "duplicate_reply",
  "unexpected_reply",
  "protocol_violation",
  // lifecycle
  "task_timeout",
  "deadline_exceeded",
  "cancelled",
  "closed",
  "shutting_down",
  "queue_full",
  "busy",
  "child_exit",
  "idle_exit",
  // worker declared
  "internal_error",
  "worker_unavailable",
] as const;

export type ComputeReason = (typeof COMPUTE_REASONS)[number];

const REASON_SET: ReadonlySet<string> = new Set(COMPUTE_REASONS);

export function isComputeReason(value: unknown): value is ComputeReason {
  return typeof value === "string" && REASON_SET.has(value);
}
