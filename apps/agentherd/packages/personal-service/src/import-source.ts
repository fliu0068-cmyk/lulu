import { digest, requireId } from "./artifact-storage.ts";
import { normalize, original, type SourceRecord, sourceKey } from "./import-types.ts";

export interface Input {
  row: SourceRecord;
  proof: string;
  key: string;
  bytes?: Uint8Array;
}

export function sourceInput(owner: string, profile: string, raw: SourceRecord): Input {
  const row = normalize(raw);
  const key = sourceKey(owner, profile, row);
  return {
    row,
    key,
    proof: digest(JSON.stringify(row)),
    bytes: row.deleted ? undefined : raw.bytes,
  };
}

/** Resuming the same original can supply a longer, matching prefix. */
export function sameInput(prior: Input, next: Input): boolean {
  if (prior.proof !== next.proof) return false;
  const a = prior.bytes;
  const b = next.bytes;
  return !a || !b || Buffer.from(a.subarray(0, b.length)).equals(b.subarray(0, a.length));
}

export function inspectOriginal({ row, bytes }: Input) {
  const { type, title, length, digest: expected } = row;
  if (!bytes?.length) return { reason: "missing-original" } as const;
  if (
    !original(type) ||
    !title?.trim() ||
    !length ||
    !Number.isSafeInteger(length) ||
    !expected ||
    !/^[a-f0-9]{64}$/.test(expected) ||
    bytes.length > length ||
    (bytes.length === length && digest(bytes) !== expected)
  ) {
    return { reason: "invalid-original" } as const;
  }
  requireId(title);
  return { manifest: { kind: type, title, length, digest: expected }, bytes };
}
