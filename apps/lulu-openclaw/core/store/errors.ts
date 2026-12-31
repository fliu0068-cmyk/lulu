export type StorageFailure =
  "missing" | "unavailable" | "corrupt" | "identity" | "invalid" | "conflict";

/**
 * A storage failure is a local capability failure, not a verdict on the
 * owner's request. Callers keep the host's original input and close the
 * optional path; they must not create a replacement store or drop a hold.
 */
export class StorageError extends Error {
  readonly kind: StorageFailure;
  readonly sqliteCode: number | null;

  constructor(kind: StorageFailure, message: string, sqliteCode: number | null = null) {
    super(message);
    this.name = "StorageError";
    this.kind = kind;
    this.sqliteCode = sqliteCode;
  }
}

export function toStorageError(error: unknown): StorageError {
  if (error instanceof StorageError) return error;
  const candidate = error as { errcode?: unknown; code?: unknown; message?: unknown } | null;
  const code = typeof candidate?.errcode === "number" ? candidate.errcode : null;
  const detail = typeof candidate?.message === "string" ? candidate.message.slice(0, 160) : "";
  if (code === 11 || code === 26 || code === 24) {
    return new StorageError("corrupt", "Layer store is corrupt" + (detail ? `: ${detail}` : ""), code);
  }
  if (code === 19) return new StorageError("conflict", "Layer store constraint conflict" + (detail ? `: ${detail}` : ""), code);
  if (code === 5 || code === 6 || code === 7 || code === 8 || code === 10 || code === 13 || code === 14) {
    return new StorageError("unavailable", "Layer store is unavailable" + (detail ? `: ${detail}` : ""), code);
  }
  return new StorageError("unavailable", "Layer store operation failed" + (detail ? `: ${detail}` : ""), code);
}
