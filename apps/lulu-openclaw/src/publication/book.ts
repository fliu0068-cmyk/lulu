// W11 unique publication, layered receipts and reconciliation (C11).
//
// One disposable W10 proposal goes through:
//   1. local proposal/candidate/expiry/control checks,
//   2. W07 authoritative re-read of every required original (W04 external_read),
//   3. one independent wording/evidence review via the host model path
//      (W04 opening_model),
//   4. the W01 E boundary (`claimBudgetedAttempt`) which creates one unique
//      attempt/idempotency key and consumes one opening_attempt in the same
//      short transaction, then
//   5. at most one host `postSessionNotice`-equivalent call, only after a final
//      high-water/hold/control/route check proved no new input or stop.
//
// Layers (host_call, transcript, channel, phone, attribution) are advanced
// only by trusted evidence for that exact attempt. Unknown results are
// reconciled, never resubmitted.

import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  ensureBudget, release, reserve, settle, start, usage, claimBudgetedAttempt,
  type BudgetConfig, type ReserveResult,
} from "../../core/budget/index.ts";
import type { LayerTx } from "../../core/store/index.ts";
import type { ControlBook } from "../../core/controls/index.ts";
import type { OpeningBook } from "../../core/openings/index.ts";
import type { AttemptRecord, RecheckResult } from "../../core/store/index.ts";
import {
  isSourceIdentityQualified, sourceQualificationChanges,
  type SourceRecheckResult, type SourceRecord,
} from "../sources/index.ts";
import { revalidateResearchSource } from "../../core/research/index.ts";
import { verifyPublication, type PublicationReviewEvidence, type PublicationReviewView } from "../model.ts";
import { SqliteAttemptStore } from "../wechat/attempt-store.ts";
import {
  evaluateLatest, HandoffGuard, type Attempt as GuardAttempt, type LatestState,
  type StoredAttempt,
} from "../wechat/guard.ts";
import { ReferenceBook } from "./reference.ts";
import { ensurePublicationSchema, PUBLICATION_RULE_VERSION, PUBLICATION_SCHEMA_VERSION } from "./schema.ts";
import type {
  AttemptLayers, HostPostReceipt, PublicationCorrectionRecord, PublicationEvidenceInput,
  PublicationEvidenceResult, PublicationOptions, PublicationOutcome, PublicationPublishInput,
  PublicationReceiptRecord, PublicationReconcileResult, PublicationResult, PublicationStatus,
  PublicationPreDeliveryDecision, PublicationPreDeliveryInput, PublicationProvenanceRecord,
  PublicationProvenanceKind, PublicationProvenanceResult, PublicationProvenanceView, PublicationQuarantineRecord,
  PublicationSegmentEvidenceResult, PublicationWithdrawInput, PublicationWithdrawResult,
  RecordProvenanceInput, RecordSegmentEvidenceInput, PublicationHostSession,
  OpeningTimingInput, RecordCorrectionInput, RecordCorrectionResult, RecordReferenceInput, ReferenceRecordResult,
  ReferenceResolution, ResolveReferenceInput, PublicationExternalEvidence, PublicationExternalPolicy,
  PublicationDeliveryRecord, PublicationSuppressionResult, RecordSuppressionInput,
  PublicationExternalRecord,
  PublicationHostRequest,
  PublicationPreDeliveryGateInput,
  PublicationPreDeliveryGateResult,
  OpeningProposal,
} from "./types.ts";
import type {
  OpeningExternalDecision, OpeningExternalPolicySnapshot, OpeningExternalSyncResult,
} from "../../core/openings/index.ts";

type Layer = "host_call" | "transcript" | "channel" | "phone" | "attribution" | "route" | "visibility"
  | "delivery_claim" | "suppression" | "external";
type Row = Record<string, unknown>;

const text = (value: unknown): string => (value === null || value === undefined ? "" : String(value));
const count = (value: unknown): number => Number(value ?? 0);
const nnum = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

function parseJsonSafe<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || value === "") return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function opaqueId(value: unknown, max = 1024): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function finish(proposalId: string, overrides: Partial<PublicationResult> = {}): PublicationResult {
  return {
    outcome: "blocked", reason: null, proposalId, attemptId: null, attempt: null, receipt: null, layers: null,
    hostCalls: 0, reads: 0, verifyModelCalls: 0, externalRequested: false, delivered: false,
    externalSubmitted: false, externalFallback: false, routeSignal: "unknown", visibility: "unknown",
    externalDecision: null, externalReason: null, external: null, ...overrides,
  };
}

/** Opaque channel/account binding reference used for recovery binding checks. */
export function publicationChannelBindingRef(channel: string, accountId: string): string {
  return "bind:" + sha256(channel + "\n" + accountId).slice(0, 24);
}

function layersOf(attempt: AttemptRecord, context?: Row): AttemptLayers {
  return {
    hostCall: attempt.hostCall, transcript: attempt.transcript, channel: attempt.channel,
    phone: attempt.phone, attribution: attempt.attribution,
    routeSignal: context ? text(context.route_signal) : "unknown",
    visibility: context ? text(context.visibility) : "unknown",
  };
}

// Allowed layer advances. Terminal values are never regressed by a late or
// contradictory receipt; a trusted proof may still move unknown -> known.
const ADVANCES: Record<Layer, Record<string, readonly string[]>> = {
  host_call: {
    pending: ["posted", "failed", "skipped", "unknown"],
    unknown: ["posted", "failed", "skipped"],
    posted: [], failed: [], skipped: [],
  },
  transcript: {
    pending: ["written", "failed", "skipped", "unknown"],
    unknown: ["written", "failed", "skipped"],
    written: [], failed: [], skipped: [],
  },
  channel: {
    pending: ["submitted", "accepted", "failed", "unknown", "not_requested"],
    unknown: ["submitted", "accepted", "failed", "not_requested"],
    submitted: ["accepted"],
    accepted: [], failed: [], not_requested: [],
  },
  phone: { unknown: ["confirmed", "not_confirmed"], confirmed: [], not_confirmed: [] },
  attribution: { none: ["exact", "unmapped", "unknown"], unknown: ["exact", "unmapped"], unmapped: ["exact"], exact: [] },
  route: {},
  visibility: {},
  delivery_claim: {},
  suppression: {},
  external: {},
};

function advance(layer: Layer, current: string, next: string | undefined): string {
  if (next === undefined || next === current) return current;
  return ADVANCES[layer][current]?.includes(next) ? next : current;
}

function holdApplies(hold: { targetId: string; purpose: string; state: string; expiresAt: number | null }, target: string, now: number): boolean {
  return hold.state === "active" && (hold.expiresAt === null || hold.expiresAt > now)
    && (hold.targetId === "*" || hold.targetId === target)
    && (hold.purpose === "all" || hold.purpose === "opening");
}

interface ClaimContext {
  readonly proposalId: string;
  readonly contentEventId: string;
  readonly effectiveVersion: string;
  readonly substanceKey: string;
  readonly sessionEpoch: string;
  readonly target: string;
  readonly contentKey: string;
  readonly requiredGrants: readonly { readonly target: string; readonly purpose: string }[];
  readonly proposalCreatedAt: number;
  readonly pinned: { readonly inputSeq: number; readonly processedSeq: number };
  readonly dayId: string;
  readonly now: number;
  readonly timing: unknown;
  readonly scopeRef: string;
  readonly bindingEpoch: string;
  readonly routeRevision: string;
  readonly policyRevision: number;
  readonly inputSeq: number;
  readonly sessionId: string;
  readonly generationRef: string;
  readonly routeRef: string | null;
  readonly requiredGrantsJson: string;
}

export class PublicationBook {
  readonly #store: PublicationOptions["store"];
  readonly #now: () => number;
  readonly #openings: PublicationOptions["openings"];
  readonly #controls: Pick<ControlBook, "evaluate">;
  readonly #host: PublicationOptions["host"];
  readonly #model: PublicationOptions["model"];
  readonly #recheck: PublicationOptions["recheck"];
  readonly #resolveSource: PublicationOptions["resolveSource"];
  readonly #revalidateSource: PublicationOptions["revalidateSource"];
  readonly #requiredQuotes: PublicationOptions["requiredQuotes"];
  readonly #timing: PublicationOptions["timing"];
  readonly #budget: BudgetConfig;
  readonly #externalDelivery: "closed" | "enabled";
  readonly #externalPolicy?: PublicationExternalPolicy;
  readonly #timeZone: string;
  readonly #ruleVersion: "c11@1.0" | "c11@2.0";
  readonly #owner?: { readonly senderId?: string; readonly channel?: string; readonly accountId?: string };
  readonly #guard: HandoffGuard;
  readonly references: ReferenceBook;

  constructor(options: PublicationOptions) {
    this.#store = options.store;
    this.#now = options.now ?? (() => Date.now());
    this.#openings = options.openings;
    this.#controls = options.controls;
    this.#host = options.host;
    this.#model = options.model;
    this.#recheck = options.recheck;
    this.#resolveSource = options.resolveSource;
    this.#revalidateSource = options.revalidateSource;
    this.#requiredQuotes = options.requiredQuotes;
    this.#timing = options.timing;
    this.#budget = options.budget ?? {};
    this.#externalDelivery = options.externalDelivery ?? "closed";
    this.#externalPolicy = options.externalPolicy;
    this.#timeZone = options.timeZone ?? this.#budget.timeZone ?? "Asia/Shanghai";
    this.#ruleVersion = options.ruleVersion ?? "c11@2.0";
    this.#owner = options.owner;
    this.references = new ReferenceBook({
      store: options.store, now: this.#now, openings: options.openings,
      ...(options.owner !== undefined ? { owner: options.owner } : {}),
      ...(options.referenceTtlMs !== undefined ? { referenceTtlMs: options.referenceTtlMs } : {}),
      ...(options.onCorrection !== undefined ? { onCorrection: options.onCorrection } : {}),
    });
    this.#store.transaction((tx) => this.#ensure(tx.db, tx.now()));
    // Persistent guard state lives in the existing attempt/context row. Every
    // handoff/recovery read goes through SQLite, so attempt identity and the
    // handed flag survive a restart without a second content copy.
    this.#guard = new HandoffGuard({
      store: new SqliteAttemptStore(options.store.db),
      loadLatest: (attempt) => this.#loadGuardLatest(attempt),
      now: () => this.#now(),
    });
  }

  #ensure(db: DatabaseSync, at: number): void {
    ensurePublicationSchema(db);
    const meta = db.prepare("SELECT id FROM publication_meta WHERE id = 1").get() as Row | undefined;
    if (!meta) {
      db.prepare("INSERT INTO publication_meta(id, schema_version, rule_version, updated_at) VALUES (1,?,?,?)")
        .run(PUBLICATION_SCHEMA_VERSION, PUBLICATION_RULE_VERSION, at);
    } else {
      db.prepare("UPDATE publication_meta SET schema_version = ?, rule_version = ?, updated_at = ? WHERE id = 1")
        .run(PUBLICATION_SCHEMA_VERSION, PUBLICATION_RULE_VERSION, at);
    }
  }

  #context(attemptId: string): Row | undefined {
    return this.#store.db.prepare("SELECT * FROM publication_attempt_context WHERE attempt_id = ?")
      .get(attemptId) as Row | undefined;
  }

  #layers(attempt: AttemptRecord): AttemptLayers {
    return layersOf(attempt, this.#context(attempt.attemptId));
  }

  #attempt(attemptId: string): AttemptRecord | undefined {
    return this.#store.attempts().find((item) => item.attemptId === attemptId);
  }

  /** Fresh host timing. Missing, failing or aborted input fails closed. */
  async #freshTiming(signal: AbortSignal): Promise<OpeningTimingInput | null> {
    if (!this.#timing) return null;
    try {
      const timing = await this.#timing(signal);
      return timing ?? null;
    } catch {
      return null;
    }
  }

  async #freshExternalPolicy(
    proposalId: string, attemptId: string | null, signal: AbortSignal,
  ): Promise<OpeningExternalPolicySnapshot | null> {
    if (!this.#externalPolicy) return null;
    try {
      return await this.#externalPolicy({
        proposalId, attemptId, ...(signal ? { signal } : {}),
      }) ?? null;
    } catch {
      return null;
    }
  }

  #evaluateExternal(
    proposalId: string, attemptId: string | null, snapshot: OpeningExternalPolicySnapshot, recovery: boolean,
  ): OpeningExternalSyncResult | null {
    try {
      return this.#openings.evaluateExternalSync({
        proposalId, ...(attemptId !== null ? { attemptId } : {}), snapshot,
        at: this.#now(), mode: recovery ? "recovery" : "initial",
      });
    } catch {
      return null;
    }
  }

  // ---------------------- handoff guard / last-moment revalidation -----------
  //
  // W11 owns attempt identity and the persistent context row. The guard never
  // owns a second content transcript: `content` is left empty in its stored
  // record and every check uses the frozen attempt metadata + fresh reads of
  // W03 authorization, W10 binding/route/session/content, the pending input
  // queue and the injected external policy/now.
  #authorizationRevision(
    controlRevision: number, snapshot: OpeningExternalPolicySnapshot | null,
  ): string {
    return JSON.stringify([
      controlRevision,
      snapshot === null ? null : [
        snapshot.permission, snapshot.capability, snapshot.eligibility, snapshot.listener,
        snapshot.inbound, snapshot.outbound, snapshot.availability,
        snapshot.binding?.bindingEpoch ?? null, snapshot.binding?.routeRef ?? null,
        snapshot.binding?.routeRevision ?? null, snapshot.binding?.channelBindingRef ?? null,
        snapshot.pet?.state ?? null, snapshot.muted,
      ],
    ]);
  }

  #guardAttemptFor(
    attemptId: string, idempotencyKey: string, proposal: OpeningProposal,
    hostSession: PublicationHostSession, deliver: boolean,
    policySnapshot: OpeningExternalPolicySnapshot | null,
  ): GuardAttempt {
    const context = this.#context(attemptId);
    const state = this.#store.state();
    const owner = this.#owner;
    const bindingEpoch = policySnapshot?.binding?.bindingEpoch ?? state.bindingEpoch;
    const routeRevision = policySnapshot?.binding?.routeRevision
      ?? (hostSession.routeRevision !== undefined ? String(hostSession.routeRevision)
        : (text(context?.route_revision) || "unknown"));
    return {
      attemptId,
      idempotencyKey,
      contentEventId: proposal.contentEventId,
      effectiveVersion: proposal.version,
      scopeRef: text(context?.scope_ref) || this.#store.scopeRef,
      bindingEpoch,
      sessionId: text(context?.session_id) || hostSession.sessionId,
      sessionEpoch: text(context?.session_epoch) || state.sessionEpoch,
      routeRevision,
      policyRevision: state.policyRevision,
      authorizationRevision: this.#authorizationRevision(state.controlRevision, policySnapshot),
      inputSeq: count(context?.input_seq),
      dayId: text(context?.day_id),
      binding: {
        accountId: hostSession.accountId ?? owner?.accountId ?? "",
        senderId: owner?.senderId ?? "",
        epoch: bindingEpoch,
      },
      route: {
        channel: hostSession.channel ?? owner?.channel ?? "",
        to: owner?.senderId ?? "",
        accountId: hostSession.accountId ?? owner?.accountId ?? "",
        revision: routeRevision,
        routeRef: hostSession.routeRef ?? null,
      },
      content: "",
      deliverRequested: deliver,
    };
  }

  /** Fresh latest state for the guard. Any unavailable/unknown read is
   * returned as `"unknown"` so the guard fails closed instead of guessing. */
  async #loadGuardLatest(attempt: GuardAttempt): Promise<LatestState> {
    const now = this.#now();
    const unknown = (): LatestState => ({
      authorization: "unknown", binding: "unknown", route: "unknown", session: "unknown",
      pendingInput: "unknown", content: "unknown", policy: "unknown", now,
    });
    try {
      const state = this.#store.state();
      const context = this.#context(attempt.attemptId);
      if (!context) return unknown();
      const signal = new AbortController().signal;
      let hostSession: PublicationHostSession | null = null;
      try { hostSession = await this.#host.current(signal); } catch { hostSession = null; }
      let snapshot: OpeningExternalPolicySnapshot | null = null;
      if (this.#externalPolicy) {
        snapshot = await this.#freshExternalPolicy(text(context.proposal_id), attempt.attemptId, signal);
        if (!snapshot) return unknown();
      }

      let requiredGrants: { target: string; purpose: string }[] = [];
      try { requiredGrants = JSON.parse(text(context.required_grants_json) || "[]") as { target: string; purpose: string }[]; }
      catch { requiredGrants = []; }
      let permitted = true;
      for (const grant of requiredGrants) {
        const decision = this.#controls.evaluate({
          target: grant.target, purpose: grant.purpose, contentKey: text(context.content_key), now,
        });
        if (!decision.allowed) permitted = false;
      }
      if (this.#externalPolicy) {
        if (snapshot!.permission !== "granted") permitted = false;
        try {
          const evaluated = this.#openings.evaluateExternalSync({
            proposalId: text(context.proposal_id), attemptId: attempt.attemptId,
            snapshot: snapshot!, at: now, mode: "recovery",
          });
          if (evaluated.decision !== "sync") permitted = false;
        } catch {
          permitted = false;
        }
      }
      const authorization: LatestState["authorization"] = {
        permitted,
        revision: this.#authorizationRevision(state.controlRevision, snapshot),
      };

      const owner = this.#owner;
      const binding: LatestState["binding"] = hostSession && owner?.senderId
        && (hostSession.accountId ?? owner?.accountId)
        ? {
          accountId: hostSession.accountId ?? owner.accountId ?? "",
          senderId: owner.senderId,
          epoch: snapshot?.binding?.bindingEpoch ?? state.bindingEpoch,
        }
        : "unknown";
      const route: LatestState["route"] = hostSession && hostSession.deliveryApproved
        && hostSession.routeRef !== null && hostSession.routeRef !== undefined && owner?.senderId
        ? {
          channel: hostSession.channel ?? owner.channel ?? attempt.route.channel,
          to: owner.senderId,
          accountId: hostSession.accountId ?? owner.accountId ?? attempt.route.accountId,
          revision: snapshot?.binding?.routeRevision
            ?? (hostSession.routeRevision !== undefined ? String(hostSession.routeRevision) : "unknown"),
          routeRef: hostSession.routeRef,
        }
        : "unknown";
      const session: LatestState["session"] = hostSession
        ? { sessionId: hostSession.sessionId, epoch: state.sessionEpoch } : "unknown";

      let pendingInput: LatestState["pendingInput"] = "unknown";
      try {
        const newerInbound = this.#store.db.prepare(
          "SELECT 1 AS ok FROM inbound_event WHERE received_at > ? LIMIT 1",
        ).get(count(context.created_at));
        const mismatched = state.inputSeq !== attempt.inputSeq || state.processedSeq !== attempt.inputSeq;
        pendingInput = {
          unverified: mismatched || this.#store.pendingInputCount() > 0 || !!newerInbound,
          inputSeq: state.inputSeq,
        };
      } catch { pendingInput = "unknown"; }

      let content: LatestState["content"] = "unknown";
      let expiresAt = 0;
      try {
        const proposal = this.#openings.proposals()
          .find((item) => item.proposalId === text(context.proposal_id));
        const invitation = this.#openings.invitation(attempt.attemptId);
        if (proposal) {
          expiresAt = proposal.expiresAt;
          if (invitation) {
            const revoked = !!this.#store.db.prepare(
              "SELECT 1 AS ok FROM replay_mark WHERE key = ? LIMIT 1",
            ).get(`content:${proposal.contentEventId}:${proposal.version}`);
            const withdrawn = revoked
              || (invitation.ineligibleReason !== null && invitation.ineligibleReason !== undefined)
              || ["withdrawn", "expired", "skipped"].includes(invitation.responseState);
            content = { eventId: proposal.contentEventId, version: proposal.version, withdrawn };
          }
        }
      } catch { content = "unknown"; }

      let policy: LatestState["policy"] = "unknown";
      if (snapshot && snapshot.muted === "unknown") policy = "unknown";
      else {
        policy = {
          revision: state.policyRevision,
          muted: snapshot ? snapshot.muted === true : false,
          expiresAt,
        };
      }
      return { authorization, binding, route, session, pendingInput, content, policy, now };
    } catch {
      return unknown();
    }
  }

  #hostRequestFor(
    attemptId: string, proposal: OpeningProposal, attempt: AttemptRecord, deliver: boolean,
  ): PublicationHostRequest {
    const context = this.#context(attemptId);
    return {
      attemptId,
      idempotencyKey: attempt.idempotencyKey,
      text: proposal.text,
      notice: {
        type: "lulu-opening", text: proposal.text,
        data: {
          id: attemptId, attemptId, proposalId: text(context?.proposal_id),
          contentEventId: proposal.contentEventId, effectiveVersion: proposal.version,
          idempotencyKey: attempt.idempotencyKey, kind: proposal.origin,
        },
      },
      deliver,
      routeRef: text(context?.route_ref) || null,
      generationRef: text(context?.generation_ref) || null,
      sessionId: text(context?.session_id) || null,
      contentEventId: proposal.contentEventId,
      effectiveVersion: proposal.version,
      origin: proposal.origin,
      target: text(context?.target),
      recipientRef: text(context?.recipient_ref) || null,
    };
  }

  async #consumeHostCall(args: {
    readonly attemptId: string; readonly proposalId: string; readonly proposal: OpeningProposal;
    readonly attemptBefore: AttemptRecord; readonly deliverFinal: boolean;
    readonly receipt: HostPostReceipt | null; readonly thrown: boolean;
    readonly hostSession: PublicationHostSession;
    readonly finalExternalDecision: OpeningExternalDecision | null;
    readonly finalExternalReason: string | null;
  }): Promise<{ finalAttempt: AttemptRecord; outcome: PublicationOutcome; reason: string | null }> {
    const {
      attemptId, proposalId, proposal, attemptBefore, deliverFinal, receipt, thrown, hostSession,
      finalExternalDecision, finalExternalReason,
    } = args;
    let finalAttempt = attemptBefore;
    let outcome: PublicationOutcome = "unknown";
    let reason: string | null = thrown ? "host_call_unknown" : null;
    if (!thrown && receipt) {
      const next = receiptLayers(receipt, deliverFinal, this.#ruleVersion === "c11@1.0");
      const routeSignal = !deliverFinal ? "not_requested"
        : receipt.status === "posted"
          ? (receipt.delivered === true ? "delivered_true" : receipt.delivered === false ? "delivered_false" : "unknown")
          : "unknown";
      const conclusive = receipt.status === "posted" || receipt.status === "skipped" || receipt.status === "failed";
      const applied = this.#store.transaction((tx) => {
        this.#ensure(tx.db, tx.now());
        const layers = this.#applyLayersTx(
          tx, attemptId, next, "host_receipt", "host_call", conclusive,
        );
        this.#setRouteSignalTx(tx, attemptId, routeSignal, "host_receipt", this.#now());
        return layers;
      });
      if (applied.attempt) finalAttempt = applied.attempt;
      this.#recordReceiptProvenance(attemptId, receipt, hostSession);
      if (receipt.suppressed === true) {
        this.recordSuppression({
          attemptId, trusted: true, evidenceRef: "host_receipt",
          ...(receipt.suppressionReason !== undefined ? { reason: receipt.suppressionReason } : {}),
        });
        const suppressedAttempt = this.#attempt(attemptId);
        if (suppressedAttempt) finalAttempt = suppressedAttempt;
      }
      if (receipt.status === "posted") {
        outcome = "published";
        reason = finalExternalDecision === "main_only_fallback" || finalExternalDecision === "not_requested"
          ? finalExternalReason : null;
        if (receipt.messageId !== undefined && applied.attempt) {
          const recorded = this.references.recordReference({
            attemptId, platformMessageId: receipt.messageId, trusted: true,
            provenance: "host_notice",
            ...(hostSession.channel !== undefined ? { channel: hostSession.channel } : {}),
            ...(hostSession.accountId !== undefined ? { accountId: hostSession.accountId } : {}),
          });
          if (recorded.outcome === "applied") {
            const attributed = this.#store.transaction((tx) => {
              this.#ensure(tx.db, tx.now());
              return this.#applyLayersTx(tx, attemptId, { attribution: "exact" }, "host_reference",
                recorded.reference?.referenceId ?? null, false);
            });
            if (attributed.attempt) finalAttempt = attributed.attempt;
          }
        }
      } else if (receipt.status === "skipped") {
        outcome = "skipped";
        reason = receipt.reason ?? "session-changed";
        if (this.#ruleVersion === "c11@1.0") {
          this.#openings.observeInvitation({ attemptId, observation: "not_visible", windowEnded: true, at: this.#now() });
        } else {
          this.#withdrawInvitationFor(attemptId, "skip_once");
        }
      } else {
        outcome = "failed";
        reason = receipt.stage + (receipt.reason ? ":" + receipt.reason : "");
      }
    } else if (!thrown && !receipt) {
      outcome = "unknown";
      reason = "host_call_unknown";
    }
    if (thrown) {
      const applied = this.#store.transaction((tx) => {
        this.#ensure(tx.db, tx.now());
        const layers = this.#applyLayersTx(tx, attemptId, {
          hostCall: "unknown", transcript: "unknown", channel: deliverFinal ? "unknown" : "not_requested",
        }, "host_receipt", "host_call_timeout", false);
        this.#setRouteSignalTx(tx, attemptId, deliverFinal ? "unknown" : "not_requested", "host_receipt", this.#now());
        return layers;
      });
      if (applied.attempt) finalAttempt = applied.attempt;
    }
    return { finalAttempt, outcome, reason };
  }

  // ---------------------- host queue pre-channel gate ------------------------

  /**
   * Lulu-owned check called by an isolated host patch immediately before the
   * real controlled channel call (phase `dispatch`) and before deciding
   * whether a queued recovery may proceed (phase `recovery`). Fail closed on
   * any missing/unknown guard or delivery state; never redirects old content.
   */
  async preDeliveryGate(input: PublicationPreDeliveryGateInput): Promise<PublicationPreDeliveryGateResult> {
    const deny = (
      reason: string, attemptId: string | null, reasons?: readonly string[], claimId: string | null = null,
    ): PublicationPreDeliveryGateResult => ({
      allow: false, reason, attemptId, claimId, ...(reasons ? { reasons } : {}),
    });
    const prefix = "plugin-notice:lulu:";
    if (typeof input?.deliveryKey !== "string" || !input.deliveryKey.startsWith(prefix)) {
      return deny("not_lulu_notice", null);
    }
    const idempotencyKey = input.deliveryKey.slice(prefix.length);
    const record = this.#store.attempts().find((item) => item.idempotencyKey === idempotencyKey);
    if (!record) return deny("attempt_unknown", null);
    const attemptId = record.attemptId;
    const stored = this.#guard.get(attemptId);
    if (!stored) return deny("guard_attempt_unknown", attemptId);
    if (stored.handoff === "unknown") return deny("guard_handoff_unknown", attemptId);
    if (stored.handoff !== "handed") return deny("guard_not_handed", attemptId);
    if (stored.state === "superseded") return deny("attempt_superseded", attemptId);
    if (stored.state === "blocked") {
      return deny("guard_blocked:" + stored.reasons.join(","), attemptId, stored.reasons);
    }

    const blockGuard = (reasons: readonly string[]): PublicationPreDeliveryGateResult => {
      const current = this.#guard.get(attemptId);
      if (current) {
        current.state = "blocked";
        current.reasons = [...reasons];
        current.claim = undefined;
        current.updatedAt = this.#now();
        try { this.#guard.store.put(current); } catch { /* the denial still fails closed */ }
      }
      return deny("guard:" + reasons.join(","), attemptId, reasons);
    };

    // Last-moment read of every mutable gate. The queued channel/account must
    // equal the frozen original route, so old content is never redirected.
    const latest = await this.#loadGuardLatest(stored.attempt);
    const evaluation = evaluateLatest(stored.attempt, latest);
    if (evaluation.decision !== "deliver") return blockGuard(evaluation.reasons);
    if (input.channel != null && stored.attempt.route.channel !== ""
      && input.channel !== stored.attempt.route.channel) {
      return blockGuard(["queued-channel-mismatch"]);
    }
    if (input.to != null && stored.attempt.route.to !== "" && input.to !== stored.attempt.route.to) {
      return blockGuard(["queued-target-mismatch"]);
    }
    if (input.accountId != null && stored.attempt.route.accountId !== ""
      && input.accountId !== stored.attempt.route.accountId) {
      return blockGuard(["queued-account-mismatch"]);
    }

    const phase = input.phase === "recovery" ? "recovery" : "dispatch";
    if (phase === "recovery") {
      const reviewed = await this.reviewBeforeDelivery(attemptId);
      if (reviewed.outcome !== "allowed") {
        return blockGuard([reviewed.reason ?? "review_denied"]);
      }
      return { allow: true, reason: null, attemptId, claimId: null };
    }
    const claimed = await this.claimPreDelivery(attemptId);
    if (claimed.outcome !== "allowed") {
      return blockGuard([claimed.reason ?? "claim_denied"]);
    }
    return { allow: true, reason: null, attemptId, claimId: claimed.claimId };
  }

  /** Guard-visible record for one attempt (used by tests/host diagnostics). */
  guardRecord(attemptId: string): StoredAttempt | undefined {
    return this.#guard.get(attemptId);
  }

  /**
   * Revalidate and hand a still-unhanded attempt at most once. Only an
   * attempt that was never given to the host can take this path; a handed or
   * unknown attempt is reconcile-only and never calls the host again.
   */
  async recoverHandoff(
    attemptId: string, input: { readonly signal?: AbortSignal } = {},
  ): Promise<PublicationResult> {
    const signal = input.signal ?? new AbortController().signal;
    const stored = this.#guard.get(attemptId);
    const context = this.#context(attemptId);
    const proposalId = text(context?.proposal_id);
    if (!stored) return finish(proposalId, { outcome: "blocked", reason: "guard_attempt_unknown", attemptId });
    if (stored.handoff !== "not_handed") {
      return finish(proposalId, {
        outcome: "blocked",
        reason: stored.handoff === "handed" ? "reconcile_only:already-handed-to-host" : "reconcile_only:handoff-state-unknown",
        attemptId, attempt: this.#attempt(attemptId) ?? null,
        layers: this.#attempt(attemptId) ? this.#layers(this.#attempt(attemptId)!) : null,
      });
    }
    if (stored.state === "superseded") {
      return finish(proposalId, { outcome: "blocked", reason: "reconcile_only:attempt-superseded", attemptId });
    }
    const attempt = this.#attempt(attemptId);
    if (!attempt || !context) {
      return finish(proposalId, { outcome: "blocked", reason: "attempt_context_unknown", attemptId });
    }
    if (attempt.state !== "handed_off") {
      return finish(proposalId, {
        outcome: "blocked",
        reason: attempt.state === "claimed" ? "attempt_not_prepared" : "already_" + attempt.state,
        attemptId, attempt, layers: this.#layers(attempt),
      });
    }
    if (attempt.hostCall === "posted" || attempt.hostCall === "failed" || attempt.hostCall === "skipped") {
      return finish(proposalId, {
        outcome: "blocked", reason: "reconcile_only:already-completed",
        attemptId, attempt, layers: this.#layers(attempt),
      });
    }
    if (attempt.hostCall === "unknown") {
      return finish(proposalId, {
        outcome: "blocked", reason: "reconcile_only:outcome-unknown",
        attemptId, attempt, layers: this.#layers(attempt),
      });
    }
    const proposal = this.#openings.proposals().find((item) => item.proposalId === proposalId);
    if (!proposal) {
      return finish(proposalId, { outcome: "blocked", reason: "content_unavailable", attemptId, attempt });
    }
    const request = this.#hostRequestFor(attemptId, proposal, attempt, true);
    let receipt: HostPostReceipt | null = null;
    let thrown = false;
    const decision = await this.#guard.handoff(attemptId, async () => {
      try {
        const result = await this.#host.post(request, signal);
        receipt = result;
        return result as unknown as import("../wechat/evidence.ts").HostReceipt;
      } catch (error) {
        thrown = true;
        throw error;
      }
    });
    if (decision.kind !== "handed") {
      return finish(proposalId, {
        outcome: "blocked", reason: "handoff_blocked:" + decision.reasons.join(","),
        attemptId, attempt: this.#attempt(attemptId) ?? attempt,
        layers: this.#layers(this.#attempt(attemptId) ?? attempt),
        externalRequested: true,
      });
    }
    const hostSession: PublicationHostSession = {
      sessionId: stored.attempt.sessionId,
      generationRef: text(context.generation_ref),
      routeRef: stored.attempt.route.routeRef ?? (text(context.route_ref) || null),
      deliveryApproved: true,
      channel: stored.attempt.route.channel || undefined,
      accountId: stored.attempt.route.accountId || undefined,
      routeRevision: stored.attempt.routeRevision,
    };
    const externalDecision = text(context.external_decision) as OpeningExternalDecision | "" ;
    const consumed = await this.#consumeHostCall({
      attemptId, proposalId, proposal, attemptBefore: attempt, deliverFinal: true,
      receipt, thrown, hostSession,
      finalExternalDecision: externalDecision === "" ? null : externalDecision,
      finalExternalReason: text(context.external_reason) || null,
    });
    const finalAttempt = consumed.finalAttempt;
    const finalContext = this.#context(attemptId);
    return finish(proposalId, {
      outcome: consumed.outcome, reason: consumed.reason, attemptId, attempt: finalAttempt,
      receipt, layers: this.#layers(finalAttempt), hostCalls: 1,
      externalRequested: true,
      delivered: finalAttempt.channel === "submitted" || finalAttempt.channel === "accepted",
      externalSubmitted: finalAttempt.channel === "submitted" || finalAttempt.channel === "accepted",
      routeSignal: finalContext ? text(finalContext.route_signal) || "unknown" : "unknown",
      visibility: finalContext ? text(finalContext.visibility) || "unknown" : "unknown",
      externalDecision: externalDecision === "" ? null : externalDecision,
      externalReason: text(context.external_reason) || null,
    });
  }

  /**
   * Revalidate every still-unhanded external attempt left by a previous
   * process. Handed/unknown attempts are skipped (reconcile-only); a valid
   * unhanded attempt is handed at most once through the same guard path.
   */
  async recoverPendingHandoffs(
    input: { readonly signal?: AbortSignal } = {},
  ): Promise<{ attempted: number; handed: number; blocked: number }> {
    let attempted = 0;
    let handed = 0;
    let blocked = 0;
    for (const stored of this.#guard.store.list()) {
      if (stored.handoff !== "not_handed" || stored.state === "superseded") continue;
      const attempt = this.#attempt(stored.attempt.attemptId);
      if (!attempt || attempt.state !== "handed_off" || attempt.hostCall !== "pending") continue;
      const meta = this.#context(stored.attempt.attemptId);
      if (!meta) continue;
      const requested = this.#store.db.prepare(
        "SELECT external_requested FROM publication_attempt_meta WHERE attempt_id = ?",
      ).get(stored.attempt.attemptId) as Row | undefined;
      if (count(requested?.external_requested) !== 1) continue;
      attempted += 1;
      try {
        const result = await this.recoverHandoff(stored.attempt.attemptId, input);
        if (result.outcome === "published") handed += 1;
        else blocked += 1;
      } catch {
        blocked += 1;
      }
    }
    return { attempted, handed, blocked };
  }

  #recordExternal(
    proposalId: string, attemptId: string | null, snapshot: OpeningExternalPolicySnapshot, recovery: boolean,
  ): OpeningExternalSyncResult | null {
    try {
      return this.#openings.recordExternalSync({
        proposalId, ...(attemptId !== null ? { attemptId } : {}), snapshot,
        at: this.#now(), mode: recovery ? "recovery" : "initial",
      });
    } catch {
      return null;
    }
  }

  #externalEvidence(
    result: OpeningExternalSyncResult, decision?: OpeningExternalDecision, reason?: string | null,
  ): PublicationExternalEvidence {
    return {
      decision: decision ?? result.decision, reason: reason === undefined ? result.reason : reason,
      checks: result.checks, observedAt: result.observedAt, recovery: result.recovery, snapshot: result.snapshot,
    };
  }

  #setExternalStateTx(
    tx: LayerTx, attemptId: string, decision: OpeningExternalDecision, reason: string | null,
    snapshot: OpeningExternalPolicySnapshot | null, recovery: boolean, at: number,
  ): boolean {
    const row = tx.db.prepare(
      "SELECT external_decision, external_reason FROM publication_attempt_context WHERE attempt_id = ?",
    ).get(attemptId) as Row | undefined;
    if (!row) return false;
    const snapshotJson = snapshot ? JSON.stringify(snapshot) : null;
    tx.db.prepare(`UPDATE publication_attempt_context SET external_decision = ?, external_reason = ?,
      external_snapshot_json = ?, external_checked_at = ?, external_recovery = ?, updated_at = ?
      WHERE attempt_id = ?`).run(decision, reason, snapshotJson, at, recovery ? 1 : 0, at, attemptId);
    const changed = text(row.external_decision) !== decision || (text(row.external_reason) || null) !== reason;
    if (changed) {
      this.#log(tx.db, attemptId, "external", decision, "external_policy", reason, true, at);
    }
    return changed;
  }

  #recordSuppressionTx(
    tx: LayerTx, attemptId: string, reason: string | null, evidenceRef: string | null, source: string, at: number,
  ): boolean {
    const row = tx.db.prepare(
      "SELECT suppressed, suppression_reason FROM publication_attempt_context WHERE attempt_id = ?",
    ).get(attemptId) as Row | undefined;
    if (!row) return false;
    const currentReason = row.suppression_reason === null || row.suppression_reason === undefined
      ? null : text(row.suppression_reason);
    if (count(row.suppressed) === 1 && currentReason === reason) return false;
    tx.db.prepare(`UPDATE publication_attempt_context SET suppressed = 1, suppression_reason = ?,
      updated_at = ? WHERE attempt_id = ?`).run(reason, at, attemptId);
    this.#log(tx.db, attemptId, "suppression", "true", source, evidenceRef, true, at);
    return true;
  }

  // ------------------------------ publication --------------------------------

  async publish(proposalId: string, input: PublicationPublishInput = {}): Promise<PublicationResult> {
    const signal = input.signal ?? new AbortController().signal;
    const now = this.#now();
    this.#openings.sweepExpired(now);
    const proposal = this.#openings.proposals().find((item) => item.proposalId === proposalId);
    if (!proposal) return finish(proposalId, { outcome: "blocked", reason: "proposal_not_found" });
    if (proposal.state !== "proposed") {
      return finish(proposalId, { outcome: "blocked", reason: "proposal_" + proposal.state });
    }
    if (now >= proposal.expiresAt) {
      this.#discard(proposalId, "proposal_expired");
      return finish(proposalId, { outcome: "blocked", reason: "proposal_expired" });
    }
    const candidate = proposal.snapshot.candidate;
    if (proposal.bindingEpoch !== this.#store.bindingEpoch || candidate.bindingEpoch !== this.#store.bindingEpoch) {
      return finish(proposalId, { outcome: "blocked", reason: "wrong_binding" });
    }
    if (!this.#candidateCurrent(proposal.candidateId, proposal.version, proposal.contentEventId)) {
      return finish(proposalId, { outcome: "blocked", reason: "candidate_not_current" });
    }
    if (signal.aborted) {
      this.#discard(proposalId, "cancelled_before_claim");
      return finish(proposalId, { outcome: "cancelled_before_call", reason: "cancelled_before_claim" });
    }
    // A caller-supplied snapshot is accepted only for this initial pre-check;
    // every later gate re-reads the host timing port.
    const timing = input.timing ?? await this.#freshTiming(signal);
    if (!timing) return finish(proposalId, { outcome: "blocked", reason: "attention_unknown" });
    const preflight = this.#openings.checkVerification(proposalId, now, timing);
    if (!preflight.allowed) {
      const reason = preflight.reason ?? "verification_denied";
      const discard = this.#discardOn(reason);
      if (discard) this.#discard(proposalId, reason);
      return finish(proposalId, { outcome: discard ? "discarded" : "blocked", reason });
    }

    let externalRequested = input.external === true;
    let policyEval: OpeningExternalSyncResult | null = null;
    let externalDecision: OpeningExternalDecision | null = null;
    let externalReason: string | null = null;
    let externalEvidence: PublicationExternalEvidence | null = null;
    if (this.#externalPolicy) {
      // Decisions 08/09: evaluate the independent permission/eligibility/
      // readiness/binding/listener/health/pet facts before any read, review,
      // placeholder or count. A confirmed deferral keeps the proposal and
      // candidate re-evaluable and spends nothing.
      const snapshot = await this.#freshExternalPolicy(proposalId, null, signal);
      policyEval = snapshot ? this.#evaluateExternal(proposalId, null, snapshot, false) : null;
      if (!policyEval) {
        const evidence: PublicationExternalEvidence = {
          decision: "deferred_pending_recheck", reason: "policy_unknown", checks: { policy: "unavailable" },
          observedAt: null, recovery: false, snapshot: null,
        };
        return finish(proposalId, {
          outcome: "blocked", reason: "external_policy_unknown", externalRequested: false,
          externalDecision: "deferred_pending_recheck", externalReason: "policy_unknown", external: evidence,
        });
      }
      // Persist the pre-claim decision on the proposal for host/W12 visibility.
      this.#recordExternal(proposalId, null, policyEval.snapshot!, false);
      externalDecision = policyEval.decision;
      externalReason = policyEval.reason;
      externalEvidence = this.#externalEvidence(policyEval);
      externalRequested = policyEval.decision !== "not_requested";
      if (policyEval.decision === "deferred_pending_recheck" || policyEval.decision === "blocked") {
        return finish(proposalId, {
          outcome: "blocked", reason: policyEval.reason ?? ("external_" + policyEval.decision),
          externalRequested, externalDecision, externalReason, external: externalEvidence,
        });
      }
    }
    let reads = 0;

    // Every necessary original is re-read through W07 before wording review.
    // W10's verification plan counts unique (sourceId, version) reads, so the
    // same duplicate reference must not be re-read (and charged) twice here.
    const seenReads = new Set<string>();
    const requiredReads = candidate.requiredReads.filter((read) => {
      const key = read.sourceId + "\n" + read.version;
      if (seenReads.has(key)) return false;
      seenReads.add(key);
      return true;
    });
    if (candidate.factual && requiredReads.length === 0) {
      this.#discard(proposalId, "original_required");
      return finish(proposalId, { outcome: "discarded", reason: "original_required", externalRequested });
    }
    const verifiedRecords: { sourceId: string; version: string; record: SourceRecord }[] = [];
    if (requiredReads.length > 0) {
      if (!this.#recheck || !this.#resolveSource) {
        this.#discard(proposalId, "recheck_unavailable");
        return finish(proposalId, { outcome: "discarded", reason: "recheck_unavailable", externalRequested });
      }
      const quotes = this.#requiredQuotes?.(proposal, requiredReads) ?? {};
      for (const read of requiredReads) {
        if (signal.aborted) {
          this.#discard(proposalId, "cancelled_before_claim");
          return finish(proposalId, { outcome: "cancelled_before_call", reason: "cancelled_before_claim", reads, externalRequested });
        }
        const known = this.#resolveSource(read);
        if (!known || known.sourceId !== read.sourceId || known.version !== read.version
          || candidate.sourceVersions[read.sourceId] !== read.version) {
          this.#discard(proposalId, "source_version_invalid");
          return finish(proposalId, { outcome: "discarded", reason: "source_version_invalid", reads, externalRequested });
        }
        let result: SourceRecheckResult;
        try {
          result = await this.#recheck({
            known, roundId: "publication:" + proposalId, requiredQuotes: quotes[read.sourceId] ?? [],
            target: candidate.target, contentKey: proposal.contentKey,
          }, signal);
        } catch {
          this.#discard(proposalId, "recheck_unavailable");
          return finish(proposalId, { outcome: "discarded", reason: "recheck_unavailable", reads, externalRequested });
        }
        reads += 1;
        if (signal.aborted) {
          this.#discard(proposalId, "cancelled_before_claim");
          return finish(proposalId, { outcome: "cancelled_before_call", reason: "cancelled_before_claim", reads, externalRequested });
        }
        // A fresh record can carry a changed publisher, official duty/scope,
        // origin family or lineage while its body version stays equal. Feed
        // that current qualification back to W08 so claims, findings and
        // evidence are recomputed instead of retaining the old affirmative.
        const freshRecord = result.record;
        const qualificationChanges = freshRecord ? sourceQualificationChanges(known, freshRecord) : [];
        if (freshRecord && (freshRecord.version !== known.version || qualificationChanges.length > 0)) {
          this.#applyFreshSource(freshRecord, known);
        }
        if (!result.usable || result.decision !== "verified" || result.record?.version !== read.version) {
          const why = result.reason ?? result.decision;
          this.#discard(proposalId, "recheck_" + (result.invalidatesDraft ? "invalidated" : result.decision));
          return finish(proposalId, {
            outcome: "discarded", reason: "recheck:" + why, reads, externalRequested,
          });
        }
        if (qualificationChanges.length > 0) {
          this.#discard(proposalId, "recheck_invalidated");
          return finish(proposalId, {
            outcome: "discarded", reason: "recheck:source_qualification_changed", reads, externalRequested,
          });
        }
        if (!isSourceIdentityQualified(result.record)) {
          this.#discard(proposalId, "recheck_identity_missing");
          return finish(proposalId, {
            outcome: "discarded", reason: "recheck:source_identity_missing", reads, externalRequested,
          });
        }
        verifiedRecords.push({ sourceId: read.sourceId, version: read.version, record: result.record });
      }
    }

    if (signal.aborted) {
      this.#discard(proposalId, "cancelled_before_claim");
      return finish(proposalId, {
        outcome: "cancelled_before_call", reason: "cancelled_before_claim", reads, externalRequested,
      });
    }

    // One independent wording/evidence review through the existing model path.
    const verifyUnits = Math.max(1, proposal.snapshot.verification.openingModelUnits);
    const verifyKey = { jobId: "publication:" + proposalId, stepId: "verify", meter: "opening_model" as const };
    const reserved = this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      ensureBudget(tx, this.#budget);
      const result = reserve(tx, { ...verifyKey, kind: "publication_verify", count: verifyUnits }, this.#budget);
      if (result.outcome !== "applied") return { ok: false as const, result };
      const started = start(tx, verifyKey, this.#budget);
      return started.outcome === "applied"
        ? { ok: true as const, result }
        : { ok: false as const, result: started };
    });
    if (!reserved.ok) {
      const why = ("reason" in reserved.result && reserved.result.reason) || "verify_budget_denied";
      const reason = "verify_budget:" + why;
      if (why.startsWith("limit_") || why === "step_released") this.#discard(proposalId, reason);
      return finish(proposalId, {
        outcome: "blocked", reason, reads, externalRequested,
      });
    }
    const view: PublicationReviewView = {
      candidate: {
        contentEventId: proposal.contentEventId, version: proposal.version,
        title: candidate.title, body: candidate.body, target: candidate.target, origin: proposal.origin,
      },
      text: proposal.text,
      evidence: verifiedRecords.map(({ record }): PublicationReviewEvidence => ({
        sourceId: record.sourceId, version: record.version, url: record.canonicalUrl,
        excerpt: record.excerpt, quotes: record.quotes.map((quote) => quote.text),
      })),
    };
    let verdict: { grounded: boolean };
    try {
      verdict = await verifyPublication(this.#model, view, signal);
    } catch {
      this.#store.transaction((tx) => {
        this.#ensure(tx.db, tx.now());
        settle(tx, { ...verifyKey, outcome: "failed", reason: signal.aborted ? "aborted" : "verify_failed" }, this.#budget);
      });
      if (signal.aborted) {
        this.#discard(proposalId, "cancelled_before_claim");
        return finish(proposalId, {
          outcome: "cancelled_before_call", reason: "cancelled_before_claim", reads, verifyModelCalls: 1, externalRequested,
        });
      }
      this.#discard(proposalId, "verify_unavailable");
      return finish(proposalId, {
        outcome: "discarded", reason: "verify_unavailable", reads, verifyModelCalls: 1, externalRequested,
      });
    }
    this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      settle(tx, { ...verifyKey, outcome: "accepted", reason: verdict.grounded ? null : "not_grounded" }, this.#budget);
    });
    if (!verdict.grounded) {
      this.#discard(proposalId, "not_grounded");
      return finish(proposalId, {
        outcome: "discarded", reason: "not_grounded", reads, verifyModelCalls: 1, externalRequested,
      });
    }

    if (signal.aborted) {
      this.#discard(proposalId, "cancelled_before_claim");
      return finish(proposalId, {
        outcome: "cancelled_before_call", reason: "cancelled_before_claim", reads, verifyModelCalls: 1, externalRequested,
      });
    }
    // Re-evaluate attention/quiet/owner activity at the last moment before
    // the E boundary. The model and re-read units spent by this attempt are
    // declared as consumed so the quota check does not demand them twice.
    const afterTiming = await this.#freshTiming(signal);
    if (signal.aborted) {
      this.#discard(proposalId, "cancelled_before_claim");
      return finish(proposalId, {
        outcome: "cancelled_before_call", reason: "cancelled_before_claim", reads, verifyModelCalls: 1, externalRequested,
      });
    }
    if (!afterTiming) {
      return finish(proposalId, {
        outcome: "blocked", reason: "attention_unknown", reads, verifyModelCalls: 1, externalRequested,
      });
    }
    const after = this.#openings.checkVerification(proposalId, this.#now(), afterTiming, {
      consumed: { openingModelUnits: verifyUnits, externalReadUnits: reads },
    });
    if (!after.allowed) {
      const reason = after.reason ?? "verification_denied";
      const discard = this.#discardOn(reason);
      if (discard) this.#discard(proposalId, reason);
      return finish(proposalId, {
        outcome: discard ? "discarded" : "blocked", reason, reads, verifyModelCalls: 1, externalRequested,
      });
    }

    const hostSession = await this.#host.current(signal);
    if (signal.aborted) {
      this.#discard(proposalId, "cancelled_before_claim");
      return finish(proposalId, {
        outcome: "cancelled_before_call", reason: "cancelled_before_claim", reads, verifyModelCalls: 1, externalRequested,
      });
    }
    if (!hostSession) {
      return finish(proposalId, {
        outcome: "blocked", reason: "host_session_unknown", reads, verifyModelCalls: 1, externalRequested,
      });
    }
    const expectedRoute = proposal.snapshot.route?.routeRef ?? null;
    const externalEnabled = this.#externalDelivery === "enabled" && hostSession.deliveryApproved
      && hostSession.routeRef !== null;
    let deliver = false;
    let policyRouteProblem: string | null = null;
    if (policyEval) {
      // The policy can only ask for the same selected opening to be synced.
      // The production default (closed) and an unproven host route downgrade
      // to the main session; they never queue a later backfill.
      if (policyEval.decision === "sync") {
        if (this.#externalDelivery !== "enabled") {
          externalDecision = "main_only_fallback";
          externalReason = "external_delivery_closed";
        } else if (!hostSession.deliveryApproved || hostSession.routeRef === null) {
          externalDecision = "main_only_fallback";
          externalReason = "host_delivery_unproven";
        } else if (expectedRoute !== null && hostSession.routeRef !== expectedRoute) {
          // A proven but different route must never receive the old content.
          policyRouteProblem = "route_changed";
        } else {
          deliver = true;
        }
      }
      if (externalEvidence) {
        externalEvidence = {
          ...externalEvidence, decision: externalDecision ?? externalEvidence.decision,
          reason: externalReason,
        };
      }
    } else {
      // Legacy no-policy path keeps its unconditional proposal-route safety
      // check. The injected policy path only checks the WeChat route when it
      // would actually sync (or has a proven different route); not_requested
      // and main_only_fallback need no WeChat binding/route at all.
      if (expectedRoute !== null && hostSession.routeRef !== expectedRoute) {
        this.#discard(proposalId, "route_changed");
        return finish(proposalId, {
          outcome: "blocked", reason: "route_changed", reads, verifyModelCalls: 1, externalRequested,
        });
      }
      const legacyRequested = input.external === true;
      deliver = legacyRequested && externalEnabled;
      externalDecision = legacyRequested
        ? (deliver ? "sync" : "main_only_fallback")
        : "not_requested";
      externalReason = legacyRequested && !deliver
        ? (this.#externalDelivery !== "enabled" ? "external_delivery_closed" : "host_delivery_unproven")
        : null;
      externalEvidence = {
        decision: externalDecision, reason: externalReason, checks: {}, observedAt: null,
        recovery: false, snapshot: null,
      };
    }
    if (policyRouteProblem !== null) {
      this.#discard(proposalId, policyRouteProblem);
      return finish(proposalId, {
        outcome: "blocked", reason: policyRouteProblem, reads, verifyModelCalls: 1, externalRequested,
        externalDecision, externalReason,
        external: externalEvidence,
      });
    }
    const externalFallback = externalDecision === "main_only_fallback" && !deliver;

    // ---- E boundary: one short W01 transaction --------------------------------
    const pinnedState = this.#store.state();
    const pinned = { inputSeq: pinnedState.inputSeq, processedSeq: pinnedState.processedSeq };
    const dayId = this.#store.transaction((tx) => usage(tx, {}, this.#budget).activeDayId);
    if (!dayId) {
      return finish(proposalId, {
        outcome: "blocked", reason: "budget_day_unavailable", reads, verifyModelCalls: 1, externalRequested,
        externalFallback,
      });
    }
    const substanceKey = "sub:" + sha256(JSON.stringify([
      "lulu.publication.substance.v1", this.#store.bindingEpoch, proposal.contentKey, candidate.target,
    ]));
    const attemptId = "att:" + sha256(JSON.stringify([
      "lulu.publication.attempt.v1", this.#store.scopeRef, this.#store.bindingEpoch,
      proposal.contentEventId, proposal.version, substanceKey,
    ]));
    const idempotencyKey = "lulu-opening:" + sha256(JSON.stringify([
      "lulu.publication.idempotency.v1", this.#store.scopeRef, this.#store.bindingEpoch,
      proposal.contentEventId, proposal.version, substanceKey,
    ]));
    const claimNow = this.#now();
    const routeRevision = hostSession.routeRevision === undefined ? "unknown" : String(hostSession.routeRevision);
    const channelBindingRef = hostSession.channel !== undefined && hostSession.accountId !== undefined
      ? publicationChannelBindingRef(hostSession.channel, hostSession.accountId) : null;
    const claimCtx: ClaimContext = {
      proposalId, contentEventId: proposal.contentEventId, effectiveVersion: proposal.version,
      substanceKey, sessionEpoch: proposal.sessionEpoch, target: candidate.target,
      contentKey: proposal.contentKey, requiredGrants: candidate.requiredGrants,
      proposalCreatedAt: proposal.createdAt, pinned, dayId, now: claimNow, timing,
      scopeRef: this.#store.scopeRef, bindingEpoch: this.#store.bindingEpoch,
      routeRevision, policyRevision: pinnedState.policyRevision, inputSeq: pinnedState.inputSeq,
      sessionId: hostSession.sessionId, generationRef: hostSession.generationRef,
      routeRef: hostSession.routeRef, requiredGrantsJson: JSON.stringify(candidate.requiredGrants),
    };
    type ClaimOutcome =
      | { readonly kind: "claim"; readonly result: ReturnType<typeof claimBudgetedAttempt> }
      | { readonly kind: "rollback"; readonly reason: string };
    let claimOutcome: ClaimOutcome;
    try {
      claimOutcome = this.#store.transaction((tx) => {
        this.#ensure(tx.db, tx.now());
        const result = claimBudgetedAttempt(this.#store, {
          attemptId, contentEventId: proposal.contentEventId, effectiveVersion: proposal.version,
          substanceKey, routeRef: hostSession.routeRef, dayId, idempotencyKey, deliveryRequested: deliver,
          budget: { jobId: attemptId, stepId: "attempt" },
        }, {
          config: this.#budget,
          recheck: (inner) => this.#claimRecheck(inner, claimCtx),
        });
        if (result.outcome !== "applied" || !result.attempt) {
          return { kind: "claim" as const, result };
        }
        // W10 consumes the disposable proposal and links the same attempt in
        // the same outer transaction. A failure rolls back the claim+charge.
        const linked = this.#openings.recordAttempt({
          attemptId, proposalId, at: claimNow, state: "claimed",
          budgetRef: attemptId + ":attempt:opening_attempt",
          routeRevision, channelBindingRef,
        });
        if (linked.outcome !== "applied" && linked.outcome !== "duplicate") {
          throw new PublicationRollback(linked.reason ?? "attempt_link_failed");
        }
        tx.db.prepare(`INSERT INTO publication_attempt_meta
          (attempt_id, proposal_id, delivery_requested, external_requested, verify_budget_ref, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?)
          ON CONFLICT(attempt_id) DO UPDATE SET updated_at = excluded.updated_at`).run(
          attemptId, proposalId, deliver ? 1 : 0, deliver ? 1 : 0,
          verifyKey.jobId + ":" + verifyKey.stepId + ":" + verifyKey.meter, claimNow, claimNow,
        );
        tx.db.prepare(`INSERT INTO publication_attempt_context
          (attempt_id, proposal_id, scope_ref, binding_epoch, route_revision, policy_revision, session_epoch,
           session_id, generation_ref, route_ref, input_seq, day_id, content_event_id, effective_version,
           target, content_key, recipient_ref, required_grants_json, route_signal, visibility,
           external_decision, external_reason, external_snapshot_json, external_checked_at, external_recovery,
           created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(attempt_id) DO UPDATE SET updated_at = excluded.updated_at`).run(
          attemptId, proposalId, claimCtx.scopeRef, claimCtx.bindingEpoch, claimCtx.routeRevision,
          claimCtx.policyRevision, claimCtx.sessionEpoch, claimCtx.sessionId, claimCtx.generationRef,
          claimCtx.routeRef, claimCtx.inputSeq, dayId, claimCtx.contentEventId, claimCtx.effectiveVersion,
          claimCtx.target, claimCtx.contentKey, candidate.recipientRef,
          claimCtx.requiredGrantsJson,
          deliver ? "pending" : "not_requested", "unknown",
          externalDecision, externalReason,
          policyEval?.snapshot ? JSON.stringify(policyEval.snapshot) : null, claimNow, 0,
          claimNow, claimNow,
        );
        return { kind: "claim" as const, result };
      });
    } catch (error) {
      if (error instanceof PublicationRollback) {
        return finish(proposalId, {
          outcome: "blocked", reason: error.reason, reads, verifyModelCalls: 1, externalRequested, externalFallback,
        });
      }
      return finish(proposalId, {
        outcome: "blocked", reason: "claim_unavailable", reads, verifyModelCalls: 1, externalRequested, externalFallback,
      });
    }
    const claim = claimOutcome.result;
    if (claim.outcome !== "applied" || !claim.attempt) {
      if (claim.outcome === "duplicate") this.#discard(proposalId, "attempt_exists");
      if (claim.outcome === "denied" && claim.reason === "replay_blocked") this.#discard(proposalId, "replay_blocked");
      const outcome: PublicationOutcome = claim.outcome === "duplicate" ? "duplicate" : "blocked";
      return finish(proposalId, {
        outcome, reason: claim.reason ?? claim.outcome, attemptId: claim.attempt?.attemptId ?? attemptId,
        attempt: claim.attempt, layers: claim.attempt ? this.#layers(claim.attempt) : null,
        reads, verifyModelCalls: 1, externalRequested, externalFallback,
      });
    }
    const claimedAttempt = claim.attempt;
    if (policyEval && externalDecision === policyEval.decision) {
      // Attach the pre-handoff policy decision to the original attempt. This
      // is observability only; it never creates another attempt or count.
      this.#recordExternal(proposalId, attemptId, policyEval.snapshot!, false);
    }

    // ---- final local + route check before the irreversible handoff ----------
    const hostNow = await this.#host.current(signal);
    // The last host timing read happens after the placeholder and immediately
    // before the handoff transaction; `#timing` is never the earlier snapshot.
    const callTiming = await this.#freshTiming(signal);
    // Decisions 08/09: the last look immediately before the irreversible
    // handoff. Fresh facts can only keep sync, fall back to main-only or
    // cancel; a main-only attempt is never upgraded to a later backfill.
    const finalPolicySnapshot = this.#externalPolicy
      ? await this.#freshExternalPolicy(proposalId, attemptId, signal) : null;
    const finalPolicyEval = finalPolicySnapshot
      ? this.#evaluateExternal(proposalId, attemptId, finalPolicySnapshot, true) : null;
    const expectedRevision = routeRevision === "unknown" ? null : routeRevision;
    const currentRevision = hostNow?.routeRevision === undefined ? null : String(hostNow.routeRevision);
    const routeRevisionProblem = expectedRevision === null ? null
      : currentRevision === null || currentRevision !== expectedRevision ? "route_changed" : null;
    // Legacy (no policy) keeps its unconditional route safety check. With an
    // injected policy, the WeChat route only matters when this attempt is
    // actually going to sync externally; main-only/not_requested publication
    // is not blocked by a WeChat route change.
    const routeCheckRequired = policyEval === null || deliver;
    const routeProblem = (hostNow === null
      ? "host_session_unknown"
      : hostNow.sessionId !== hostSession.sessionId || hostNow.generationRef !== hostSession.generationRef
        ? "session_changed"
        : routeCheckRequired && expectedRoute !== null && hostNow.routeRef !== expectedRoute ? "route_changed"
          : routeCheckRequired ? routeRevisionProblem : null);
    let deliverFinal = deliver;
    let finalExternalDecision: OpeningExternalDecision | null = externalDecision;
    let finalExternalReason: string | null = externalReason;
    const cancelled = this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      const now = this.#now();
      let reason: string | null = signal.aborted ? "cancelled" : routeProblem ?? this.#preCallProblem(tx, claimCtx, now);
      if (reason === null && callTiming === null) reason = "attention_unknown";
      if (reason === null && callTiming !== null) {
        const timing = this.#openings.checkPreCallTiming(proposalId, now, callTiming);
        if (!timing.allowed) reason = timing.reason ?? "timing_denied";
      }
      let downgraded = false;
      if (reason === null && this.#externalPolicy) {
        if (!finalPolicyEval) {
          reason = "external_policy_unknown";
        } else if (deliver) {
          if (finalPolicyEval.decision === "sync") {
            finalExternalDecision = "sync";
            finalExternalReason = finalPolicyEval.reason;
          } else if (finalPolicyEval.decision === "main_only_fallback") {
            // Confirmed WeChat unavailability with a fresh online pet: the
            // same attempt/placeholder continues in the main session only,
            // and is never queued for a later backfill.
            deliverFinal = false;
            downgraded = true;
            finalExternalDecision = "main_only_fallback";
            finalExternalReason = finalPolicyEval.reason ?? "wechat_unavailable";
          } else {
            reason = "external_" + finalPolicyEval.decision
              + (finalPolicyEval.reason ? ":" + finalPolicyEval.reason : "");
          }
        } else if (finalPolicyEval.decision === "main_only_fallback"
          || finalPolicyEval.decision === "not_requested") {
          // A main-only/not_requested attempt can remain main-only; this never
          // upgrades it to external delivery.
          finalExternalDecision = finalPolicyEval.decision;
          finalExternalReason = finalPolicyEval.reason;
        } else if (finalPolicyEval.decision !== "sync") {
          // Fresh blocking/deferral decisions also stop an already-planned
          // main-session call (for example pet went offline or mute enabled).
          reason = "external_" + finalPolicyEval.decision
            + (finalPolicyEval.reason ? ":" + finalPolicyEval.reason : "");
        }
      }
      if (reason) {
        tx.cancelAttemptBeforeCall(attemptId, reason);
        this.#log(tx.db, attemptId, "host_call", "skipped", "pre_call_recheck", reason, true, now);
        return { ok: false as const, reason };
      }
      const handed = tx.recordAttemptReceipt({ attemptId, state: "handed_off" });
      if (handed.outcome !== "applied") return { ok: false as const, reason: handed.reason ?? "handoff_failed" };
      if (downgraded) {
        tx.db.prepare(`UPDATE publication_attempt_meta SET delivery_requested = 0, external_requested = 0,
          updated_at = ? WHERE attempt_id = ?`)
          .run(now, attemptId);
        this.#applyLayersTx(tx, attemptId, { channel: "not_requested" }, "pre_call_fallback", null, false, now);
        this.#setRouteSignalTx(tx, attemptId, "not_requested", "pre_call_fallback", now);
      }
      this.#setExternalStateTx(
        tx, attemptId, finalExternalDecision ?? "not_requested", finalExternalReason,
        finalPolicyEval?.snapshot ?? policyEval?.snapshot ?? null, true, now,
      );
      this.#log(tx.db, attemptId, "host_call", "pending", "handoff", null, true, now);
      return { ok: true as const, reason: null };
    });
    if (!cancelled.ok) {
      // The final tx may have rolled back the cancel? It does not throw; the
      // attempt row is read again for the authoritative layers.
      let attempt = this.#attempt(attemptId) ?? claimedAttempt;
      if (attempt.state === "claimed") {
        const lateCancel = this.#store.cancelAttemptBeforeCall(attemptId, cancelled.reason ?? "cancelled");
        if (lateCancel.outcome === "applied" && lateCancel.attempt) attempt = lateCancel.attempt;
      }
      if (attempt.state === "cancelled_before_call") {
        this.#withdrawInvitationFor(attemptId, "withdrawn");
      }
      return finish(proposalId, {
        outcome: "cancelled_before_call", reason: cancelled.reason, attemptId, attempt,
        layers: this.#layers(attempt), reads, verifyModelCalls: 1, externalRequested, externalFallback,
        routeSignal: text(this.#context(attemptId)?.route_signal) || "unknown",
        visibility: text(this.#context(attemptId)?.visibility) || "unknown",
        externalDecision: finalExternalDecision, externalReason: finalExternalReason,
        external: externalEvidence ? {
          ...externalEvidence, decision: finalExternalDecision ?? externalEvidence.decision,
          reason: finalExternalReason,
        } : null,
      });
    }
    if (finalPolicyEval && deliver) {
      // Persist the last-look decision on the original attempt (same attempt;
      // this is not a new selection, placeholder or count).
      this.#recordExternal(proposalId, attemptId, finalPolicyEval.snapshot!, true);
    }

    // ---- one host publication call, after the handoff ----------------------
    const attemptBefore = this.#attempt(attemptId) ?? claimedAttempt;
    let receipt: HostPostReceipt | null = null;
    let thrown = false;
    let handoffBlocked: string | null = null;
    const request = this.#hostRequestFor(attemptId, proposal, attemptBefore, deliverFinal);
    if (deliverFinal) {
      // Persist the guard's original-attempt identity once, then let the guard
      // perform the last revalidation and atomically mark the attempt handed
      // immediately before the real host notification call.
      if (!this.#guard.get(attemptId)) {
        try {
          this.#guard.add(this.#guardAttemptFor(
            attemptId, idempotencyKey, proposal, hostSession, true, policyEval?.snapshot ?? null,
          ));
        } catch { /* an existing record is authoritative; never recreate it */ }
      }
      const decision = await this.#guard.handoff(attemptId, async () => {
        try {
          const result = await this.#host.post(request, signal);
          receipt = result;
          return result as unknown as import("../wechat/evidence.ts").HostReceipt;
        } catch (error) {
          thrown = true;
          throw error;
        }
      });
      if (decision.kind !== "handed") {
        handoffBlocked = (decision.kind === "block" ? "handoff_blocked:" : "reconcile_only:")
          + decision.reasons.join(",");
      }
    } else {
      try {
        receipt = await this.#host.post(request, signal);
      } catch {
        thrown = true;
      }
    }
    if (handoffBlocked !== null) {
      // The host was never called. The W01 attempt stays handed_off/pending
      // with the guard still not_handed so a later recoverHandoff can
      // revalidate it; a handed/unknown guard result is reconcile-only.
      const attempt = this.#attempt(attemptId) ?? attemptBefore;
      return finish(proposalId, {
        outcome: "blocked", reason: handoffBlocked, attemptId, attempt,
        layers: this.#layers(attempt), reads, verifyModelCalls: 1,
        externalRequested, externalFallback,
        routeSignal: text(this.#context(attemptId)?.route_signal) || "unknown",
        visibility: text(this.#context(attemptId)?.visibility) || "unknown",
        externalDecision: finalExternalDecision, externalReason: finalExternalReason,
        external: externalEvidence ? {
          ...externalEvidence, decision: finalExternalDecision ?? externalEvidence.decision,
          reason: finalExternalReason,
        } : null,
      });
    }
    const consumed = await this.#consumeHostCall({
      attemptId, proposalId, proposal, attemptBefore, deliverFinal, receipt, thrown, hostSession,
      finalExternalDecision, finalExternalReason,
    });
    const finalAttempt = consumed.finalAttempt;
    const outcome = consumed.outcome;
    const reason = consumed.reason;
    // The pre-channel host hook reserves the delivery claim immediately before
    // the real transport call. Once reserved it is never released implicitly:
    // a later process sees `claimed` and reconciles instead of resending.
    if (deliverFinal) {
      const claimContext = this.#context(attemptId);
      if (text(claimContext?.delivery_claim_state) === "claimed" && text(claimContext?.delivery_claim_id) !== "") {
        try { this.finishDeliveryClaim(attemptId, text(claimContext?.delivery_claim_id)); } catch { /* conservative */ }
      }
    }
    const finalContext = this.#context(attemptId);
    return finish(proposalId, {
      outcome, reason, attemptId, attempt: finalAttempt, receipt, layers: this.#layers(finalAttempt),
      hostCalls: 1, reads, verifyModelCalls: 1, externalRequested, externalFallback,
      delivered: finalAttempt.channel === "submitted" || finalAttempt.channel === "accepted",
      externalSubmitted: finalAttempt.channel === "submitted" || finalAttempt.channel === "accepted",
      routeSignal: finalContext ? text(finalContext.route_signal) || "unknown" : "unknown",
      visibility: finalContext ? text(finalContext.visibility) || "unknown" : "unknown",
      externalDecision: finalExternalDecision, externalReason: finalExternalReason,
      external: externalEvidence ? {
        ...externalEvidence, decision: finalExternalDecision ?? externalEvidence.decision,
        reason: finalExternalReason,
      } : null,
    });
  }

  #candidateCurrent(candidateId: string, version: string, contentEventId: string): boolean {
    return this.#openings.candidates({ state: "current" })
      .some((item) => item.candidateId === candidateId && item.version === version
        && item.contentEventId === contentEventId);
  }

  #discard(proposalId: string, reason: string): void {
    try {
      this.#openings.withdrawProposal(proposalId, reason);
    } catch { /* the proposal state is advisory; a retry still hits claim uniqueness */ }
  }

  #applyFreshSource(record: SourceRecord, previous: SourceRecord): void {
    try {
      if (this.#revalidateSource) this.#revalidateSource(record, previous);
      else revalidateResearchSource(this.#store, record, { now: this.#now() });
    } catch {
      // Recompute is best-effort here; this publication attempt is already
      // rejected by the qualification/version check below.
    }
  }

  #discardOn(reason: string): boolean {
    // Timing-ish refusals may recover before the proposal TTL; every source,
    // authority, budget or object invalidation discards the draft.
    return !(reason.startsWith("attention_") || reason.startsWith("quiet") || reason.startsWith("busy")
      || reason.startsWith("interval") || reason.startsWith("cooldown") || reason.startsWith("idle")
      || reason === "owner_active" || reason === "activity_unknown" || reason.startsWith("timing_avoid")
      || reason === "outside_read_window");
  }

  #claimRecheck(tx: LayerTx, ctx: ClaimContext): RecheckResult {
    const deny = (reason: string, outcome: RecheckResult["outcome"] = "denied"): RecheckResult => ({ allowed: false, reason, outcome });
    const state = tx.state();
    if (state.bindingEpoch !== this.#store.bindingEpoch) return deny("wrong_binding");
    if (state.sessionEpoch !== ctx.sessionEpoch) return deny("wrong_session");
    if (state.inputSeq !== ctx.pinned.inputSeq || state.processedSeq !== ctx.pinned.processedSeq) {
      return deny("new_input", "held");
    }
    if (tx.pendingInputCount() > 0) return deny("pending_input", "held");
    if (tx.inboundEvents().some((event) => event.receivedAt > ctx.proposalCreatedAt)) return deny("new_input", "held");
    for (const hold of tx.holds()) {
      if (holdApplies(hold, ctx.target, ctx.now)) return deny("hold_active:" + hold.reason, "held");
    }
    for (const grant of ctx.requiredGrants) {
      const decision = this.#controls.evaluate({
        target: grant.target, purpose: grant.purpose, contentKey: ctx.contentKey, now: ctx.now,
      });
      if (!decision.allowed) return deny(decision.reason ?? "grant_denied");
    }
    const proposal = this.#openings.proposals().find((item) => item.proposalId === ctx.proposalId);
    if (!proposal || proposal.state !== "proposed") return deny("proposal_" + (proposal?.state ?? "missing"));
    if (ctx.now >= proposal.expiresAt) return deny("proposal_expired");
    if (!this.#candidateCurrent(proposal.candidateId, proposal.version, proposal.contentEventId)) {
      return deny("candidate_not_current");
    }
    // Day allowance includes the just-reserved attempt, so > (not >=) is the
    // boundary; the W04 reserve already refused when the limit was exhausted.
    const timing = this.#openings.timing(ctx.now);
    if (timing.dailyLimit <= 0) return deny("openings_disabled");
    if (timing.attemptsToday > timing.dailyLimit) return deny("daily_attempts");
    return { allowed: true, outcome: "applied" };
  }

  #preCallProblem(tx: LayerTx, ctx: ClaimContext, now: number): string | null {
    const state = tx.state();
    if (state.bindingEpoch !== this.#store.bindingEpoch) return "wrong_binding";
    if (state.sessionEpoch !== ctx.sessionEpoch) return "session_changed";
    if (state.inputSeq !== ctx.pinned.inputSeq || state.processedSeq !== ctx.pinned.processedSeq) return "new_input";
    if (tx.pendingInputCount() > 0) return "pending_input";
    if (tx.inboundEvents().some((event) => event.receivedAt > ctx.proposalCreatedAt)) return "new_input";
    for (const hold of tx.holds()) {
      if (holdApplies(hold, ctx.target, now)) return "hold_active:" + hold.reason;
    }
    for (const grant of ctx.requiredGrants) {
      const decision = this.#controls.evaluate({
        target: grant.target, purpose: grant.purpose, contentKey: ctx.contentKey, now,
      });
      if (!decision.allowed) return decision.reason ?? "grant_denied";
    }
    const proposal = this.#openings.proposals().find((item) => item.proposalId === ctx.proposalId);
    if (!proposal || proposal.state !== "consumed") return "proposal_not_consumed";
    const day = usage(tx, {}, this.#budget).activeDayId;
    if (day !== ctx.dayId) return "day_rolled";
    return null;
  }

  #withdrawInvitationFor(attemptId: string, reason: "withdrawn" | "expired" | "skip_once"): void {
    try {
      this.#openings.withdrawInvitation({ attemptId, reason, at: this.#now() });
    } catch { /* W10 invitation state is advisory for the attempt; never throw from cleanup */ }
  }

  #setRouteSignalTx(tx: LayerTx, attemptId: string, signal: string, source: string, at: number): boolean {
    const context = tx.db.prepare("SELECT * FROM publication_attempt_context WHERE attempt_id = ?")
      .get(attemptId) as Row | undefined;
    if (!context) return false;
    if (text(context.route_signal) === signal) return false;
    tx.db.prepare("UPDATE publication_attempt_context SET route_signal = ?, updated_at = ? WHERE attempt_id = ?")
      .run(signal, at, attemptId);
    this.#log(tx.db, attemptId, "route", signal, source, null, true, at);
    return true;
  }

  #setVisibilityTx(tx: LayerTx, attemptId: string, visibility: string, source: string, evidenceRef: string | null, at: number): boolean {
    const context = tx.db.prepare("SELECT * FROM publication_attempt_context WHERE attempt_id = ?")
      .get(attemptId) as Row | undefined;
    if (!context) return false;
    if (text(context.visibility) === visibility) return false;
    tx.db.prepare("UPDATE publication_attempt_context SET visibility = ?, visibility_source = ?, visibility_ref = ?, updated_at = ? WHERE attempt_id = ?")
      .run(visibility, source, evidenceRef, at, attemptId);
    this.#log(tx.db, attemptId, "visibility", visibility, source, evidenceRef, true, at);
    return true;
  }

  #recordReceiptProvenance(
    attemptId: string, receipt: HostPostReceipt, hostSession: PublicationHostSession,
  ): void {
    if (receipt.queueId !== undefined) {
      this.#recordProvenanceSafe(attemptId, "host_queue_id", receipt.queueId, "host_receipt");
    }
    const accountRef = ("accountRef" in receipt ? receipt.accountRef : undefined)
      ?? (hostSession.channel !== undefined && hostSession.accountId !== undefined
      ? "acct:" + sha256(hostSession.channel + "\n" + hostSession.accountId).slice(0, 24) : undefined);
    if (accountRef !== undefined) this.#recordProvenanceSafe(attemptId, "account_ref", accountRef, "host_receipt");
    if ("peerRef" in receipt && receipt.peerRef !== undefined) this.#recordProvenanceSafe(attemptId, "peer_ref", receipt.peerRef, "host_receipt");
    if (hostSession.routeRef !== null) this.#recordProvenanceSafe(attemptId, "route_ref", hostSession.routeRef, "host_receipt");
    if (receipt.status !== "skipped") {
      if (receipt.clientId !== undefined) this.#recordProvenanceSafe(attemptId, "client_id", receipt.clientId, "host_receipt");
      // c11@2.0: a generic `messageId` is not known to be a server message id;
      // only an explicit serverMessageId is recorded as one. The legacy
      // c11@1.0 adapter keeps its old mapping.
      const serverId = receipt.serverMessageId
        ?? (this.#ruleVersion === "c11@1.0" && receipt.status === "posted" ? receipt.messageId : undefined);
      if (serverId !== undefined) this.#recordProvenanceSafe(attemptId, "server_message_id", serverId, "host_receipt");
      for (const segment of receipt.segments ?? []) {
        this.#recordSegmentSafe(attemptId, segment, "host_receipt");
      }
    }
  }

  #recordSegmentSafe(
    attemptId: string,
    segment: { readonly seq: number; readonly state: "accepted" | "rejected" | "submitted" | "unknown"; readonly messageId?: string; readonly clientId?: string },
    source: string,
  ): void {
    if (!Number.isSafeInteger(segment.seq) || segment.seq < 0) return;
    try {
      this.recordSegmentEvidence({
        attemptId, segmentSeq: segment.seq, state: segment.state, trusted: true, source,
        evidenceRef: source + ":" + attemptId + ":" + segment.seq,
      });
    } catch { /* segment evidence is additive; never break the host receipt path */ }
    if (typeof segment.messageId === "string" && segment.messageId.length > 0) {
      this.#recordProvenanceSafe(attemptId, "server_message_id", segment.messageId, source, segment.seq);
    }
    if (typeof segment.clientId === "string" && segment.clientId.length > 0) {
      this.#recordProvenanceSafe(attemptId, "client_id", segment.clientId, source, segment.seq);
    }
  }

  #recordProvenanceSafe(
    attemptId: string, kind: "host_queue_id" | "account_ref" | "peer_ref" | "route_ref" | "client_id" | "server_message_id",
    value: unknown, source: string, segmentSeq?: number,
  ): void {
    if (typeof value !== "string" || value.length === 0) return;
    try {
      this.recordProvenance({
        attemptId, kind, value, trusted: true, source,
        ...(segmentSeq !== undefined ? { segmentSeq } : {}),
        evidenceRef: source + ":" + attemptId,
      });
    } catch { /* provenance is diagnostic linkage; the attempt evidence stays authoritative */ }
  }

  // ------------------------------ receipts -----------------------------------

  #log(
    db: DatabaseSync, attemptId: string, layer: Layer, value: string, source: string,
    evidenceRef: string | null, trusted: boolean, at: number,
  ): void {
    db.prepare(`INSERT INTO publication_receipt
      (attempt_id, layer, value, source, evidence_ref, trusted, at) VALUES (?,?,?,?,?,?,?)`)
      .run(attemptId, layer, value, source, evidenceRef, trusted ? 1 : 0, at);
  }

  #applyLayersTx(
    tx: LayerTx,
    attemptId: string,
    next: Partial<Record<"hostCall" | "transcript" | "channel" | "phone" | "attribution", string>>,
    source: string,
    evidenceRef: string | null,
    conclusive: boolean,
    at = this.#now(),
  ): { attempt: AttemptRecord | null; changed: string[] } {
    const current = tx.attempts().find((item) => item.attemptId === attemptId);
    if (!current) return { attempt: null, changed: [] };
    if (current.state === "cancelled_before_call" || current.state === "claimed") {
      return { attempt: current, changed: [] };
    }
    const merged = {
      hostCall: advance("host_call", current.hostCall, next.hostCall),
      transcript: advance("transcript", current.transcript, next.transcript),
      channel: advance("channel", current.channel, next.channel),
      phone: advance("phone", current.phone, next.phone),
      attribution: advance("attribution", current.attribution, next.attribution),
    };
    const changed: string[] = [];
    if (merged.hostCall !== current.hostCall) changed.push("host_call");
    if (merged.transcript !== current.transcript) changed.push("transcript");
    if (merged.channel !== current.channel) changed.push("channel");
    if (merged.phone !== current.phone) changed.push("phone");
    if (merged.attribution !== current.attribution) changed.push("attribution");
    const terminalHost = ["posted", "failed", "skipped"].includes(merged.hostCall);
    const state = current.state === "recorded" || (conclusive && terminalHost) ? "recorded" : current.state;
    const updated = tx.recordAttemptReceipt({
      attemptId, state,
      hostCall: merged.hostCall, transcript: merged.transcript, channel: merged.channel,
      phone: merged.phone, attribution: merged.attribution,
    });
    const attempt = updated.attempt ?? current;
    for (const layer of changed) {
      const value = layer === "host_call" ? merged.hostCall
        : layer === "transcript" ? merged.transcript
          : layer === "channel" ? merged.channel
            : layer === "phone" ? merged.phone : merged.attribution;
      this.#log(tx.db, attemptId, layer as Layer, value, source, evidenceRef, true, at);
    }
    if (changed.length === 0 && state !== current.state) {
      this.#log(tx.db, attemptId, "host_call", merged.hostCall, source, evidenceRef, true, at);
    }
    return { attempt, changed };
  }

  /**
   * Apply trusted late evidence to the ORIGINAL attempt. Never calls the host
   * and never changes another attempt; the phone layer moves only on explicit
   * trusted phone evidence, never from `delivered`.
   */
  recordEvidence(input: PublicationEvidenceInput): PublicationEvidenceResult {
    if (input.trusted !== true) {
      return { outcome: "denied", reason: "untrusted_evidence", attempt: this.#attempt(input.attemptId) ?? null };
    }
    if (input.phone !== undefined && input.source !== "phone_evidence") {
      return { outcome: "denied", reason: "phone_needs_explicit_evidence", attempt: this.#attempt(input.attemptId) ?? null };
    }
    if (input.visibility !== undefined && input.source !== "visibility_evidence") {
      return { outcome: "denied", reason: "visibility_needs_explicit_evidence", attempt: this.#attempt(input.attemptId) ?? null };
    }
    if (input.visibility !== undefined && input.visibility !== "confirmed" && input.visibility !== "not_confirmed") {
      return { outcome: "invalid", reason: "invalid_visibility", attempt: this.#attempt(input.attemptId) ?? null };
    }
    const source = input.source ?? "late_receipt";
    return this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      const current = tx.attempts().find((item) => item.attemptId === input.attemptId);
      if (!current) return { outcome: "invalid" as const, reason: "unknown_attempt", attempt: null };
      if (current.state === "claimed" || current.state === "cancelled_before_call") {
        return { outcome: "denied" as const, reason: "not_handed_off", attempt: current };
      }
      const next: Partial<Record<"hostCall" | "transcript" | "channel" | "phone" | "attribution", string>> = {
        ...(input.hostCall !== undefined ? { hostCall: input.hostCall } : {}),
        ...(input.transcript !== undefined ? { transcript: input.transcript } : {}),
        ...(input.channel !== undefined ? { channel: input.channel } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(input.attribution !== undefined ? { attribution: input.attribution } : {}),
      };
      const conclusive = input.hostCall !== undefined && input.hostCall !== "unknown";
      const result = this.#applyLayersTx(
        tx, input.attemptId, next, source, input.evidenceRef ?? null, conclusive, input.at ?? this.#now(),
      );
      const at = input.at ?? this.#now();
      let changedExtra = false;
      if (input.visibility !== undefined) {
        changedExtra = this.#setVisibilityTx(
          tx, input.attemptId, input.visibility, source, input.evidenceRef ?? null, at,
        ) || changedExtra;
      }
      if (input.routeSignal !== undefined) {
        if (!["not_requested", "pending", "unknown", "delivered_true", "delivered_false"].includes(input.routeSignal)) {
          return { outcome: "invalid" as const, reason: "invalid_route_signal", attempt: current };
        }
        changedExtra = this.#setRouteSignalTx(tx, input.attemptId, input.routeSignal, source, at) || changedExtra;
      }
      if (input.suppressed === true) {
        changedExtra = this.#recordSuppressionTx(
          tx, input.attemptId, input.suppressionReason ?? null, input.evidenceRef ?? null, source, at,
        ) || changedExtra;
      }
      const attempt = result.attempt ?? current;
      const changed = result.changed.length > 0 || changedExtra;
      return {
        outcome: changed ? "applied" as const : "duplicate" as const,
        reason: changed ? null : "no_layer_changed",
        attempt,
      };
    });
  }

  /** Read-only reconciliation through an injected trusted probe. Never resubmits. */
  async reconcile(attemptId?: string, signal: AbortSignal = new AbortController().signal): Promise<PublicationReconcileResult> {
    if (!this.#host.inspect) {
      const all = this.#store.attempts();
      const target = attemptId ? all.filter((item) => item.attemptId === attemptId) : all;
      return { inspected: 0, advanced: 0, unknown: target.filter(isUnknownAttempt).length, attempts: target };
    }
    const all = this.#store.attempts();
    const targets = (attemptId ? all.filter((item) => item.attemptId === attemptId) : all).filter(isUnknownAttempt);
    let inspected = 0;
    let advanced = 0;
    for (const attempt of targets) {
      if (signal.aborted) break;
      let probe = null;
      try {
        probe = await this.#host.inspect(attempt, signal);
      } catch { probe = null; }
      if (!probe) continue;
      inspected += 1;
      const result = this.recordEvidence({
        attemptId: attempt.attemptId, trusted: true, evidenceRef: probe.evidenceRef ?? "host_probe",
        source: "host_probe",
        ...(probe.hostCall !== undefined ? { hostCall: probe.hostCall } : {}),
        ...(probe.transcript !== undefined ? { transcript: probe.transcript } : {}),
        ...(probe.channel !== undefined ? { channel: probe.channel } : {}),
      });
      if (result.outcome === "applied") advanced += 1;
      if (probe.queueId !== undefined) this.#recordProvenanceSafe(attempt.attemptId, "host_queue_id", probe.queueId, "host_probe");
      if (probe.accountRef !== undefined) this.#recordProvenanceSafe(attempt.attemptId, "account_ref", probe.accountRef, "host_probe");
      if (probe.peerRef !== undefined) this.#recordProvenanceSafe(attempt.attemptId, "peer_ref", probe.peerRef, "host_probe");
      if (probe.clientId !== undefined) this.#recordProvenanceSafe(attempt.attemptId, "client_id", probe.clientId, "host_probe");
      if (probe.serverMessageId !== undefined) this.#recordProvenanceSafe(attempt.attemptId, "server_message_id", probe.serverMessageId, "host_probe");
      if (probe.suppressed === true) {
        this.#store.transaction((tx) => {
          this.#ensure(tx.db, tx.now());
          this.#recordSuppressionTx(tx, attempt.attemptId, null, probe.evidenceRef ?? "host_probe", "host_probe", this.#now());
        });
      }
      for (const segment of probe.segments ?? []) {
        this.#recordSegmentSafe(attempt.attemptId, segment, "host_probe");
      }
    }
    const after = this.#store.attempts();
    const final = attemptId ? after.filter((item) => item.attemptId === attemptId) : after;
    return { inspected, advanced, unknown: final.filter(isUnknownAttempt).length, attempts: final };
  }

  // ----------------------- provenance and segments ---------------------------

  recordProvenance(input: RecordProvenanceInput): PublicationProvenanceResult {
    const attempt = this.#attempt(input.attemptId);
    if (!attempt) return { outcome: "invalid", reason: "unknown_attempt", provenance: null };
    if (input.trusted !== true) return { outcome: "denied", reason: "untrusted_provenance", provenance: null };
    if (!["host_queue_id", "account_ref", "peer_ref", "route_ref", "client_id", "server_message_id", "segment"].includes(input.kind)) {
      return { outcome: "invalid", reason: "invalid_provenance_kind", provenance: null };
    }
    if (!opaqueId(input.value)) {
      return {
        outcome: "invalid",
        reason: typeof input.value === "string" ? "invalid_provenance_value" : "untrusted_metadata",
        provenance: null,
      };
    }
    if (input.segmentSeq !== undefined && (!Number.isSafeInteger(input.segmentSeq) || input.segmentSeq < 0)) {
      return { outcome: "invalid", reason: "invalid_segment_seq", provenance: null };
    }
    if (input.kind === "segment" && input.segmentSeq === undefined) {
      return { outcome: "invalid", reason: "segment_seq_required", provenance: null };
    }
    if (attempt.state === "claimed") return { outcome: "denied", reason: "not_handed_off", provenance: null };
    const source = input.source ?? "host";
    const at = input.at ?? this.#now();
    const value = input.value;
    const segmentSeq = input.segmentSeq ?? null;
    return this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      const sharedIdentity = ["account_ref", "peer_ref", "route_ref"].includes(input.kind);
      const existing = (sharedIdentity
        ? tx.db.prepare(`SELECT * FROM publication_provenance WHERE attempt_id = ? AND kind = ? AND value = ?
            AND COALESCE(segment_seq, -1) = ?`)
          .get(input.attemptId, input.kind, value, segmentSeq ?? -1)
        : tx.db.prepare(`SELECT * FROM publication_provenance WHERE kind = ? AND value = ?
            AND COALESCE(segment_seq, -1) = ?`)
          .get(input.kind, value, segmentSeq ?? -1)) as Row | undefined;
      const quarantine = (reason: string, existingAttempt: string | null): PublicationProvenanceResult => {
        tx.db.prepare(`INSERT INTO publication_provenance_quarantine
          (attempt_id, kind, value, segment_seq, existing_attempt_id, reason, source, recorded_at)
          VALUES (?,?,?,?,?,?,?,?)`).run(
          input.attemptId, input.kind, value, segmentSeq, existingAttempt, reason, source, at,
        );
        return { outcome: "quarantined", reason, provenance: null };
      };
      if (existing) {
        if (text(existing.attempt_id) === input.attemptId) {
          return { outcome: "duplicate" as const, reason: null, provenance: this.#provenanceFromRow(existing) };
        }
        return quarantine("conflicting_mapping", text(existing.attempt_id));
      }
      // One value per attempt for non-segment linkage kinds: a second,
      // different queue/account/route/client/server id is a conflict, not an
      // overwrite and not a best guess.
      if (input.kind !== "segment" && segmentSeq === null) {
        const sameAttempt = tx.db.prepare(
          "SELECT * FROM publication_provenance WHERE attempt_id = ? AND kind = ? AND segment_seq IS NULL LIMIT 1",
        ).get(input.attemptId, input.kind) as Row | undefined;
        if (sameAttempt && text(sameAttempt.value) !== value) {
          return quarantine("attempt_conflict", input.attemptId);
        }
      }
      tx.db.prepare(`INSERT INTO publication_provenance
        (attempt_id, kind, value, segment_seq, source, trusted, evidence_ref, recorded_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(
        input.attemptId, input.kind, value, segmentSeq, source, 1, input.evidenceRef ?? null, at,
      );
      const row = (sharedIdentity
        ? tx.db.prepare(`SELECT * FROM publication_provenance WHERE attempt_id = ? AND kind = ? AND value = ?
            AND COALESCE(segment_seq, -1) = ?`)
          .get(input.attemptId, input.kind, value, segmentSeq ?? -1)
        : tx.db.prepare(`SELECT * FROM publication_provenance WHERE kind = ? AND value = ?
            AND COALESCE(segment_seq, -1) = ?`)
          .get(input.kind, value, segmentSeq ?? -1)) as Row;
      return { outcome: "applied" as const, reason: null, provenance: this.#provenanceFromRow(row) };
    });
  }

  #provenanceFromRow(row: Row): PublicationProvenanceRecord {
    return {
      id: count(row.id), attemptId: text(row.attempt_id),
      kind: text(row.kind) as PublicationProvenanceRecord["kind"], value: text(row.value),
      segmentSeq: row.segment_seq === null || row.segment_seq === undefined ? null : count(row.segment_seq),
      source: text(row.source), trusted: count(row.trusted) === 1,
      evidenceRef: row.evidence_ref === null || row.evidence_ref === undefined ? null : text(row.evidence_ref),
      at: count(row.recorded_at),
    };
  }

  provenance(attemptId?: string): PublicationProvenanceRecord[] {
    return this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      const rows = (attemptId
        ? tx.db.prepare("SELECT * FROM publication_provenance WHERE attempt_id = ? ORDER BY id").all(attemptId)
        : tx.db.prepare("SELECT * FROM publication_provenance ORDER BY id").all()) as Row[];
      return rows.map((row) => this.#provenanceFromRow(row));
    });
  }

  provenanceView(attemptId: string): PublicationProvenanceView {
    return this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      const rows = tx.db.prepare("SELECT * FROM publication_provenance WHERE attempt_id = ? ORDER BY id")
        .all(attemptId) as Row[];
      const one = (kind: string): string | null => {
        const row = rows.find((item) => text(item.kind) === kind && item.segment_seq === null)
          ?? rows.find((item) => text(item.kind) === kind);
        return row ? text(row.value) : null;
      };
      const kinds: PublicationProvenanceKind[] = ["host_queue_id", "account_ref", "peer_ref", "route_ref", "client_id", "server_message_id"];
      const segments = (tx.db.prepare(
        "SELECT segment_seq, state, source, evidence_ref FROM publication_segment WHERE attempt_id = ? ORDER BY segment_seq",
      ).all(attemptId) as Row[]).map((row) => ({
        seq: count(row.segment_seq), state: text(row.state), source: text(row.source),
        evidenceRef: row.evidence_ref === null || row.evidence_ref === undefined ? null : text(row.evidence_ref),
      }));
      return {
        attemptId,
        hostQueueId: one("host_queue_id"), accountRef: one("account_ref"), peerRef: one("peer_ref"),
        routeRef: one("route_ref"), clientId: one("client_id"), serverMessageId: one("server_message_id"),
        unknown: kinds.filter((kind) => one(kind) === null),
        segments,
      };
    });
  }

  quarantinedMappings(attemptId?: string): PublicationQuarantineRecord[] {
    return this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      const rows = (attemptId
        ? tx.db.prepare("SELECT * FROM publication_provenance_quarantine WHERE attempt_id = ? ORDER BY id").all(attemptId)
        : tx.db.prepare("SELECT * FROM publication_provenance_quarantine ORDER BY id").all()) as Row[];
      return rows.map((row) => ({
        id: count(row.id), attemptId: text(row.attempt_id), kind: text(row.kind), value: text(row.value),
        segmentSeq: row.segment_seq === null || row.segment_seq === undefined ? null : count(row.segment_seq),
        existingAttemptId: row.existing_attempt_id === null || row.existing_attempt_id === undefined ? null : text(row.existing_attempt_id),
        reason: text(row.reason), source: row.source === null || row.source === undefined ? null : text(row.source),
        at: count(row.recorded_at),
      }));
    });
  }

  recordSegmentEvidence(input: RecordSegmentEvidenceInput): PublicationSegmentEvidenceResult {
    const attempt = this.#attempt(input.attemptId);
    if (!attempt) return { outcome: "invalid", reason: "unknown_attempt", segment: null };
    if (input.trusted !== true) return { outcome: "denied", reason: "untrusted_segment_evidence", segment: null };
    if (!["accepted", "rejected", "submitted", "unknown"].includes(input.state)) {
      return { outcome: "invalid", reason: "invalid_segment_state", segment: null };
    }
    if (!Number.isSafeInteger(input.segmentSeq) || input.segmentSeq < 0) {
      return { outcome: "invalid", reason: "invalid_segment_seq", segment: null };
    }
    if (attempt.state === "claimed" || attempt.state === "cancelled_before_call") {
      return { outcome: "denied", reason: "not_handed_off", segment: null };
    }
    const source = input.source ?? "segment_evidence";
    const at = input.at ?? this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      const existing = tx.db.prepare("SELECT * FROM publication_segment WHERE attempt_id = ? AND segment_seq = ?")
        .get(input.attemptId, input.segmentSeq) as Row | undefined;
      const quarantine = (reason: string): PublicationSegmentEvidenceResult => {
        tx.db.prepare(`INSERT INTO publication_provenance_quarantine
          (attempt_id, kind, value, segment_seq, existing_attempt_id, reason, source, recorded_at)
          VALUES (?,?,?,?,?,?,?,?)`).run(
          input.attemptId, "segment", String(input.segmentSeq), input.segmentSeq,
          input.attemptId, reason, source, at,
        );
        return {
          outcome: "quarantined", reason,
          segment: existing ? this.#segmentFromRow(existing) : null,
        };
      };
      if (existing) {
        const current = text(existing.state);
        if (current === input.state) {
          return { outcome: "duplicate" as const, reason: null, segment: this.#segmentFromRow(existing) };
        }
        if ((current === "accepted" || current === "rejected") && current !== input.state) {
          return quarantine("segment_conflict");
        }
        if (current === "submitted" && input.state === "unknown") {
          return { outcome: "duplicate" as const, reason: "no_layer_changed", segment: this.#segmentFromRow(existing) };
        }
      }
      tx.db.prepare(`INSERT INTO publication_segment
        (attempt_id, segment_seq, state, source, trusted, evidence_ref, detail, updated_at)
        VALUES (?,?,?,?,1,?,?,?)
        ON CONFLICT(attempt_id, segment_seq) DO UPDATE SET state = excluded.state, source = excluded.source,
          evidence_ref = excluded.evidence_ref, detail = excluded.detail, updated_at = excluded.updated_at`).run(
        input.attemptId, input.segmentSeq, input.state, source, input.evidenceRef ?? null, input.detail ?? null, at,
      );
      // Aggregate only from known segments; unknown segments are preserved in
      // the table and never filled in by inference.
      const rows = tx.db.prepare("SELECT state FROM publication_segment WHERE attempt_id = ? ORDER BY segment_seq")
        .all(input.attemptId) as Row[];
      const states = rows.map((row) => text(row.state));
      // Incremental evidence does not declare the total segment count, so an
      // all-rejected prefix is not proof that every segment failed. Keep it
      // non-terminal so a later accepted segment can still advance the channel.
      const aggregate = states.includes("accepted") ? "accepted"
        : states.includes("submitted") ? "submitted" : "unknown";
      const applied = this.#applyLayersTx(
        tx, input.attemptId, { channel: aggregate }, source, input.evidenceRef ?? null,
        aggregate === "accepted", at,
      );
      const updated = tx.db.prepare("SELECT * FROM publication_segment WHERE attempt_id = ? AND segment_seq = ?")
        .get(input.attemptId, input.segmentSeq) as Row;
      const changed = applied.changed.length > 0 || !existing || text(existing.state) !== input.state;
      return {
        outcome: changed ? "applied" as const : "duplicate" as const,
        reason: changed ? null : "no_layer_changed",
        segment: this.#segmentFromRow(updated),
      };
    });
  }

  #segmentFromRow(row: Row): { readonly attemptId: string; readonly seq: number; readonly state: string; readonly source: string; readonly evidenceRef: string | null; readonly at: number } {
    return {
      attemptId: text(row.attempt_id), seq: count(row.segment_seq), state: text(row.state),
      source: text(row.source),
      evidenceRef: row.evidence_ref === null || row.evidence_ref === undefined ? null : text(row.evidence_ref),
      at: count(row.updated_at),
    };
  }

  // ---------------------- withdrawal / cancellation --------------------------

  /**
   * Withdraw one attempt, one content event or every attempt of a content
   * event. A pre-call attempt is cancelled (no host call, conservative charge
   * stays). A handed-off attempt is never retracted: it stays for
   * reconciliation while its W10 invitation is withdrawn and its reference
   * mappings are revoked. Never calls the host and never resubmits.
   */
  withdraw(input: PublicationWithdrawInput): PublicationWithdrawResult {
    const reason = input.reason ?? "withdrawn";
    if (reason !== "withdrawn" && reason !== "expired" && reason !== "skip_once") {
      return { outcome: "invalid", reason: "invalid_withdrawal_reason", cancelled: 0, invitationsWithdrawn: 0, referencesRevoked: 0, attempts: [] };
    }
    const at = input.at ?? this.#now();
    const ids = new Set<string>();
    let proposalsWithdrawn = 0;
    if (input.attemptId !== undefined) {
      if (!this.#attempt(input.attemptId)) {
        return { outcome: "invalid", reason: "unknown_attempt", cancelled: 0, invitationsWithdrawn: 0, referencesRevoked: 0, attempts: [] };
      }
      ids.add(input.attemptId);
    }
    if (input.contentEventId !== undefined) {
      try {
        const links = this.#store.db.prepare("SELECT attempt_id FROM opening_attempt_link WHERE content_event_id = ?")
          .all(input.contentEventId) as Row[];
        for (const link of links) ids.add(text(link.attempt_id));
      } catch { /* W10 schema may be absent in an isolated W11 database */ }
      try {
        const contexts = this.#store.db.prepare("SELECT attempt_id FROM publication_attempt_context WHERE content_event_id = ?")
          .all(input.contentEventId) as Row[];
        for (const row of contexts) ids.add(text(row.attempt_id));
      } catch { /* older database without context */ }
      try {
        for (const proposal of this.#openings.proposals()) {
          if (proposal.contentEventId === input.contentEventId && proposal.state === "proposed") {
            const result = this.#openings.withdrawProposal(proposal.proposalId, reason);
            if (result.outcome === "applied") proposalsWithdrawn += 1;
          }
        }
      } catch { /* proposal state is advisory here */ }
    }
    if (ids.size === 0) {
      if (input.contentEventId !== undefined) {
        return {
          outcome: proposalsWithdrawn > 0 ? "applied" : "duplicate", reason: proposalsWithdrawn > 0 ? null : "no_attempt",
          cancelled: 0, invitationsWithdrawn: 0, referencesRevoked: 0, attempts: [],
        };
      }
      return { outcome: "invalid", reason: "attempt_or_content_event_required", cancelled: 0, invitationsWithdrawn: 0, referencesRevoked: 0, attempts: [] };
    }
    let cancelled = 0;
    let invitations = 0;
    let references = 0;
    let changed = proposalsWithdrawn > 0;
    for (const attemptId of ids) {
      let attempt = this.#attempt(attemptId);
      if (!attempt) continue;
      if (attempt.state === "claimed") {
        const result = this.#store.cancelAttemptBeforeCall(attemptId, "withdrawn:" + reason);
        if (result.outcome === "applied" && result.attempt) {
          attempt = result.attempt;
          cancelled += 1;
          changed = true;
          this.#store.transaction((tx) => {
            this.#ensure(tx.db, tx.now());
            this.#setRouteSignalTx(tx, attemptId, "not_requested", "withdrawal", at);
          });
        }
      }
      const withdrawn = (() => {
        try {
          return this.#openings.withdrawInvitation({
            attemptId, reason, at,
          });
        } catch {
          return null;
        }
      })();
      if (withdrawn && withdrawn.outcome === "applied") {
        invitations += 1;
        changed = true;
      }
      const revoked = this.references.revokeForAttempt(attemptId, at);
      if (revoked.revoked > 0) {
        references += revoked.revoked;
        changed = true;
      }
    }
    return {
      outcome: changed ? "applied" : "duplicate", reason: changed ? null : "no_change",
      cancelled, invitationsWithdrawn: invitations, referencesRevoked: references,
      attempts: [...ids],
    };
  }

  // -------------------------- pre-delivery recovery --------------------------

  #deliveryDecision(
    tx: LayerTx, attemptId: string, timing: OpeningTimingInput | null,
    hostSession: PublicationHostSession | null, claim: boolean,
    policySnapshot: OpeningExternalPolicySnapshot | null = null,
  ): PublicationPreDeliveryDecision {
    const checks: Record<string, string> = {};
    let externalDecision: OpeningExternalDecision | null = null;
    let externalReason: string | null = null;
    const attempt = tx.attempts().find((item) => item.attemptId === attemptId);
    if (!attempt) return { outcome: "invalid", reason: "unknown_attempt", attemptId, checks: { attempt: "missing" }, claimId: null, requiredCall: null };
    const context = tx.db.prepare("SELECT * FROM publication_attempt_context WHERE attempt_id = ?")
      .get(attemptId) as Row | undefined;
    if (!context || text(context.binding_epoch) === "" || context.input_seq === null || context.input_seq === undefined) {
      return { outcome: "denied", reason: "attempt_context_unknown", attemptId, checks: { context: "missing" }, claimId: null, requiredCall: null };
    }
    const deny = (reason: string): PublicationPreDeliveryDecision => ({
      outcome: "denied", reason, attemptId, checks: { ...checks, [reason]: "fail" }, claimId: null, requiredCall: null,
      externalDecision, externalReason,
    });
    checks.attempt = "ok";
    if (attempt.state === "cancelled_before_call") return deny("cancelled_before_call");
    if (attempt.state === "claimed") return deny("not_handed_off");
    if (attempt.state !== "handed_off") return deny("already_completed");
    if (attempt.hostCall === "posted" || attempt.hostCall === "failed" || attempt.hostCall === "skipped") {
      return deny("already_completed");
    }
    if (attempt.hostCall === "unknown") return deny("outcome_unknown_reconcile_only");
    checks.state = "ok";
    const state = tx.state();
    if (state.bindingEpoch !== this.#store.bindingEpoch || attempt.sessionEpoch === "" || text(context.binding_epoch) !== state.bindingEpoch) {
      return deny("wrong_binding");
    }
    checks.binding = "ok";
    if (attempt.sessionEpoch !== state.sessionEpoch || text(context.session_epoch) !== state.sessionEpoch) {
      return deny("session_changed");
    }
    checks.session = "ok";
    const pinned = count(context.input_seq);
    if (state.inputSeq !== pinned || state.processedSeq !== pinned || tx.pendingInputCount() > 0) {
      return deny(state.inputSeq !== pinned || state.processedSeq !== pinned ? "new_input" : "pending_input");
    }
    if (tx.inboundEvents().some((event) => event.receivedAt > count(context.created_at))) return deny("new_input");
    checks.input = "ok";
    const target = text(context.target);
    const now = this.#now();
    for (const hold of tx.holds()) {
      if (holdApplies(hold, target, now)) return deny("hold_active:" + hold.reason);
    }
    checks.holds = "ok";
    let requiredGrants: { target: string; purpose: string }[] = [];
    try { requiredGrants = JSON.parse(text(context.required_grants_json) || "[]") as { target: string; purpose: string }[]; } catch { requiredGrants = []; }
    for (const grant of requiredGrants) {
      const decision = this.#controls.evaluate({
        target: grant.target, purpose: grant.purpose, contentKey: text(context.content_key), now,
      });
      if (!decision.allowed) return deny(decision.reason ?? "grant_denied");
    }
    checks.grants = "ok";
    const invitation = (() => {
      try { return this.#openings.invitation(attemptId); } catch { return null; }
    })();
    if (!invitation) return deny("invitation_unknown");
    if (invitation.ineligibleReason !== null && invitation.ineligibleReason !== undefined) return deny("withdrawn");
    if (["withdrawn", "expired", "skipped"].includes(invitation.responseState)) return deny("withdrawn");
    if (invitation.responseState === "replied" || invitation.responseState === "refused") return deny("invitation_answered");
    checks.invitation = "ok";
    const proposal = (() => {
      try { return this.#openings.proposals().find((item) => item.proposalId === text(context.proposal_id)); } catch { return undefined; }
    })();
    if (!proposal) return deny("content_unavailable");
    if (proposal.version !== text(context.effective_version) || proposal.contentEventId !== text(context.content_event_id)) {
      return deny("content_version_changed");
    }
    checks.content = "ok";
    if (now >= proposal.expiresAt) return deny("proposal_expired");
    checks.expiry = "ok";
    const revokedContent = tx.db.prepare(
      "SELECT 1 AS ok FROM replay_mark WHERE key = ? OR key = ? LIMIT 1",
    ).get(`content:${text(context.content_event_id)}:${text(context.effective_version)}`,
      `substance:${attempt.substanceKey}`);
    if (revokedContent) return deny("content_revoked");
    checks.revocation = "ok";
    if (!timing) return deny("attention_unknown");
    const timingDecision = this.#openings.checkPreCallTiming(text(context.proposal_id), now, timing);
    if (!timingDecision.allowed) return deny(timingDecision.reason ?? "timing_denied");
    checks.timing = "ok";
    if (!hostSession) return deny("host_session_unknown");
    if (hostSession.sessionId !== text(context.session_id) || hostSession.generationRef !== text(context.generation_ref)) {
      return deny("session_changed");
    }
    checks.host_session = "ok";
    const meta = tx.db.prepare("SELECT external_requested FROM publication_attempt_meta WHERE attempt_id = ?")
      .get(attemptId) as Row | undefined;
    const externalRequested = count(meta?.external_requested) === 1;
    if (!externalRequested) return deny("not_external_request");
    const expectedRoute = context.route_ref === null || context.route_ref === undefined ? null : text(context.route_ref);
    if (expectedRoute !== null && hostSession.routeRef !== expectedRoute) return deny("route_changed");
    const expectedRevision = context.route_revision === null || context.route_revision === undefined
      ? "" : text(context.route_revision);
    const currentRevision = hostSession.routeRevision === undefined ? "" : String(hostSession.routeRevision);
    if (expectedRevision !== "" && expectedRevision !== "unknown") {
      if (currentRevision === "") return deny("route_revision_unknown");
      if (currentRevision !== expectedRevision) return deny("route_changed");
    }
    if (expectedRoute === null || hostSession.routeRef === null) {
      return deny("route_unknown");
    }
    checks.route = "ok";
    if (this.#externalPolicy) {
      // Decisions 08/09 at recovery: re-evaluate the original attempt against
      // the latest permission, eligibility, binding/route version, listener,
      // health, mute and pet state. Anything but sync blocks this channel call;
      // the old content is never redirected to a newer account.
      if (!policySnapshot) {
        externalDecision = "deferred_pending_recheck";
        externalReason = "policy_unknown";
        return deny("external_policy_unknown");
      }
      let evaluated: OpeningExternalSyncResult | null = null;
      try {
        evaluated = this.#openings.evaluateExternalSync({
          proposalId: text(context.proposal_id), attemptId, snapshot: policySnapshot,
          at: now, mode: "recovery",
        });
      } catch {
        evaluated = null;
      }
      if (!evaluated) {
        externalDecision = "deferred_pending_recheck";
        externalReason = "policy_unknown";
        return deny("external_policy_unknown");
      }
      externalDecision = evaluated.decision;
      externalReason = evaluated.reason;
      checks.external = evaluated.decision;
      if (evaluated.decision !== "sync") {
        return deny("external_" + evaluated.decision
          + (evaluated.reason ? ":" + evaluated.reason : ""));
      }
    }
    if (text(context.delivery_aborted_reason) !== "") return deny("delivery_aborted");
    if (text(context.delivery_claim_state) === "used") return deny("already_claimed");
    if (text(context.delivery_claim_state) === "claimed" && text(context.delivery_claim_id) !== "") {
      return deny("already_claimed");
    }
    checks.claim = claim ? "ready" : "ok";
    return {
      outcome: "allowed", reason: null, attemptId, checks, claimId: null, requiredCall: null,
      externalDecision, externalReason,
    };
  }

  /** Read-only review of every gate that must hold before handing an already
   * queued record to the channel. Never calls the host, never retries. */
  async reviewBeforeDelivery(
    attemptId: string, input: PublicationPreDeliveryInput = {},
  ): Promise<PublicationPreDeliveryDecision> {
    const signal = input.signal ?? new AbortController().signal;
    if (!this.#attempt(attemptId)) {
      return { outcome: "invalid", reason: "unknown_attempt", attemptId, checks: { attempt: "missing" }, claimId: null, requiredCall: null };
    }
    let hostSession: PublicationHostSession | null = null;
    try { hostSession = await this.#host.current(signal); } catch { hostSession = null; }
    const timing = input.timing ?? await this.#freshTiming(signal);
    const proposalId = text(this.#context(attemptId)?.proposal_id);
    const policySnapshot = this.#externalPolicy
      ? await this.#freshExternalPolicy(proposalId, attemptId, signal) : null;
    return this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      return this.#deliveryDecision(tx, attemptId, timing, hostSession, false, policySnapshot);
    });
  }

  /**
   * Atomically claim one delivery slot after re-checking every gate. The host
   * queue must call the channel at most once with this claim id and must call
   * releaseDeliveryClaim when it abandons the call before handoff. A second
   * claim, an unknown outcome, a withdrawn invitation, a changed binding/
   * session/route, pending input, grant loss, quiet/busy timing, expiry or a
   * changed content version is denied.
   */
  async claimPreDelivery(
    attemptId: string, input: PublicationPreDeliveryInput = {},
  ): Promise<PublicationPreDeliveryDecision> {
    const signal = input.signal ?? new AbortController().signal;
    if (!this.#attempt(attemptId)) {
      return { outcome: "invalid", reason: "unknown_attempt", attemptId, checks: { attempt: "missing" }, claimId: null, requiredCall: null };
    }
    let hostSession: PublicationHostSession | null = null;
    try { hostSession = await this.#host.current(signal); } catch { hostSession = null; }
    const timing = input.timing ?? await this.#freshTiming(signal);
    const proposalId = text(this.#context(attemptId)?.proposal_id);
    const policySnapshot = this.#externalPolicy
      ? await this.#freshExternalPolicy(proposalId, attemptId, signal) : null;
    const decision = this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      const decision = this.#deliveryDecision(tx, attemptId, timing, hostSession, true, policySnapshot);
      if (decision.outcome !== "allowed") return decision;
      const now = this.#now();
      const claimId = "claim:" + sha256(JSON.stringify([attemptId, now, text((tx.db.prepare(
        "SELECT delivery_claim_id FROM publication_attempt_context WHERE attempt_id = ?",
      ).get(attemptId) as Row | undefined)?.delivery_claim_id)]));
      tx.db.prepare(`UPDATE publication_attempt_context SET delivery_claim_id = ?, delivery_claimed_at = ?,
        delivery_claim_state = 'claimed', delivery_aborted_reason = NULL, updated_at = ? WHERE attempt_id = ?`)
        .run(claimId, now, now, attemptId);
      this.#log(tx.db, attemptId, "delivery_claim", "claimed", "pre_delivery_claim", claimId, true, now);
      return {
        outcome: "allowed" as const, reason: null, attemptId, checks: decision.checks, claimId,
        requiredCall: "host_channel_call_once:" + claimId,
        externalDecision: decision.externalDecision, externalReason: decision.externalReason,
      };
    });
    const meta = this.#store.db.prepare("SELECT external_requested FROM publication_attempt_meta WHERE attempt_id = ?")
      .get(attemptId) as Row | undefined;
    if (this.#externalPolicy && count(meta?.external_requested) === 1
      && this.#attempt(attemptId)?.state === "handed_off") {
      // Persist the recovery decision (also when denied) on W10 and the W11
      // record so host callers can observe why the channel call was blocked.
      const recorded = policySnapshot ? this.#recordExternal(proposalId, attemptId, policySnapshot, true) : null;
      // A permitted decision has an explicit `reason: null`; null is a real
      // answer and must not fall through to the unavailable-policy sentinel.
      const effectiveDecision = decision.externalDecision !== undefined && decision.externalDecision !== null
        ? decision.externalDecision : (recorded?.decision ?? "deferred_pending_recheck");
      const effectiveReason = decision.externalReason !== undefined
        ? decision.externalReason : (recorded ? recorded.reason : "policy_unknown");
      this.#store.transaction((tx) => {
        this.#ensure(tx.db, tx.now());
        this.#setExternalStateTx(
          tx, attemptId, effectiveDecision, effectiveReason, policySnapshot, true, this.#now(),
        );
      });
    }
    return decision;
  }

  releaseDeliveryClaim(attemptId: string, claimId: string, reason = "before_call_abandoned"): PublicationPreDeliveryDecision {
    if (!opaqueId(claimId)) {
      return { outcome: "invalid", reason: "invalid_claim_id", attemptId, checks: {} as Record<string, string>, claimId: null, requiredCall: null };
    }
    return this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      const context = tx.db.prepare("SELECT * FROM publication_attempt_context WHERE attempt_id = ?")
        .get(attemptId) as Row | undefined;
      if (!context) return { outcome: "invalid", reason: "attempt_context_unknown", attemptId, checks: {} as Record<string, string>, claimId: null, requiredCall: null };
      if (text(context.delivery_claim_id) !== claimId || text(context.delivery_claim_state) !== "claimed") {
        return { outcome: "denied", reason: "claim_mismatch", attemptId, checks: {} as Record<string, string>, claimId: null, requiredCall: null };
      }
      const at = this.#now();
      tx.db.prepare(`UPDATE publication_attempt_context SET delivery_claim_state = 'released',
        delivery_aborted_reason = ?, updated_at = ? WHERE attempt_id = ?`).run(reason, at, attemptId);
      this.#log(tx.db, attemptId, "delivery_claim", "released", "pre_delivery_release", reason, true, at);
      return { outcome: "allowed", reason: null, attemptId, checks: { claim: "released" } as Record<string, string>, claimId: null, requiredCall: null };
    });
  }

  finishDeliveryClaim(attemptId: string, claimId: string): PublicationPreDeliveryDecision {
    return this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      const context = tx.db.prepare("SELECT * FROM publication_attempt_context WHERE attempt_id = ?")
        .get(attemptId) as Row | undefined;
      if (!context || text(context.delivery_claim_id) !== claimId || text(context.delivery_claim_state) !== "claimed") {
        return { outcome: "denied", reason: "claim_mismatch", attemptId, checks: {} as Record<string, string>, claimId: null, requiredCall: null };
      }
      tx.db.prepare("UPDATE publication_attempt_context SET delivery_claim_state = 'used', updated_at = ? WHERE attempt_id = ?")
        .run(this.#now(), attemptId);
      return { outcome: "allowed", reason: null, attemptId, checks: { claim: "used" } as Record<string, string>, claimId, requiredCall: null };
    });
  }

  // ---------------------- suppression / delivery records ---------------------

  /**
   * Record an explicit, trusted suppression fact for a handed-off attempt.
   * Suppression is separate from channel acceptance and from `delivered`; it
   * never triggers a resend, a second attempt, a phone/visibility receipt or
   * an unanswered count.
   */
  recordSuppression(input: RecordSuppressionInput): PublicationSuppressionResult {
    const attempt = this.#attempt(input.attemptId);
    if (!attempt) return { outcome: "invalid", reason: "unknown_attempt", attempt: null };
    if (input.trusted !== true) return { outcome: "denied", reason: "untrusted_suppression", attempt };
    if (attempt.state === "claimed" || attempt.state === "cancelled_before_call") {
      return { outcome: "denied", reason: "not_handed_off", attempt };
    }
    const at = input.at ?? this.#now();
    return this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      const current = tx.attempts().find((item) => item.attemptId === input.attemptId);
      if (!current) return { outcome: "invalid" as const, reason: "unknown_attempt", attempt: null };
      const changed = this.#recordSuppressionTx(
        tx, input.attemptId, input.reason ?? null, input.evidenceRef ?? null,
        input.reason ? "suppression_evidence" : "suppression", at,
      );
      return {
        outcome: changed ? "applied" as const : "duplicate" as const,
        reason: changed ? null : "no_suppression_change",
        attempt: this.#attempt(input.attemptId) ?? current,
      };
    });
  }

  /** Complete Lulu-visible record for one attempt (read-only). */
  deliveryRecord(attemptId: string): PublicationDeliveryRecord | null {
    const attempt = this.#attempt(attemptId);
    if (!attempt) return null;
    const context = this.#context(attemptId);
    const provenance = this.provenanceView(attemptId);
    const quarantined = this.quarantinedMappings(attemptId);
    const receipts = this.receipts(attemptId);
    let external: PublicationExternalRecord | null = null;
    if (context && text(context.external_decision) !== "") {
      const snapshot = parseJsonSafe<{ observedAt?: unknown } | null>(context.external_snapshot_json, null);
      external = {
        decision: text(context.external_decision), reason: text(context.external_reason) || null,
        observedAt: snapshot && typeof snapshot.observedAt === "number" ? snapshot.observedAt : null,
        recovery: count(context.external_recovery) === 1,
      };
    }
    let normalPath: PublicationDeliveryRecord["normalPath"] = "none";
    if (attempt.state === "claimed") normalPath = "first_send";
    else if (attempt.state === "handed_off" && attempt.hostCall === "pending") normalPath = "revalidated_recovery";
    else if (isUnknownAttempt(attempt)) normalPath = "reconcile_only";
    const suppressedValue = context?.suppressed === null || context?.suppressed === undefined
      ? null : count(context.suppressed) === 1;
    return {
      attemptId,
      idempotencyKey: attempt.idempotencyKey,
      proposalId: context ? text(context.proposal_id) || null : null,
      contentEventId: context ? text(context.content_event_id) || null : attempt.contentEventId,
      effectiveVersion: context ? text(context.effective_version) || null : attempt.effectiveVersion,
      substanceKey: attempt.substanceKey,
      state: attempt.state,
      layers: this.#layers(attempt),
      identity: {
        scopeRef: context ? text(context.scope_ref) : "",
        bindingEpoch: context ? text(context.binding_epoch) : "",
        sessionEpoch: context ? text(context.session_epoch) : attempt.sessionEpoch,
        generationRef: context ? text(context.generation_ref) : "",
        sessionId: context ? text(context.session_id) : "",
        routeRef: context && context.route_ref !== null && context.route_ref !== undefined
          ? text(context.route_ref) : attempt.routeRef,
        routeRevision: context ? text(context.route_revision) : "unknown",
        recipientRef: context && context.recipient_ref !== null && context.recipient_ref !== undefined
          ? text(context.recipient_ref) : null,
        policyRevision: context ? nnum(context.policy_revision) : attempt.policyRevision,
        inputSeq: context ? nnum(context.input_seq) : attempt.inputSeq,
        dayId: context ? text(context.day_id) || null : attempt.dayId,
        contentEventId: context ? text(context.content_event_id) || null : attempt.contentEventId,
        effectiveVersion: context ? text(context.effective_version) || null : attempt.effectiveVersion,
        target: context ? text(context.target) || null : null,
        contentKey: context ? text(context.content_key) || null : null,
      },
      external,
      suppression: {
        suppressed: suppressedValue,
        reason: context && context.suppression_reason !== null && context.suppression_reason !== undefined
          ? text(context.suppression_reason) : null,
      },
      provenance, quarantined, receipts,
      deliveryGate: context ? {
        state: text(context.delivery_claim_state) || "none",
        claimId: text(context.delivery_claim_id) || null,
        claimedAt: nnum(context.delivery_claimed_at),
        abortedReason: text(context.delivery_aborted_reason) || null,
      } : null,
      normalPath,
      reconcileOnly: normalPath === "reconcile_only",
    };
  }

  deliveryRecords(): PublicationDeliveryRecord[] {
    const out: PublicationDeliveryRecord[] = [];
    for (const attempt of this.#store.attempts()) {
      const record = this.deliveryRecord(attempt.attemptId);
      if (record) out.push(record);
    }
    return out;
  }

  // ------------------------------ references ---------------------------------

  recordReference(input: RecordReferenceInput): ReferenceRecordResult {
    const result = this.references.recordReference(input);
    if (result.outcome === "applied" && result.reference) {
      this.#store.transaction((tx) => {
        this.#ensure(tx.db, tx.now());
        this.#applyLayersTx(
          tx, result.reference!.attemptId, { attribution: "exact" }, "host_reference",
          result.reference!.referenceId, false,
        );
      });
    }
    return result;
  }

  resolveReference(input: ResolveReferenceInput): ReferenceResolution {
    const resolved = this.references.resolveReference(input);
    if (resolved.tier === "exact" && resolved.attemptId) {
      const attempt = this.#attempt(resolved.attemptId);
      if (attempt && attempt.state !== "cancelled_before_call" && attempt.attribution !== "exact") {
        this.#store.transaction((tx) => {
          this.#ensure(tx.db, tx.now());
          this.#applyLayersTx(
            tx, resolved.attemptId!, { attribution: "exact" }, "reference_resolution",
            resolved.referenceId, false,
          );
        });
      }
    }
    return resolved;
  }

  revokeReference(input: Parameters<ReferenceBook["revokeReference"]>[0]) {
    return this.references.revokeReference(input);
  }

  recordCorrection(input: RecordCorrectionInput): Promise<RecordCorrectionResult> {
    return this.references.recordCorrection(input);
  }

  referencesList() {
    return this.references.references();
  }

  corrections(): PublicationCorrectionRecord[] {
    return this.references.corrections();
  }

  // ------------------------------ queries ------------------------------------

  attempts(): AttemptRecord[] {
    return this.#store.attempts();
  }

  attempt(attemptId: string): AttemptRecord | null {
    return this.#attempt(attemptId) ?? null;
  }

  receipts(attemptId?: string): PublicationReceiptRecord[] {
    return this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      const rows = (attemptId
        ? tx.db.prepare("SELECT * FROM publication_receipt WHERE attempt_id = ? ORDER BY id").all(attemptId)
        : tx.db.prepare("SELECT * FROM publication_receipt ORDER BY id").all()) as Row[];
      return rows.map((row) => ({
        id: count(row.id), attemptId: text(row.attempt_id), layer: text(row.layer), value: text(row.value),
        source: text(row.source), evidenceRef: row.evidence_ref === null ? null : text(row.evidence_ref),
        trusted: count(row.trusted) === 1, at: count(row.at),
      }));
    });
  }

  unknown(): AttemptRecord[] {
    return this.#store.attempts().filter(isUnknownAttempt);
  }

  status(): PublicationStatus {
    return this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      const n = (sql: string) => count((tx.db.prepare(sql).get() as Row).n);
      const meta = tx.db.prepare("SELECT rule_version, schema_version FROM publication_meta WHERE id = 1").get() as Row | undefined;
      return {
        ruleVersion: meta ? text(meta.rule_version) : PUBLICATION_RULE_VERSION,
        schemaVersion: meta ? count(meta.schema_version) : PUBLICATION_SCHEMA_VERSION,
        attempts: tx.attempts().length,
        unknownAttempts: tx.attempts().filter(isUnknownAttempt).length,
        references: n("SELECT count(*) AS n FROM publication_reference WHERE revoked_at IS NULL"),
        corrections: n("SELECT count(*) AS n FROM publication_correction"),
        receipts: n("SELECT count(*) AS n FROM publication_receipt"),
        provenance: n("SELECT count(*) AS n FROM publication_provenance"),
        quarantined: n("SELECT count(*) AS n FROM publication_provenance_quarantine"),
        segments: n("SELECT count(*) AS n FROM publication_segment"),
      };
    });
  }
}

class PublicationRollback extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

function isUnknownAttempt(attempt: AttemptRecord): boolean {
  if (attempt.state === "cancelled_before_call") return false;
  return ["pending", "unknown"].includes(attempt.hostCall)
    || ["pending", "unknown"].includes(attempt.transcript)
    || ["pending", "unknown"].includes(attempt.channel);
}

function directChannelState(
  receipt: { readonly channel?: "accepted" | "rejected" | "submitted" | "unknown"; readonly segments?: readonly { readonly state: string }[] },
  deliveryRequested: boolean,
): string {
  if (!deliveryRequested) return "not_requested";
  if (receipt.segments && receipt.segments.length > 0) {
    const states = receipt.segments.map((segment) => segment.state);
    if (states.includes("accepted")) return "accepted";
    if (states.every((state) => state === "rejected")) return "failed";
    if (states.includes("submitted")) return "submitted";
  }
  if (receipt.channel === "accepted") return "accepted";
  if (receipt.channel === "rejected") return "failed";
  if (receipt.channel === "submitted") return "submitted";
  return "unknown";
}

/** Map a concrete host receipt to the independent layers. No receipt proves phone delivery.
 * c11@2.0: `posted` proves only the session write; `delivered` is a host
 * route signal and never upgrades the channel layer without direct channel
 * evidence. `legacy` keeps the explicit c11@1.0 adapter mapping. */
function receiptLayers(
  receipt: HostPostReceipt, deliveryRequested: boolean, legacy = false,
): Partial<Record<"hostCall" | "transcript" | "channel" | "phone", string>> {
  if (legacy) {
    switch (receipt.status) {
      case "skipped":
        return { hostCall: "skipped", transcript: "skipped", channel: "not_requested" };
      case "posted":
        return {
          hostCall: "posted", transcript: "written",
          channel: receipt.delivered === true ? "submitted" : deliveryRequested ? "unknown" : "not_requested",
        };
      case "failed":
        return receipt.stage === "transcript"
          ? { hostCall: "failed", transcript: "failed", channel: deliveryRequested ? "unknown" : "not_requested" }
          : { hostCall: "failed", transcript: "unknown", channel: deliveryRequested ? "unknown" : "not_requested" };
    }
  }
  switch (receipt.status) {
    case "skipped":
      return {
        hostCall: "skipped", transcript: "skipped",
        channel: deliveryRequested ? "unknown" : "not_requested",
      };
    case "posted": {
      let channel = directChannelState(receipt, deliveryRequested);
      return { hostCall: "posted", transcript: "written", channel };
    }
    case "failed": {
      if (receipt.stage === "transcript") {
        return {
          hostCall: "failed", transcript: "failed",
          channel: directChannelState(receipt, deliveryRequested),
        };
      }
      return {
        hostCall: "failed", transcript: "unknown",
        channel: directChannelState(receipt, deliveryRequested),
      };
    }
  }
}
