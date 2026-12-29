import { digest, requireId } from "./artifact-storage.ts";
import { archiveId } from "./artifacts.ts";
import type { MappingProof } from "./import.ts";
import { type Input, inspectOriginal, sameInput, sourceInput } from "./import-source.ts";
import {
  type GapReason,
  groups,
  type ImportSnapshot,
  type LedgerGroup,
  messageId,
  original,
  references,
  type SourceType,
  sourceKey,
} from "./import-types.ts";

const allowances = [
  "metadataBytes",
  "indexBytes",
  "uploadPeakBytes",
  "growthBytes",
  "cutoverCopyBytes",
  "offsiteBackupBytes",
] as const;
type Allowance = (typeof allowances)[number];
export type CapacityInputs = Partial<Record<Allowance, number | null>>;

type Ownership = "verified" | "unverified" | "different-owner" | "disputed";
type Status = "ready" | "deleted" | "missing" | "unverified" | "conflict";
type Counts = Record<
  | "rows"
  | "duplicates"
  | "unique"
  | "conflicts"
  | "conflictingRows"
  | "supersededRows"
  | Exclude<Status, "conflict">,
  number
>;

type Location = { batch: number; row: number };

interface InventoryItem extends Omit<MappingProof, "outcome"> {
  profile: string;
  ownership: Ownership;
  status: Status;
  locations: Location[];
}

interface Gap {
  key: string;
  type: SourceType;
  reason: GapReason | "source-conflict";
}

interface Candidate {
  variants: Input[];
  batchConflict: boolean;
  locations: Location[];
  profile: string;
  namespace: string;
  ownership: Ownership;
  lineage: string;
}

function sum(...values: (number | null)[]): number | null {
  let result = 0;
  for (const value of values) {
    if (value === null) return null;
    if (!Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(result + value))
      throw Error("Invalid archive capacity");
    result += value;
  }
  return result;
}

function capacity(items: InventoryItem[], gaps: Gap[], inputs: CapacityInputs) {
  const sizes = {} as Record<Allowance, number | null>;
  for (const key of allowances) sizes[key] = sum(inputs[key] ?? null);
  const distinct = new Map<string, number>();
  let bytes = 0;
  let unknownOriginals = gaps.filter(
    (gap) => gap.reason === "missing-reference" && original(gap.type),
  ).length;
  for (const item of items) {
    if (!original(item.type) || item.status === "deleted") continue;
    if (item.length === undefined || !item.digest) {
      unknownOriginals++;
      continue;
    }
    bytes += item.length;
    distinct.set(item.digest, item.length);
  }
  const known = items.length > 0 && !unknownOriginals;
  const originalBytes = known ? sum(bytes) : null;
  const deduplicatedBytes = known
    ? sum(Array.from(distinct.values()).reduce((a, b) => a + b, 0))
    : null;
  // The current store keeps a copy per version. Content deduplication is only an estimate.
  // An existing target may still store retired editions or staged prefixes.
  // Tombstones alone cannot establish their physical size.
  const retired = items.some((item) => original(item.type) && item.status === "deleted");
  const localPeakBytes =
    gaps.length || retired
      ? null
      : sum(
          originalBytes,
          sizes.metadataBytes,
          sizes.indexBytes,
          sizes.uploadPeakBytes,
          sizes.growthBytes,
          sizes.cutoverCopyBytes,
        );
  return {
    ...sizes,
    originalBytes,
    deduplicatedBytes,
    unknownOriginals,
    localPeakBytes,
    totalBytes: sum(localPeakBytes, sizes.offsiteBackupBytes),
  };
}

function ownershipFor(owner: string, batch: ImportSnapshot, owners: Set<string>): Ownership {
  if (!batch.verifiedOwner || !Number.isSafeInteger(batch.binding) || batch.binding < 1)
    return "unverified";
  if (owners.size > 1) return "disputed";
  return batch.verifiedOwner === owner ? "verified" : "different-owner";
}

/** Inspect only the supplied offline records. No database, account lookup or filesystem entry. */
export function inventoryHistory(
  owner: string,
  batches: readonly ImportSnapshot[],
  inputs: CapacityInputs = {},
) {
  requireId(owner);
  const ledger = {} as Record<LedgerGroup, Counts>;
  for (const group of Object.values(groups)) {
    ledger[group] = {
      rows: 0,
      duplicates: 0,
      unique: 0,
      ready: 0,
      conflicts: 0,
      conflictingRows: 0,
      supersededRows: 0,
      missing: 0,
      deleted: 0,
      unverified: 0,
    };
  }
  const owners = new Map<string, Set<string>>();
  for (const batch of batches) {
    requireId(batch.profile);
    if (!Number.isSafeInteger(batch.position ?? 0) || (batch.position ?? 0) < 0)
      throw Error("Invalid archive checkpoint");
    const claims = owners.get(batch.profile) ?? new Set<string>();
    if (batch.verifiedOwner) claims.add(batch.verifiedOwner);
    owners.set(batch.profile, claims);
  }
  const candidates = new Map<string, Candidate>();
  const removed = new Set<string>();
  for (const [batchIndex, batch] of batches.entries()) {
    const { profile, verifiedOwner } = batch;
    const ownership = ownershipFor(owner, batch, owners.get(profile) ?? new Set());
    // No valid owner ID contains NUL. Held rows cannot share keys with a verified profile.
    const namespace =
      ownership === "verified" ? owner : `\0${JSON.stringify([ownership, verifiedOwner])}`;
    const inBatch = new Map<string, Input>();
    for (const [index, raw] of batch.rows.entries()) {
      const location = { batch: batchIndex + 1, row: index + 1 };
      const input = sourceInput(namespace, profile, raw);
      const { row, key } = input;
      const lineage = JSON.stringify([namespace, profile, row.type, row.id]);
      if (row.deleted) removed.add(lineage);
      const counts = ledger[groups[row.type]];
      counts.rows++;
      const earlier = inBatch.get(key);
      if (!earlier) inBatch.set(key, input);
      const prior = candidates.get(key);
      if (!prior) {
        counts.unique++;
        candidates.set(key, {
          variants: [input],
          batchConflict: false,
          locations: [location],
          profile,
          namespace,
          ownership,
          lineage,
        });
        continue;
      }
      prior.locations.push(location);
      if (earlier && !sameInput(earlier, input)) prior.batchConflict = true;
      const variant = prior.variants.find((other) => sameInput(other, input));
      if (variant) {
        counts.duplicates++;
        if ((input.bytes?.length ?? 0) > (variant.bytes?.length ?? 0)) variant.bytes = input.bytes;
      } else {
        prior.variants.push(input);
      }
    }
  }
  const items: InventoryItem[] = [];
  const gaps = new Map<string, Gap>();
  for (const {
    variants,
    batchConflict,
    locations,
    profile,
    namespace,
    ownership,
    lineage,
  } of candidates.values()) {
    const input = variants[0];
    const { row, key } = input;
    const { type, id, version } = row;
    const counts = ledger[groups[type]];
    // A tombstone can retire an earlier revision in a separate snapshot. It cannot
    // excuse incompatible live records or contradictory rows in one atomic batch.
    const live = variants.filter((variant) => !variant.row.deleted).length;
    const conflicts = batchConflict ? variants.length - 1 : Math.max(0, live - 1);
    counts.conflictingRows += conflicts;
    counts.supersededRows += variants.length - 1 - conflicts;
    const conflict = conflicts > 0;
    const item: InventoryItem = {
      profile: digest(JSON.stringify([namespace, profile])),
      ownership,
      locations,
      source: key,
      type,
      sourceVersion: version,
      references: [],
      status: "ready",
    };
    items.push(item);
    if (ownership !== "verified" || conflict) {
      item.status = conflict ? "conflict" : "unverified";
      gaps.set(key, { key, type, reason: conflict ? "source-conflict" : "unverified-owner" });
    } else if (removed.has(lineage)) {
      item.status = "deleted";
    } else {
      for (const ref of references(row)) {
        const target = sourceKey(owner, profile, ref);
        item.references.push(target);
        if (!candidates.has(target))
          gaps.set(target, { key: target, type: ref.type, reason: "missing-reference" });
      }
      const checked = original(type) ? inspectOriginal(input) : undefined;
      const problem =
        checked?.reason ??
        (checked && checked.bytes.length < checked.manifest.length ? "upload-pending" : undefined);
      if (problem) {
        item.status = "missing";
        gaps.set(key, { key, type, reason: problem });
      } else {
        item.recordDigest = input.proof;
        item.targetVersion = version;
        if (original(type)) {
          item.target = archiveId(owner, JSON.stringify([profile, type, id]));
          item.digest = row.digest;
          item.length = row.length;
        } else {
          item.target = type === "message" ? messageId(owner, profile, id, version) : key;
        }
      }
    }
    counts[item.status === "conflict" ? "conflicts" : item.status]++;
  }
  const unresolved = Array.from(gaps.values());
  return {
    ledger,
    items,
    gaps: unresolved,
    complete: items.length > 0 && !gaps.size,
    capacity: capacity(items, unresolved, inputs),
  };
}

export type HistoryInventory = ReturnType<typeof inventoryHistory>;

function matches(item: InventoryItem, proof: MappingProof) {
  return (
    proof.outcome === (item.status === "ready" ? "imported" : item.status) &&
    proof.type === item.type &&
    proof.sourceVersion === item.sourceVersion &&
    proof.recordDigest === item.recordDigest &&
    proof.target === item.target &&
    proof.targetVersion === item.targetVersion &&
    proof.length === item.length &&
    proof.digest === item.digest &&
    proof.references.length === item.references.length &&
    proof.references.every((value, index) => value === item.references[index])
  );
}

/** Compare with HistoryImport.audit output. Neither input is modified or used as authority. */
export function reconcileHistory(report: HistoryInventory, audit: readonly MappingProof[]) {
  const expected = new Map(report.items.map((item) => [item.source, item]));
  const seen = new Set<string>();
  const differences: {
    source: string;
    reason: "unexpected" | "duplicate" | "changed" | "absent";
  }[] = [];
  for (const proof of audit) {
    const item = expected.get(proof.source);
    if (!item) {
      differences.push({ source: digest(proof.source), reason: "unexpected" });
    } else if (seen.has(item.source)) {
      differences.push({ source: item.source, reason: "duplicate" });
    } else {
      seen.add(item.source);
      if (!matches(item, proof)) differences.push({ source: item.source, reason: "changed" });
    }
  }
  for (const source of expected.keys())
    if (!seen.has(source)) differences.push({ source, reason: "absent" });
  return { matches: report.complete && !differences.length, differences };
}
