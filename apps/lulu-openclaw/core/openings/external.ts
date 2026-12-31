// W10 C10@2.0 external-sync state machine (decisions 08 and 09).
//
// This is a pure evaluator over facts the host proves through an explicitly
// injected policy port. It never opens a channel, never claims an attempt,
// never counts an opening and never enables a production switch. The book
// records the returned decision next to the proposal/attempt so host callers
// and W12 status can observe the final state.

import type {
  OpeningExternalDecision, OpeningExternalPolicySnapshot, OpeningExternalSyncResult,
  OpeningInvitationRecord, OpeningProposal, OpeningPetState,
} from "./types.ts";
import type { ScopeState } from "../store/types.ts";

const CLOCK_SKEW_MS = 60_000;

export interface OpeningExternalEvaluationFacts {
  readonly proposal: OpeningProposal;
  readonly attempt: {
    readonly routeRevision: string | null;
    readonly channelBindingRef: string | null;
  } | null;
  readonly invitation: OpeningInvitationRecord | null;
  readonly state: ScopeState;
  readonly pendingInputs: number;
  readonly unverifiedInputs: number;
  readonly snapshot: OpeningExternalPolicySnapshot;
  readonly at: number;
  readonly maxAgeMs: number;
  readonly petMaxAgeMs: number;
}

export type OpeningExternalEvaluation = Pick<
  OpeningExternalSyncResult, "decision" | "reason" | "observedAt" | "checks"
>;

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function petOf(
  snapshot: OpeningExternalPolicySnapshot, at: number, maxAgeMs: number,
): { readonly state: OpeningPetState; readonly fresh: boolean } {
  const pet = snapshot.pet;
  if (!pet || !finite(pet.observedAt) || pet.observedAt > at + CLOCK_SKEW_MS) {
    return { state: "unknown", fresh: false };
  }
  if (at - pet.observedAt > maxAgeMs) return { state: "unknown", fresh: false };
  if (pet.state !== "online" && pet.state !== "offline" && pet.state !== "unknown") {
    return { state: "unknown", fresh: false };
  }
  return { state: pet.state, fresh: true };
}

export function evaluateOpeningExternalSync(facts: OpeningExternalEvaluationFacts): OpeningExternalEvaluation {
  const { proposal, attempt, invitation, state, snapshot, at } = facts;
  const checks: Record<string, string> = {};
  const observedAt = finite(snapshot?.observedAt) ? snapshot.observedAt : null;
  const done = (
    decision: OpeningExternalDecision, reason: string | null,
  ): OpeningExternalEvaluation => ({ decision, reason, observedAt, checks });
  const stop = (
    check: string, decision: OpeningExternalDecision, reason: string,
  ): OpeningExternalEvaluation => {
    checks[check] = decision === "deferred_pending_recheck" ? "deferred"
      : decision === "not_requested" ? "not_requested"
        : decision === "main_only_fallback" ? "main_only" : "blocked";
    checks.decision = decision;
    return done(decision, reason);
  };

  // ---- 1. First process main-session safety: withdrawal, pending/unverified
  // input, expiry and mute. Binding/route are WeChat-sync requirements and are
  // deliberately checked later, only on the sync path.
  if (proposal.state === "withdrawn") return stop("withdrawal", "blocked", "proposal_withdrawn");
  if (invitation) {
    if (invitation.ineligibleReason) return stop("withdrawal", "blocked", "invitation_ineligible");
    if (["withdrawn", "expired", "skipped"].includes(invitation.responseState)) {
      return stop("withdrawal", "blocked", "invitation_" + invitation.responseState);
    }
  }
  checks.withdrawal = "ok";
  if (facts.unverifiedInputs > 0) {
    return stop("pending_input", "deferred_pending_recheck", "unverified_input");
  }
  if (facts.pendingInputs > 0) {
    return stop("pending_input", "deferred_pending_recheck", "pending_input");
  }
  checks.pending_input = "ok";
  if (at >= proposal.expiresAt || at >= proposal.snapshot.candidate.validUntil) {
    return stop("expiry", "blocked", "expired");
  }
  checks.expiry = "ok";
  if (snapshot.muted === true) return stop("mute", "blocked", "muted");
  if (snapshot.muted !== false) return stop("mute", "deferred_pending_recheck", "mute_unknown");
  checks.mute = "ok";

  // ---- 2. Re-evaluate fresh policy facts. No independent WeChat permission,
  // capability not ready/closed, or at-time ineligible means external is
  // simply not requested: the main session may proceed, and WeChat
  // binding/route/listener/health/pet must not be demanded for this branch.
  if (!finite(snapshot.observedAt) || snapshot.observedAt > at + CLOCK_SKEW_MS) {
    return stop("freshness", "deferred_pending_recheck", "policy_observed_at_unknown");
  }
  if (at - snapshot.observedAt > facts.maxAgeMs) {
    return stop("freshness", "deferred_pending_recheck", "policy_stale");
  }
  checks.freshness = "ok";
  if (snapshot.permission !== "granted") {
    return stop("permission", "not_requested", "permission_" + snapshot.permission);
  }
  checks.permission = "ok";
  if (snapshot.capability === "unknown") {
    return stop("capability", "deferred_pending_recheck", "capability_unknown");
  }
  if (snapshot.capability !== "ready") {
    return stop("capability", "not_requested", "capability_not_ready");
  }
  checks.capability = "ok";
  if (snapshot.eligibility === "unknown") {
    return stop("eligibility", "deferred_pending_recheck", "eligibility_unknown");
  }
  if (snapshot.eligibility !== "eligible") {
    return stop("eligibility", "not_requested", "eligibility_ineligible");
  }
  checks.eligibility = "ok";

  // ---- 3. Listener / inbound / outbound / explicit availability are judged
  // independently. A confirmed failure is "WeChat unavailable"; an unknown
  // fact is never guessed and never treated as available. Neither the
  // confirmed-unavailable main-only branch nor the offline deferral requires
  // a proven WeChat binding/route.
  const definite: string[] = [];
  const unknown: string[] = [];
  if (snapshot.availability === "unavailable") definite.push("availability_unavailable");
  else if (snapshot.availability !== "available") unknown.push("availability_unknown");
  if (snapshot.listener === "duplicate") definite.push("listener_duplicate");
  else if (snapshot.listener === "none") definite.push("listener_none");
  else if (snapshot.listener !== "unique") unknown.push("listener_unknown");
  if (snapshot.inbound === "degraded") definite.push("inbound_degraded");
  else if (snapshot.inbound !== "healthy") unknown.push("inbound_unknown");
  if (snapshot.outbound === "degraded") definite.push("outbound_degraded");
  else if (snapshot.outbound !== "healthy") unknown.push("outbound_unknown");
  if (definite.length === 0 && unknown.length > 0) {
    return stop("health", "deferred_pending_recheck", unknown[0]!);
  }
  if (definite.length > 0) {
    checks.listener = snapshot.listener === "unique" ? "ok" : snapshot.listener;
    checks.inbound = snapshot.inbound;
    checks.outbound = snapshot.outbound;
    const pet = petOf(snapshot, at, facts.petMaxAgeMs);
    checks.pet = pet.fresh ? pet.state : "unknown_or_stale";
    const cause = definite[0]!;
    if (!pet.fresh || pet.state === "unknown") {
      checks.decision = "deferred_pending_recheck";
      return done("deferred_pending_recheck", "wechat_unavailable:" + cause + ":pet_unknown");
    }
    if (pet.state === "online") {
      checks.decision = "main_only_fallback";
      return done("main_only_fallback", "wechat_unavailable:" + cause);
    }
    // Pet offline: keep the candidate re-evaluable; never pre-claim/count.
    checks.decision = "deferred_pending_recheck";
    return done("deferred_pending_recheck", "wechat_unavailable:" + cause + ":pet_offline");
  }
  checks.listener = "ok";
  checks.inbound = "ok";
  checks.outbound = "ok";
  const pet = petOf(snapshot, at, facts.petMaxAgeMs);
  // When WeChat is available, the pet state never blocks the WeChat sync.
  checks.pet = pet.fresh ? pet.state : "not_required";

  // ---- 4. Sync-only requirements: valid binding, route and revision. A
  // stale or missing binding/route defers; a changed binding/route is a
  // safety block and old content is never redirected to the new account.
  if (proposal.bindingEpoch !== state.bindingEpoch) return stop("rebind", "blocked", "rebind");
  if (!snapshot.binding) return stop("rebind", "deferred_pending_recheck", "binding_unknown");
  if (snapshot.binding.bindingEpoch !== state.bindingEpoch) return stop("rebind", "blocked", "rebind");
  if (attempt?.channelBindingRef) {
    if (!nonEmpty(snapshot.binding.channelBindingRef)) {
      return stop("rebind", "deferred_pending_recheck", "channel_binding_unknown");
    }
    if (snapshot.binding.channelBindingRef !== attempt.channelBindingRef) {
      return stop("rebind", "blocked", "rebind");
    }
  }
  checks.rebind = "ok";
  const expectedRoute = proposal.snapshot.route?.routeRef
    ?? proposal.snapshot.candidate.routeRef ?? null;
  if (!nonEmpty(expectedRoute)) return stop("route", "deferred_pending_recheck", "route_unknown");
  if (!nonEmpty(snapshot.binding.routeRef) || snapshot.binding.routeRef !== expectedRoute) {
    return stop("route", "blocked", "route_changed");
  }
  if (!nonEmpty(snapshot.binding.routeRevision)) {
    return stop("route", "deferred_pending_recheck", "route_revision_unknown");
  }
  if (attempt?.routeRevision && attempt.routeRevision !== "unknown"
    && snapshot.binding.routeRevision !== attempt.routeRevision) {
    return stop("route", "blocked", "route_changed");
  }
  checks.route = "ok";
  checks.decision = "sync";
  return done("sync", null);
}
