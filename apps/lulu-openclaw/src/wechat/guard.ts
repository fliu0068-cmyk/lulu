// Lulu-side handoff guard and claim adapter for WeChat notices.
//
// This module is a narrow, host-agnostic contract that d-host / W11 wiring can
// consume. It owns the decision to call `postSessionNotice`; it never calls the
// host itself. A caller must use `handoff()` (or claim+confirm) and must not
// call the host for an attempt directly.
//
// Guarantees:
// - First delivery and recovery revalidate the original attempt against the
//   latest authorization, binding, route, session, pending input, withdrawal,
//   content version, policy, mute and expiry immediately before handoff.
// - Stale auth or route is blocked. The guard never maps old content to a new
//   account: a fresh attempt is issued only when every latest value still
//   matches the original attempt (same binding, same route, same content).
// - Once handed to the host (even if the host call fails before a channel
//   call), the attempt is frozen to reconcile-only. It is never resent and no
//   second call is made to backfill a transcript.
// - An explicit not-handed record with valid latest state has a provable normal
//   path: recovery creates a fresh attempt with a new attempt id AND a new
//   host idempotency key. The old key is never reused.
import {
  evidenceFromHostReceipt,
  type AttemptEvidence,
  type DirectChannelEvidence,
  type HostReceipt,
} from "./evidence.ts";

export type Attempt = {
  attemptId: string;
  idempotencyKey: string;
  contentEventId: string;
  effectiveVersion: Revision;
  scopeRef: string;
  bindingEpoch: Revision;
  sessionId: string;
  sessionEpoch: Revision;
  routeRevision: Revision;
  policyRevision: number;
  authorizationRevision: Revision;
  inputSeq: number;
  dayId: string;
  binding: { accountId: string; senderId: string; epoch?: Revision };
  route: { channel: string; to: string; accountId: string; revision?: Revision; routeRef?: string | null };
  content: string;
  deliverRequested: boolean;
};

/** W01/W10 revisions are opaque strings or numbers; the guard only compares
 * them for exact equality and never parses or infers a revision. */
export type Revision = number | string;

export type LatestState = {
  authorization: { permitted: boolean; revision: Revision } | "unknown";
  binding: { accountId: string; senderId: string; epoch: Revision } | "unknown";
  route: { channel: string; to: string; accountId: string; revision: Revision; routeRef?: string | null } | "unknown";
  session: { sessionId: string; epoch: Revision } | "unknown";
  pendingInput: { unverified: boolean; inputSeq: number } | "unknown";
  content: { eventId: string; version: Revision; withdrawn: boolean } | "unknown";
  policy: { revision: number; muted: boolean; expiresAt: number } | "unknown";
  now: number;
};

export type Evaluation = { decision: "deliver" | "block"; reasons: string[] };

export function evaluateLatest(attempt: Attempt, latest: LatestState): Evaluation {
  const reasons: string[] = [];

  if (latest.authorization === "unknown") reasons.push("authorization-unknown");
  else if (!latest.authorization.permitted) reasons.push("authorization-not-permitted");
  else if (latest.authorization.revision !== attempt.authorizationRevision) reasons.push("authorization-stale-revision");

  if (latest.binding === "unknown") reasons.push("binding-unknown");
  else if (latest.binding.accountId !== attempt.binding.accountId
    || latest.binding.senderId !== attempt.binding.senderId
    || latest.binding.epoch !== attempt.bindingEpoch) reasons.push("binding-changed");

  if (latest.route === "unknown") reasons.push("route-unknown");
  else if (latest.route.channel !== attempt.route.channel
    || latest.route.to !== attempt.route.to
    || latest.route.accountId !== attempt.route.accountId
    || latest.route.revision !== attempt.routeRevision) reasons.push("route-changed");
  else if ((attempt.route.routeRef ?? null) !== (latest.route.routeRef ?? null)) reasons.push("route-changed");

  if (latest.session === "unknown") reasons.push("session-unknown");
  else if (latest.session.sessionId !== attempt.sessionId
    || latest.session.epoch !== attempt.sessionEpoch) reasons.push("session-changed");

  if (latest.pendingInput === "unknown") reasons.push("pending-input-unknown");
  else if (latest.pendingInput.unverified || latest.pendingInput.inputSeq !== attempt.inputSeq) {
    reasons.push("pending-unverified-input");
  }

  if (latest.content === "unknown") reasons.push("content-unknown");
  else if (latest.content.withdrawn) reasons.push("content-withdrawn");
  else if (latest.content.eventId !== attempt.contentEventId
    || latest.content.version !== attempt.effectiveVersion) reasons.push("content-version-changed");

  if (latest.policy === "unknown") reasons.push("policy-unknown");
  else {
    if (latest.policy.muted) reasons.push("muted");
    if (latest.policy.expiresAt <= latest.now) reasons.push("expired");
    if (latest.policy.revision !== attempt.policyRevision) reasons.push("policy-revision-changed");
  }

  return reasons.length === 0 ? { decision: "deliver", reasons: [] } : { decision: "block", reasons };
}

function fingerprintLatest(latest: LatestState): string {
  // `now` is intentionally excluded; expiry is re-evaluated with fresh `now`
  // at every check. All mutable authorization/route/session/content state is
  // included so any change between claim and confirm blocks the old attempt.
  return JSON.stringify([
    latest.authorization, latest.binding, latest.route, latest.session,
    latest.pendingInput, latest.content, latest.policy,
  ]);
}

export type HandoffState = "not_handed" | "handed" | "unknown";
export type StoredState = "prepared" | "blocked" | "claim-reserved" | "handed" | "reconciling" | "superseded";

export type Claim = { claimId: string; fingerprint: string; reservedAt: number };

export type StoredAttempt = {
  attempt: Attempt;
  handoff: HandoffState;
  state: StoredState;
  claim?: Claim;
  reasons: string[];
  receipt?: HostReceipt;
  evidence?: AttemptEvidence;
  createdAt: number;
  updatedAt: number;
};

export interface AttemptStore {
  get(attemptId: string): StoredAttempt | undefined;
  put(record: StoredAttempt): void;
  list(): StoredAttempt[];
  snapshot(): string;
  restore(json: string): void;
}

export class MemoryAttemptStore implements AttemptStore {
  #records = new Map<string, StoredAttempt>();
  constructor(snapshot?: string) {
    if (snapshot !== undefined) this.restore(snapshot);
  }
  get(attemptId: string): StoredAttempt | undefined {
    const record = this.#records.get(attemptId);
    return record === undefined ? undefined : structuredClone(record);
  }
  put(record: StoredAttempt): void {
    this.#records.set(record.attempt.attemptId, structuredClone(record));
  }
  list(): StoredAttempt[] {
    return [...this.#records.values()].map((record) => structuredClone(record));
  }
  snapshot(): string {
    return JSON.stringify([...this.#records.values()]);
  }
  restore(json: string): void {
    const records = JSON.parse(json) as StoredAttempt[];
    this.#records = new Map(records.map((record) => [record.attempt.attemptId, structuredClone(record)]));
  }
}

export type GuardOptions = {
  store?: AttemptStore;
  loadLatest: (attempt: Attempt) => LatestState | Promise<LatestState>;
  now?: () => number;
  fresh?: (previous: Attempt, ordinal: number) => { attemptId: string; idempotencyKey: string };
};

export type ClaimDecision =
  | { kind: "deliver"; claimId: string; attempt: Attempt }
  | { kind: "block"; attemptId: string; reasons: string[] }
  | { kind: "reconcile-only"; attemptId: string; reasons: string[] };

export type RecoveryDecision =
  | { kind: "fresh-attempt"; attempt: Attempt; previousAttemptId: string }
  | { kind: "block"; attemptId: string; reasons: string[] }
  | { kind: "reconcile-only"; attemptId: string; reasons: string[] };

export type HandoffDecision =
  | { kind: "handed"; attemptId: string; receipt: HostReceipt; evidence: AttemptEvidence }
  | { kind: "block"; attemptId: string; reasons: string[] }
  | { kind: "reconcile-only"; attemptId: string; reasons: string[] };

export class HandoffGuard {
  #store: AttemptStore;
  #loadLatest: (attempt: Attempt) => LatestState | Promise<LatestState>;
  #now: () => number;
  #fresh: (previous: Attempt, ordinal: number) => { attemptId: string; idempotencyKey: string };
  #claimOrdinal = 0;
  #freshOrdinal = 0;

  constructor(options: GuardOptions) {
    this.#store = options.store ?? new MemoryAttemptStore();
    this.#loadLatest = options.loadLatest;
    this.#now = options.now ?? (() => Date.now());
    this.#fresh = options.fresh ?? ((previous, ordinal) => {
      const attemptId = previous.attemptId + ":r" + ordinal;
      return { attemptId, idempotencyKey: "lulu:" + attemptId };
    });
  }

  get store(): AttemptStore { return this.#store; }

  get(attemptId: string): StoredAttempt | undefined { return this.#store.get(attemptId); }

  add(attempt: Attempt): StoredAttempt {
    if (this.#store.get(attempt.attemptId)) throw Error("Attempt already exists: " + attempt.attemptId);
    const at = this.#now();
    const record: StoredAttempt = {
      attempt: structuredClone(attempt),
      handoff: "not_handed",
      state: "prepared",
      reasons: [],
      createdAt: at,
      updatedAt: at,
    };
    this.#store.put(record);
    return record;
  }

  async claim(attemptId: string): Promise<ClaimDecision> {
    const before = this.#store.get(attemptId);
    if (!before) return { kind: "block", attemptId, reasons: ["attempt-not-found"] };
    if (before.state === "superseded") {
      return { kind: "block", attemptId, reasons: ["attempt-superseded"] };
    }
    if (before.handoff !== "not_handed") {
      before.state = "reconciling";
      before.updatedAt = this.#now();
      this.#store.put(before);
      return {
        kind: "reconcile-only", attemptId,
        reasons: [before.handoff === "handed" ? "already-handed-to-host" : "handoff-state-unknown"],
      };
    }
    const latest = await this.#loadLatest(structuredClone(before.attempt));
    const record = this.#store.get(attemptId);
    if (!record) return { kind: "block", attemptId, reasons: ["attempt-disappeared"] };
    if (record.state === "superseded") {
      return { kind: "reconcile-only", attemptId, reasons: ["attempt-superseded"] };
    }
    if (record.handoff !== "not_handed") {
      record.state = "reconciling";
      record.updatedAt = this.#now();
      this.#store.put(record);
      return {
        kind: "reconcile-only", attemptId,
        reasons: [record.handoff === "handed" ? "handed-during-revalidation" : "handoff-state-unknown"],
      };
    }
    const evaluation = evaluateLatest(record.attempt, latest);
    if (evaluation.decision !== "deliver") {
      record.state = "blocked";
      record.claim = undefined;
      record.reasons = evaluation.reasons;
      record.updatedAt = this.#now();
      this.#store.put(record);
      return { kind: "block", attemptId, reasons: evaluation.reasons };
    }
    this.#claimOrdinal += 1;
    const claim: Claim = {
      claimId: "claim-" + this.#claimOrdinal,
      fingerprint: fingerprintLatest(latest),
      reservedAt: this.#now(),
    };
    record.claim = claim;
    record.state = "claim-reserved";
    record.reasons = [];
    record.updatedAt = this.#now();
    this.#store.put(record);
    return { kind: "deliver", claimId: claim.claimId, attempt: structuredClone(record.attempt) };
  }

  async handoff(
    attemptId: string,
    invoke: (attempt: Attempt) => Promise<HostReceipt>,
  ): Promise<HandoffDecision> {
    const claimed = await this.claim(attemptId);
    if (claimed.kind !== "deliver") return claimed;

    const reserved = this.#store.get(attemptId);
    if (!reserved || reserved.claim?.claimId !== claimed.claimId) {
      return { kind: "block", attemptId, reasons: ["claim-lost-before-confirm"] };
    }

    // Last-moment check. If there is a wait here, state can change; after this
    // await we compare against the claim fingerprint and re-read the store.
    const latest = await this.#loadLatest(structuredClone(reserved.attempt));
    const record = this.#store.get(attemptId);
    if (!record) return { kind: "block", attemptId, reasons: ["attempt-disappeared"] };
    if (record.handoff !== "not_handed") {
      record.state = "reconciling";
      record.updatedAt = this.#now();
      this.#store.put(record);
      return {
        kind: "reconcile-only", attemptId,
        reasons: [record.handoff === "handed" ? "handed-during-confirm" : "handoff-state-unknown"],
      };
    }
    if (record.claim?.claimId !== claimed.claimId) {
      record.state = "blocked";
      record.reasons = ["claim-lost-before-confirm"];
      record.updatedAt = this.#now();
      this.#store.put(record);
      return { kind: "block", attemptId, reasons: ["claim-lost-before-confirm"] };
    }
    const evaluation = evaluateLatest(record.attempt, latest);
    const changed = fingerprintLatest(latest) !== record.claim.fingerprint;
    if (evaluation.decision !== "deliver" || changed) {
      const reasons = [...evaluation.reasons, ...(changed ? ["state-changed-between-claim-and-confirm"] : [])];
      record.claim = undefined;
      record.state = "blocked";
      record.reasons = reasons;
      record.updatedAt = this.#now();
      this.#store.put(record);
      return { kind: "block", attemptId, reasons };
    }

    // Atomic handoff: synchronous store write, then invoke the host in the same
    // turn without any intervening await. Once this flag is set the attempt is
    // frozen even if the host call fails before touching the channel.
    record.handoff = "handed";
    record.state = "handed";
    record.claim = undefined;
    record.reasons = [];
    record.updatedAt = this.#now();
    this.#store.put(record);

    let receipt: HostReceipt;
    try {
      receipt = await invoke(structuredClone(record.attempt));
    } catch (error) {
      receipt = { status: "failed", stage: "delivery", error: String(error) };
    }
    return this.recordReceipt(attemptId, receipt);
  }

  recordReceipt(attemptId: string, receipt: HostReceipt, direct?: DirectChannelEvidence): HandoffDecision {
    const record = this.#store.get(attemptId);
    if (!record) return { kind: "block", attemptId, reasons: ["attempt-not-found"] };
    const evidence = evidenceFromHostReceipt({
      attemptId,
      deliverRequested: record.attempt.deliverRequested,
      channel: record.attempt.route.channel,
      to: record.attempt.route.to,
      accountId: record.attempt.route.accountId,
      idempotencyKey: record.attempt.idempotencyKey,
    }, receipt, direct);
    record.receipt = structuredClone(receipt);
    record.evidence = evidence;
    // A receipt never turns a handed attempt back into a sendable one.
    if (record.handoff !== "not_handed" && record.state !== "superseded") record.state = "handed";
    record.updatedAt = this.#now();
    this.#store.put(record);
    return { kind: "handed", attemptId, receipt, evidence };
  }

  async recover(attemptId: string): Promise<RecoveryDecision> {
    const original = this.#store.get(attemptId);
    if (!original) return { kind: "block", attemptId, reasons: ["attempt-not-found"] };
    if (original.state === "superseded") {
      return { kind: "reconcile-only", attemptId, reasons: ["attempt-superseded"] };
    }
    if (original.handoff !== "not_handed") {
      original.state = "reconciling";
      original.claim = undefined;
      original.reasons = [original.handoff === "handed" ? "already-handed-to-host" : "handoff-state-unknown"];
      original.updatedAt = this.#now();
      this.#store.put(original);
      return { kind: "reconcile-only", attemptId, reasons: original.reasons };
    }

    // A reserved claim never reached the host (handoff is still not_handed).
    // Clear it and revalidate; a change in the meantime blocks the old attempt.
    const before = this.#store.get(attemptId)!;
    before.claim = undefined;
    before.state = "prepared";
    before.updatedAt = this.#now();
    this.#store.put(before);

    const latest = await this.#loadLatest(structuredClone(before.attempt));
    const record = this.#store.get(attemptId);
    if (!record) return { kind: "block", attemptId, reasons: ["attempt-disappeared"] };
    if (record.handoff !== "not_handed") {
      record.state = "reconciling";
      record.claim = undefined;
      record.reasons = [record.handoff === "handed" ? "handed-during-recovery" : "handoff-state-unknown"];
      record.updatedAt = this.#now();
      this.#store.put(record);
      return { kind: "reconcile-only", attemptId, reasons: record.reasons };
    }
    if (record.claim) {
      // Another caller claimed while recovery was revalidating. Never create a
      // competing fresh attempt.
      return { kind: "block", attemptId, reasons: ["claim-in-progress"] };
    }
    const evaluation = evaluateLatest(record.attempt, latest);
    if (evaluation.decision !== "deliver") {
      record.state = "blocked";
      record.reasons = evaluation.reasons;
      record.updatedAt = this.#now();
      this.#store.put(record);
      return { kind: "block", attemptId, reasons: evaluation.reasons };
    }

    this.#freshOrdinal += 1;
    const identity = this.#fresh(record.attempt, this.#freshOrdinal);
    if (identity.attemptId === record.attempt.attemptId || identity.idempotencyKey === record.attempt.idempotencyKey) {
      return { kind: "block", attemptId, reasons: ["fresh-identity-must-differ"] };
    }
    const fresh: Attempt = {
      ...structuredClone(record.attempt),
      attemptId: identity.attemptId,
      idempotencyKey: identity.idempotencyKey,
    };
    record.state = "superseded";
    record.reasons = ["fresh-attempt-created-after-revalidation"];
    record.updatedAt = this.#now();
    this.#store.put(record);
    this.add(fresh);
    return { kind: "fresh-attempt", attempt: fresh, previousAttemptId: attemptId };
  }
}
