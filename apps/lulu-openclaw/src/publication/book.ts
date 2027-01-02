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
import { ReferenceBook } from "./reference.ts";
import { ensurePublicationSchema, PUBLICATION_RULE_VERSION, PUBLICATION_SCHEMA_VERSION } from "./schema.ts";
import type {
  AttemptLayers, HostPostReceipt, PublicationCorrectionRecord, PublicationEvidenceInput,
  PublicationEvidenceResult, PublicationOptions, PublicationOutcome, PublicationPublishInput,
  PublicationReceiptRecord, PublicationReconcileResult, PublicationResult, PublicationStatus,
  OpeningTimingInput, RecordCorrectionInput, RecordCorrectionResult, RecordReferenceInput, ReferenceRecordResult,
  ReferenceResolution, ResolveReferenceInput,
} from "./types.ts";

type Layer = "host_call" | "transcript" | "channel" | "phone" | "attribution";
type Row = Record<string, unknown>;

const text = (value: unknown): string => (value === null || value === undefined ? "" : String(value));
const count = (value: unknown): number => Number(value ?? 0);

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function finish(proposalId: string, overrides: Partial<PublicationResult> = {}): PublicationResult {
  return {
    outcome: "blocked", reason: null, proposalId, attemptId: null, attempt: null, receipt: null, layers: null,
    hostCalls: 0, reads: 0, verifyModelCalls: 0, externalRequested: false, delivered: false,
    externalSubmitted: false, externalFallback: false, ...overrides,
  };
}

function layersOf(attempt: AttemptRecord): AttemptLayers {
  return {
    hostCall: attempt.hostCall, transcript: attempt.transcript, channel: attempt.channel,
    phone: attempt.phone, attribution: attempt.attribution,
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
  readonly #timeZone: string;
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
    this.#timeZone = options.timeZone ?? this.#budget.timeZone ?? "Asia/Shanghai";
    this.references = new ReferenceBook({
      store: options.store, now: this.#now, openings: options.openings,
      ...(options.owner !== undefined ? { owner: options.owner } : {}),
      ...(options.referenceTtlMs !== undefined ? { referenceTtlMs: options.referenceTtlMs } : {}),
      ...(options.onCorrection !== undefined ? { onCorrection: options.onCorrection } : {}),
    });
    this.#store.transaction((tx) => this.#ensure(tx.db, tx.now()));
  }

  #ensure(db: DatabaseSync, at: number): void {
    ensurePublicationSchema(db);
    const meta = db.prepare("SELECT id FROM publication_meta WHERE id = 1").get() as Row | undefined;
    if (!meta) {
      db.prepare("INSERT INTO publication_meta(id, schema_version, rule_version, updated_at) VALUES (1,?,?,?)")
        .run(PUBLICATION_SCHEMA_VERSION, PUBLICATION_RULE_VERSION, at);
    }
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

    const externalRequested = input.external === true;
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
    if (expectedRoute !== null && hostSession.routeRef !== expectedRoute) {
      this.#discard(proposalId, "route_changed");
      return finish(proposalId, {
        outcome: "blocked", reason: "route_changed", reads, verifyModelCalls: 1, externalRequested,
      });
    }
    const externalEnabled = this.#externalDelivery === "enabled" && hostSession.deliveryApproved
      && hostSession.routeRef !== null;
    const deliver = externalRequested && externalEnabled;
    const externalFallback = externalRequested && !deliver;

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
    const claimCtx: ClaimContext = {
      proposalId, contentEventId: proposal.contentEventId, effectiveVersion: proposal.version,
      substanceKey, sessionEpoch: proposal.sessionEpoch, target: candidate.target,
      contentKey: proposal.contentKey, requiredGrants: candidate.requiredGrants,
      proposalCreatedAt: proposal.createdAt, pinned, dayId, now: claimNow, timing,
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
        });
        if (linked.outcome !== "applied" && linked.outcome !== "duplicate") {
          throw new PublicationRollback(linked.reason ?? "attempt_link_failed");
        }
        tx.db.prepare(`INSERT INTO publication_attempt_meta
          (attempt_id, proposal_id, delivery_requested, external_requested, verify_budget_ref, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?)
          ON CONFLICT(attempt_id) DO UPDATE SET updated_at = excluded.updated_at`).run(
          attemptId, proposalId, deliver ? 1 : 0, externalRequested ? 1 : 0,
          verifyKey.jobId + ":" + verifyKey.stepId + ":" + verifyKey.meter, claimNow, claimNow,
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
        attempt: claim.attempt, layers: claim.attempt ? layersOf(claim.attempt) : null,
        reads, verifyModelCalls: 1, externalRequested, externalFallback,
      });
    }
    const claimedAttempt = claim.attempt;

    // ---- final local + route check before the irreversible handoff ----------
    const hostNow = await this.#host.current(signal);
    // The last host timing read happens after the placeholder and immediately
    // before the handoff transaction; `#timing` is never the earlier snapshot.
    const callTiming = await this.#freshTiming(signal);
    const routeProblem = (hostNow === null
      ? "host_session_unknown"
      : hostNow.sessionId !== hostSession.sessionId || hostNow.generationRef !== hostSession.generationRef
        ? "session_changed"
        : expectedRoute !== null && hostNow.routeRef !== expectedRoute ? "route_changed" : null);
    const cancelled = this.#store.transaction((tx) => {
      this.#ensure(tx.db, tx.now());
      const now = this.#now();
      let reason: string | null = signal.aborted ? "cancelled" : routeProblem ?? this.#preCallProblem(tx, claimCtx, now);
      if (reason === null && callTiming === null) reason = "attention_unknown";
      if (reason === null && callTiming !== null) {
        const timing = this.#openings.checkPreCallTiming(proposalId, now, callTiming);
        if (!timing.allowed) reason = timing.reason ?? "timing_denied";
      }
      if (reason) {
        tx.cancelAttemptBeforeCall(attemptId, reason);
        this.#log(tx.db, attemptId, "host_call", "skipped", "pre_call_recheck", reason, true, now);
        return { ok: false as const, reason };
      }
      const handed = tx.recordAttemptReceipt({ attemptId, state: "handed_off" });
      if (handed.outcome !== "applied") return { ok: false as const, reason: handed.reason ?? "handoff_failed" };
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
      return finish(proposalId, {
        outcome: "cancelled_before_call", reason: cancelled.reason, attemptId, attempt,
        layers: layersOf(attempt), reads, verifyModelCalls: 1, externalRequested, externalFallback,
      });
    }

    // ---- one host publication call, after the handoff ----------------------
    const attemptBefore = this.#attempt(attemptId) ?? claimedAttempt;
    let receipt: HostPostReceipt | null = null;
    let thrown = false;
    try {
      receipt = await this.#host.post({
        attemptId, idempotencyKey, text: proposal.text,
        notice: {
          type: "lulu-opening", text: proposal.text,
          data: {
            id: attemptId, attemptId, proposalId, contentEventId: proposal.contentEventId,
            effectiveVersion: proposal.version, idempotencyKey, kind: proposal.origin,
          },
        },
        deliver, routeRef: hostSession.routeRef, generationRef: hostSession.generationRef,
        sessionId: hostSession.sessionId, contentEventId: proposal.contentEventId,
        effectiveVersion: proposal.version, origin: proposal.origin, target: candidate.target,
      }, signal);
    } catch {
      thrown = true;
    }
    let finalAttempt = attemptBefore;
    let outcome: PublicationOutcome = "unknown";
    let reason: string | null = thrown ? "host_call_unknown" : null;
    if (!thrown && receipt) {
      const next = receiptLayers(receipt, deliver);
      const conclusive = receipt.status === "posted" || receipt.status === "skipped" || receipt.status === "failed";
      const applied = this.#store.transaction((tx) => {
        this.#ensure(tx.db, tx.now());
        return this.#applyLayersTx(
          tx, attemptId, next, "host_receipt", "host_call", conclusive,
        );
      });
      if (applied.attempt) finalAttempt = applied.attempt;
      if (receipt.status === "posted") {
        outcome = "published";
        reason = externalFallback ? "external_not_proven" : null;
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
        this.#openings.observeInvitation({ attemptId, observation: "not_visible", windowEnded: true, at: this.#now() });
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
        return this.#applyLayersTx(tx, attemptId, {
          hostCall: "unknown", transcript: "unknown", channel: deliver ? "unknown" : "not_requested",
        }, "host_receipt", "host_call_timeout", false);
      });
      if (applied.attempt) finalAttempt = applied.attempt;
    }
    return finish(proposalId, {
      outcome, reason, attemptId, attempt: finalAttempt, receipt, layers: layersOf(finalAttempt),
      hostCalls: 1, reads, verifyModelCalls: 1, externalRequested, externalFallback,
      delivered: finalAttempt.channel === "submitted" || finalAttempt.channel === "accepted",
      externalSubmitted: finalAttempt.channel === "submitted" || finalAttempt.channel === "accepted",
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
      const attempt = result.attempt ?? current;
      return {
        outcome: result.changed.length > 0 ? "applied" as const : "duplicate" as const,
        reason: result.changed.length > 0 ? null : "no_layer_changed",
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
    }
    const after = this.#store.attempts();
    const final = attemptId ? after.filter((item) => item.attemptId === attemptId) : after;
    return { inspected, advanced, unknown: final.filter(isUnknownAttempt).length, attempts: final };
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

/** Map a concrete host receipt to the independent layers. No receipt proves phone delivery. */
function receiptLayers(
  receipt: HostPostReceipt, deliveryRequested: boolean,
): Partial<Record<"hostCall" | "transcript" | "channel" | "phone", string>> {
  switch (receipt.status) {
    case "skipped":
      return { hostCall: "skipped", transcript: "skipped", channel: "not_requested" };
    case "posted": {
      const channel = receipt.delivered === true
        ? "submitted" : deliveryRequested ? "unknown" : "not_requested";
      return { hostCall: "posted", transcript: "written", channel };
    }
    case "failed": {
      if (receipt.stage === "transcript") {
        return {
          hostCall: "failed", transcript: "failed",
          channel: deliveryRequested ? "unknown" : "not_requested",
        };
      }
      return {
        hostCall: "failed", transcript: "unknown",
        channel: deliveryRequested ? "unknown" : "not_requested",
      };
    }
  }
}
