import { digest, requireId } from "./artifact-storage.ts";
import { clean } from "./store.ts";

export const groups = {
  message: "messages",
  trace: "messages",
  memory: "preferences",
  topic: "preferences",
  notice: "notifications",
  subscription: "notifications",
  pickup: "notifications",
  document: "documents",
  attachment: "attachments",
  html: "attachments",
  action: "actions",
  decision: "actions",
  binding: "bindings",
  cursor: "bindings",
  dedup: "bindings",
  setting: "settings",
  backup: "settings",
} as const;
export type SourceType = keyof typeof groups;
export type LedgerGroup = (typeof groups)[SourceType];
export interface SourceRef {
  type: SourceType;
  id: string;
  version: number;
}

export type ArchiveState =
  | "stopped"
  | "withdrawn"
  | "sent"
  | "unknown"
  | "denied"
  | "expired"
  | "pending"
  | "paused"
  | "inactive"
  | "saved"
  | "unpublished";

export interface SourceRecord extends SourceRef {
  at: number;
  deleted?: boolean;
  state?: ArchiveState;
  text?: string;
  role?: "owner" | "assistant";
  replyTo?: SourceRef;
  links?: readonly SourceRef[];
  sourceMessage?: SourceRef;
  title?: string;
  digest?: string;
  length?: number;
  // A prefix can be supplied for a resumable upload. No bytes means the source was lost.
  bytes?: Uint8Array;
}

/** Only a trusted offline adapter may supply this independently verified owner. */
export interface ImportSnapshot {
  profile: string;
  verifiedOwner?: string;
  binding: number;
  position?: number;
  rows: readonly SourceRecord[];
}

export interface Counts {
  rows: number;
  duplicates: number;
  unique: number;
  imported: number;
  deleted: number;
  missing: number;
  unverified: number;
}

export type GapReason =
  | "unverified-owner"
  | "missing-original"
  | "invalid-original"
  | "upload-pending"
  | "missing-reference";
export interface ImportGap {
  key: string;
  type: SourceType;
  reason: GapReason;
}

export interface ImportReport {
  ledger: Record<LedgerGroup, Counts>;
  added: { records: number; messages: number; versions: number };
  gaps: ImportGap[];
  complete: boolean;
}

export interface HistoricalMessage {
  id: string;
  owner: string;
  role: "owner" | "assistant";
  at: number;
  text: string;
  version: number;
  replyTo?: string;
}

export function emptyReport(): ImportReport {
  const ledger = {} as Record<LedgerGroup, Counts>;
  for (const group of Object.values(groups)) {
    ledger[group] = {
      rows: 0,
      duplicates: 0,
      unique: 0,
      imported: 0,
      deleted: 0,
      missing: 0,
      unverified: 0,
    };
  }
  return { ledger, added: { records: 0, messages: 0, versions: 0 }, gaps: [], complete: false };
}

export function sourceKey(owner: string, profile: string, ref: SourceRef): string {
  return digest(JSON.stringify([owner, profile, ref.type, ref.id, ref.version]));
}

export function messageId(owner: string, profile: string, id: string, version: number): string {
  // Keep the first revision's original ID so an old quote still resolves after an upgrade.
  const identity = version === 1 ? [owner, profile, id] : [owner, profile, id, version];
  return `history-${digest(JSON.stringify(identity))}`;
}

export function original(type: SourceType): type is "document" | "attachment" | "html" {
  return type === "document" || type === "attachment" || type === "html";
}

function reference(ref: SourceRef): SourceRef {
  requireId(ref.id);
  if (!Object.hasOwn(groups, ref.type) || !Number.isSafeInteger(ref.version) || ref.version < 1) {
    throw Error("Invalid historical reference");
  }
  return { type: ref.type, id: ref.id, version: ref.version };
}

function messageRef(ref: SourceRef): SourceRef {
  if (ref.type !== "message") throw Error("Invalid source message");
  return reference(ref);
}

// Rebuild only known fields. Do not copy a channel account object or revive a command.
export function normalize(row: SourceRecord): SourceRecord {
  const item: SourceRecord = { ...reference(row), at: row.at };
  if (!Number.isSafeInteger(row.at) || row.at < 0) throw Error("Invalid historical time");
  // A withdrawn message or original carries no reusable body. A withdrawn
  // action, by contrast, is an immutable receipt and must keep its state.
  if (row.state === "withdrawn" && (row.type === "message" || original(row.type)))
    return { ...item, deleted: true, state: "withdrawn" };
  if (row.deleted) return { ...item, deleted: true };
  if (row.state !== undefined) {
    if (
      ![
        "stopped",
        "withdrawn",
        "sent",
        "unknown",
        "denied",
        "expired",
        "pending",
        "paused",
        "inactive",
        "saved",
        "unpublished",
      ].includes(row.state)
    )
      throw Error("Invalid historical state");
    item.state = row.state;
  }
  if (row.links) item.links = row.links.map(reference);
  if (row.sourceMessage) item.sourceMessage = messageRef(row.sourceMessage);
  if (row.type === "message") {
    if ((row.role !== "assistant" && row.role !== "owner") || !row.text?.trim()) {
      throw Error("Historical message requires visible text and role");
    }
    item.role = row.role;
    if (row.replyTo) item.replyTo = messageRef(row.replyTo);
  }
  if (original(row.type)) {
    if (row.title) item.title = clean(row.title);
    if (row.digest !== undefined) item.digest = row.digest;
    if (row.length !== undefined) item.length = row.length;
  } else if (
    row.text !== undefined &&
    !["binding", "cursor", "dedup", "pickup"].includes(row.type)
  ) {
    item.text = clean(row.text);
  }
  return item;
}

export function references(item: SourceRecord): SourceRef[] {
  const refs = [...(item.links ?? [])];
  if (item.replyTo) refs.push(item.replyTo);
  if (item.sourceMessage) refs.push(item.sourceMessage);
  return refs;
}
