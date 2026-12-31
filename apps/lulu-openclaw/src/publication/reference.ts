// W11 cross-end references and attribution.
//
// A platform message id is an opaque string and is never converted to a
// number. Attribution is exact only when a host-verified mapping or an
// explicit independent pointer names the original opening. Text similarity is
// never used, and ordinary chat is always allowed without long-term
// attribution. Late corrections update the original attempt at most once.

import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { OpeningBook } from "../../core/openings/index.ts";
import type { LayerStore } from "../../core/store/index.ts";
import { ensurePublicationSchema } from "./schema.ts";
import type {
  PublicationCorrectionRecord, RecordCorrectionInput, RecordCorrectionResult, RecordReferenceInput,
  ReferenceRecord, ReferenceRecordResult, ReferenceResolution, ResolveReferenceInput,
} from "./types.ts";

type Row = Record<string, unknown>;

const text = (value: unknown): string => (value === null || value === undefined ? "" : String(value));
const number = (value: unknown): number => Number(value ?? 0);

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function nonEmptyString(value: unknown, max = 512): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function referenceFromRow(row: Row): ReferenceRecord {
  return {
    referenceId: text(row.reference_id),
    attemptId: text(row.attempt_id),
    contentEventId: text(row.content_event_id),
    effectiveVersion: text(row.effective_version),
    platformMessageId: text(row.platform_message_id),
    channel: row.channel === null || row.channel === "" ? null : text(row.channel),
    accountId: row.account_id === null || row.account_id === "" ? null : text(row.account_id),
    senderRef: row.sender_ref === null || row.sender_ref === undefined ? null : text(row.sender_ref),
    provenance: text(row.provenance) as ReferenceRecord["provenance"],
    trusted: number(row.trusted) === 1,
    createdAt: number(row.created_at),
    expiresAt: number(row.expires_at),
    revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : number(row.revoked_at),
  };
}

export interface ReferenceBookOptions {
  readonly store: LayerStore;
  readonly now?: () => number;
  readonly openings: Pick<OpeningBook, "recordFeedback">;
  readonly owner?: { readonly senderId?: string; readonly channel?: string; readonly accountId?: string };
  readonly referenceTtlMs?: number;
  readonly onCorrection?: (input: PublicationCorrectionRecord) => void | Promise<void>;
}

const DEFAULT_REFERENCE_TTL_MS = 7 * 86_400_000;

export class ReferenceBook {
  readonly #store: LayerStore;
  readonly #now: () => number;
  readonly #openings: Pick<OpeningBook, "recordFeedback">;
  readonly #owner: ReferenceBookOptions["owner"];
  readonly #ttl: number;
  readonly #onCorrection: ReferenceBookOptions["onCorrection"];

  constructor(options: ReferenceBookOptions) {
    this.#store = options.store;
    this.#now = options.now ?? (() => Date.now());
    this.#openings = options.openings;
    this.#owner = options.owner;
    this.#ttl = options.referenceTtlMs ?? DEFAULT_REFERENCE_TTL_MS;
    this.#onCorrection = options.onCorrection;
  }

  #ensure(tx: { db: DatabaseSync }): void {
    ensurePublicationSchema(tx.db);
  }

  #byPlatform(
    db: DatabaseSync, platformMessageId: string, channel?: string, accountId?: string,
  ): Row | undefined {
    if (channel !== undefined || accountId !== undefined) {
      return db.prepare(
        "SELECT * FROM publication_reference WHERE platform_message_id = ? AND channel = ? AND account_id = ?",
      ).get(platformMessageId, channel ?? "", accountId ?? "") as Row | undefined;
    }
    return db.prepare(
      "SELECT * FROM publication_reference WHERE platform_message_id = ? ORDER BY created_at, reference_id LIMIT 1",
    ).get(platformMessageId) as Row | undefined;
  }

  recordReference(input: RecordReferenceInput): ReferenceRecordResult {
    if (input.trusted !== true) return { outcome: "denied", reason: "untrusted_evidence", reference: null };
    if (!["host_notice", "host_transcript", "verified_channel"].includes(input.provenance)) {
      return { outcome: "invalid", reason: "invalid_provenance", reference: null };
    }
    const platformMessageId = input.platformMessageId;
    if (!nonEmptyString(platformMessageId)) {
      return { outcome: "invalid", reason: "invalid_platform_message_id", reference: null };
    }
    const attemptId = input.attemptId;
    if (!nonEmptyString(attemptId)) {
      return { outcome: "invalid", reason: "invalid_attempt_id", reference: null };
    }
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      const attempt = tx.attempts().find((item) => item.attemptId === attemptId);
      if (!attempt) return { outcome: "invalid", reason: "unknown_attempt", reference: null };
      if (attempt.state === "cancelled_before_call") {
        return { outcome: "denied", reason: "cancelled_before_call", reference: null };
      }
      // A mapping is evidence that a native opening exists in the host record.
      if (attempt.hostCall !== "posted") {
        return { outcome: "denied", reason: "host_call_not_proven", reference: null };
      }
      if (input.senderRef !== undefined && !nonEmptyString(input.senderRef)) {
        return { outcome: "invalid", reason: "invalid_sender_ref", reference: null };
      }
      const channel = input.channel ?? "";
      const accountId = input.accountId ?? "";
      const at = this.#now();
      const existing = this.#byPlatform(tx.db, platformMessageId, channel, accountId);
      if (existing) {
        if (text(existing.attempt_id) === attemptId) {
          return { outcome: "duplicate", reason: null, reference: referenceFromRow(existing) };
        }
        return { outcome: "denied", reason: "reference_conflict", reference: null };
      }
      const referenceId = "ref:" + sha256(JSON.stringify([
        this.#store.scopeRef, this.#store.bindingEpoch, attemptId, platformMessageId, channel, accountId,
      ]));
      const expiresAt = input.expiresAt ?? at + this.#ttl;
      if (!Number.isFinite(expiresAt) || expiresAt <= at) {
        return { outcome: "invalid", reason: "invalid_expiry", reference: null };
      }
      tx.db.prepare(`INSERT INTO publication_reference
        (reference_id, attempt_id, content_event_id, effective_version, platform_message_id, channel, account_id,
         sender_ref, provenance, trusted, created_at, expires_at, revoked_at)
        VALUES (?,?,?,?,?,?,?,?,?,1,?,?,NULL)`).run(
        referenceId, attempt.attemptId, attempt.contentEventId, attempt.effectiveVersion,
        platformMessageId, channel, accountId, input.senderRef ?? null, input.provenance, at, expiresAt,
      );
      const row = tx.db.prepare("SELECT * FROM publication_reference WHERE reference_id = ?").get(referenceId) as Row;
      return { outcome: "applied", reason: null, reference: referenceFromRow(row) };
    });
  }

  /**
   * Resolve trusted inbound reply metadata. Never guesses by text, recency or
   * platform-id arithmetic. `naturalReply` is true for every tier.
   */
  resolveReference(input: ResolveReferenceInput): ReferenceResolution {
    const none = (reason: string): ReferenceResolution => ({
      tier: "none", naturalReply: true, reason, attemptId: null, contentEventId: null,
      effectiveVersion: null, referenceId: null, matchedBy: null, attributable: false,
    });
    const unmapped = (reason: string): ReferenceResolution => ({
      tier: "unmapped", naturalReply: true, reason, attemptId: null, contentEventId: null,
      effectiveVersion: null, referenceId: null, matchedBy: null, attributable: false,
    });
    if (this.#owner?.senderId && input.senderId !== undefined && input.senderId !== this.#owner.senderId) {
      return unmapped("sender_untrusted");
    }
    if (this.#owner?.channel && input.channel !== undefined && input.channel !== this.#owner.channel) {
      return unmapped("channel_untrusted");
    }
    if (this.#owner?.accountId && input.accountId !== undefined && input.accountId !== this.#owner.accountId) {
      return unmapped("account_untrusted");
    }
    const explicitAttempt = input.explicitAttemptId;
    const explicitMessage = input.explicitMessageId;
    const quoted = input.quotedMessageId;
    if (explicitAttempt !== undefined && explicitAttempt !== null) {
      if (typeof explicitAttempt !== "string" || !nonEmptyString(explicitAttempt)) return unmapped("untrusted_metadata");
      const attempt = this.#store.attempts().find((item) => item.attemptId === explicitAttempt);
      if (!attempt || attempt.state === "cancelled_before_call" || attempt.hostCall !== "posted") {
        return unmapped("explicit_attempt_unproven");
      }
      return {
        tier: "exact", naturalReply: true, reason: "explicit_pointer", attemptId: attempt.attemptId,
        contentEventId: attempt.contentEventId, effectiveVersion: attempt.effectiveVersion, referenceId: null,
        matchedBy: "explicit-attempt", attributable: true,
      };
    }
    if (explicitMessage !== undefined && explicitMessage !== null) {
      if (typeof explicitMessage !== "string" || !nonEmptyString(explicitMessage)) return unmapped("untrusted_metadata");
      const found = this.#store.transaction((tx) => {
        ensurePublicationSchema(tx.db);
        return this.#byPlatform(tx.db, explicitMessage, input.channel, input.accountId);
      });
      if (!found) return unmapped("explicit_message_unmapped");
      return this.#exact(found, "explicit-message", "explicit_pointer", input);
    }
    if (quoted === undefined || quoted === null || quoted === "") return none("no_reference");
    // Numbers and other types are refused instead of being coerced.
    if (typeof quoted !== "string" || !nonEmptyString(quoted)) return unmapped("untrusted_metadata");
    const found = this.#store.transaction((tx) => {
      ensurePublicationSchema(tx.db);
      return this.#byPlatform(tx.db, quoted, input.channel, input.accountId);
    });
    if (!found) return unmapped("unmapped");
    return this.#exact(found, "message-id", "trusted_mapping", input);
  }

  #exact(
    row: Row, matchedBy: ReferenceResolution["matchedBy"], reason: string, input: ResolveReferenceInput,
  ): ReferenceResolution {
    const reference = referenceFromRow(row);
    const at = this.#now();
    const value = (tier: ReferenceResolution["tier"], why: string): ReferenceResolution => ({
      tier, naturalReply: true, reason: why, attemptId: null, contentEventId: null, effectiveVersion: null,
      referenceId: reference.referenceId, matchedBy: null, attributable: false,
    });
    if (!reference.trusted) return value("unmapped", "mapping_untrusted");
    if (reference.revokedAt !== null) return value("unmapped", "mapping_revoked");
    if (at >= reference.expiresAt) return value("unmapped", "mapping_expired");
    if (input.quotedSenderId !== undefined && input.quotedSenderId !== null && input.quotedSenderId !== "") {
      if (typeof input.quotedSenderId !== "string") return value("unmapped", "untrusted_metadata");
      if (reference.senderRef !== null && reference.senderRef !== input.quotedSenderId) {
        return value("unmapped", "sender_mismatch");
      }
      if (reference.senderRef === null) return value("unmapped", "quoted_sender_unverified");
    }
    const attempt = this.#store.attempts().find((item) => item.attemptId === reference.attemptId);
    if (!attempt || attempt.state === "cancelled_before_call" || attempt.hostCall !== "posted") {
      return value("unmapped", "original_attempt_unproven");
    }
    return {
      tier: "exact", naturalReply: true, reason, attemptId: reference.attemptId,
      contentEventId: reference.contentEventId, effectiveVersion: reference.effectiveVersion,
      referenceId: reference.referenceId, matchedBy, attributable: true,
    };
  }

  revokeReference(input: {
    readonly referenceId?: string; readonly platformMessageId?: unknown;
    readonly channel?: string; readonly accountId?: string;
  }): { outcome: "applied" | "denied" | "invalid"; reason: string | null; revoked: number } {
    const platformId = input.platformMessageId;
    if (platformId !== undefined && (typeof platformId !== "string" || !nonEmptyString(platformId))) {
      return { outcome: "invalid", reason: "invalid_platform_message_id", revoked: 0 };
    }
    const at = this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      if (input.referenceId !== undefined) {
        const result = tx.db.prepare(
          "UPDATE publication_reference SET revoked_at = ? WHERE reference_id = ? AND revoked_at IS NULL",
        ).run(at, input.referenceId);
        return { outcome: Number(result.changes) > 0 ? "applied" : "denied", reason: null, revoked: Number(result.changes) };
      }
      if (platformId !== undefined) {
        const result = tx.db.prepare(
          `UPDATE publication_reference SET revoked_at = ? WHERE platform_message_id = ? AND revoked_at IS NULL
           AND (? IS NULL OR channel = ?) AND (? IS NULL OR account_id = ?)`,
        ).run(at, platformId, input.channel ?? null, input.channel ?? null,
          input.accountId ?? null, input.accountId ?? null);
        return { outcome: Number(result.changes) > 0 ? "applied" : "denied", reason: null, revoked: Number(result.changes) };
      }
      return { outcome: "invalid", reason: "missing_reference", revoked: 0 };
    });
  }

  /** Revoke every live platform mapping of one original attempt (withdraw). */
  revokeForAttempt(attemptId: string, at = this.#now()): { outcome: "applied" | "denied"; reason: string | null; revoked: number } {
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      const result = tx.db.prepare(
        "UPDATE publication_reference SET revoked_at = ? WHERE attempt_id = ? AND revoked_at IS NULL",
      ).run(at, attemptId);
      const revoked = Number(result.changes);
      return { outcome: revoked > 0 ? "applied" : "denied", reason: revoked > 0 ? null : "no_live_reference", revoked };
    });
  }

  references(): ReferenceRecord[] {
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      return (tx.db.prepare("SELECT * FROM publication_reference ORDER BY created_at, reference_id").all() as Row[])
        .map(referenceFromRow);
    });
  }

  corrections(): PublicationCorrectionRecord[] {
    return this.#store.transaction((tx) => {
      this.#ensure(tx);
      return (tx.db.prepare("SELECT * FROM publication_correction ORDER BY recorded_at, correction_id").all() as Row[])
        .map((row) => ({
          correctionId: text(row.correction_id), attemptId: text(row.attempt_id), rootId: text(row.root_id),
          kind: text(row.kind) as PublicationCorrectionRecord["kind"], value: text(row.value),
          applied: number(row.applied) === 1, at: number(row.recorded_at),
        }));
    });
  }

  /**
   * Record a late correction against the original opening at most once. Only a
   * trusted reference or an explicit independent pointer may change attribution.
   */
  async recordCorrection(input: RecordCorrectionInput): Promise<RecordCorrectionResult> {
    let attemptId: string | null = null;
    if (input.attemptId !== undefined) {
      if (input.explicitPointer !== true) {
        return { outcome: "denied", reason: "explicit_pointer_untrusted", correction: null, feedback: null };
      }
      const attempt = this.#store.attempts().find((item) => item.attemptId === input.attemptId);
      if (!attempt || attempt.state === "cancelled_before_call" || attempt.hostCall !== "posted") {
        return { outcome: "denied", reason: "original_attempt_unproven", correction: null, feedback: null };
      }
      attemptId = attempt.attemptId;
    } else if (input.reference) {
      const resolved = this.resolveReference(input.reference);
      if (!resolved.attributable || resolved.attemptId === null) {
        return {
          outcome: "denied", reason: resolved.reason || "attribution_untrusted", correction: null, feedback: null,
        };
      }
      attemptId = resolved.attemptId;
    } else {
      return { outcome: "denied", reason: "attribution_unproven", correction: null, feedback: null };
    }
    if (!nonEmptyString(input.rootId)) {
      return { outcome: "invalid", reason: "invalid_root_id", correction: null, feedback: null };
    }
    const at = input.at ?? this.#now();
    // Validate kind/value before touching the once-only record.
    const feedback = (() => {
      if (input.kind === "content") {
        if (!["useful", "not_useful", "neutral"].includes(input.value)) return null;
        return { content: input.value as "useful" | "not_useful" | "neutral" };
      }
      if (input.kind === "acceptance") {
        if (input.value !== "accepted" && input.value !== "declined") return null;
        return { acceptance: input.value as "accepted" | "declined" };
      }
      if (input.kind === "timing") {
        if (input.value !== "avoid" && input.value !== "prefer") return null;
        if (!input.timingWindow || !["morning", "afternoon", "evening", "night"].includes(input.timingWindow)) return null;
        return { timing: { window: input.timingWindow, value: input.value as "avoid" | "prefer" } };
      }
      return null;
    })();
    if (!feedback) {
      return { outcome: "invalid", reason: "invalid_correction_value", correction: null, feedback: null };
    }
    const existing = this.#store.transaction((tx) => {
      this.#ensure(tx);
      return tx.db.prepare(
        "SELECT * FROM publication_correction WHERE attempt_id = ? AND root_id = ? AND kind = ?",
      ).get(attemptId!, input.rootId, input.kind) as Row | undefined;
    });
    if (existing) {
      return {
        outcome: "duplicate", reason: "already_recorded",
        correction: {
          correctionId: text(existing.correction_id), attemptId: text(existing.attempt_id),
          rootId: text(existing.root_id), kind: text(existing.kind) as PublicationCorrectionRecord["kind"],
          value: text(existing.value), applied: number(existing.applied) === 1, at: number(existing.recorded_at),
        },
        feedback: null,
      };
    }
    const result = this.#openings.recordFeedback({
      attemptId: attemptId!, rootId: input.rootId, attributed: true, at,
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...feedback,
    });
    if (result.outcome !== "applied" && result.outcome !== "duplicate") {
      return {
        outcome: result.outcome === "denied" ? "denied" : "invalid",
        reason: result.reason ?? result.outcome, correction: null, feedback: result,
      };
    }
    const correctionId = "corr:" + sha256(JSON.stringify([
      this.#store.scopeRef, this.#store.bindingEpoch, attemptId, input.rootId, input.kind,
    ]));
    this.#store.transaction((tx) => {
      this.#ensure(tx);
      tx.db.prepare(`INSERT INTO publication_correction
        (correction_id, attempt_id, root_id, kind, value, applied, recorded_at)
        VALUES (?,?,?,?,?,1,?)`).run(correctionId, attemptId, input.rootId, input.kind, input.value, at);
    });
    const record: PublicationCorrectionRecord = {
      correctionId, attemptId: attemptId!, rootId: input.rootId, kind: input.kind, value: input.value,
      applied: true, at,
    };
    if (this.#onCorrection) {
      try { await this.#onCorrection(record); } catch { /* attribution hook failure never re-opens the once-only record */ }
    }
    return { outcome: "applied", reason: null, correction: record, feedback: result };
  }
}
