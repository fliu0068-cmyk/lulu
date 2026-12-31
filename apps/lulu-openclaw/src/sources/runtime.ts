// W07 source runtime: controlled search/read/re-read producing C08 per-article
// results. W08 drives `check`; W11 calls `recheck` before publication. Every
// search, first read and re-read is metered separately before adapter I/O.
import type {
  AdapterResult, RawSourceArticle, RecheckDecision, SourceAdapter, SourceAdapterReadRequest,
  SourceCandidateResult, SourceCheckPlan, SourceCheckTarget, SourceComparison, SourceGap, SourceGroupResult,
  SourceItemResult, SourceMeter, SourceMeterHandle, SourceMeterKind, SourceQueryRequest, SourceReadTarget,
  SourceRecheckRequest, SourceRecheckResult, SourceRefusal, SourceResultState, SourceSearchCandidate,
  SourceSearchOutcome, SourceSearchPayload, SourceSearchRequest, SourceSearchSummary, SourceType,
} from "./types.ts";
import { SOURCE_TYPES } from "./types.ts";
import { SourcePolicy } from "./policy.ts";
import { SOURCE_PARSER_VERSION, SourceContentError, compareSourceVersions, isSelfConsistentRecord, normalizeSourceArticle } from "./version.ts";

export interface SourceRuntimeOptions {
  readonly adapter: SourceAdapter;
  readonly policy: SourcePolicy;
  readonly meter?: SourceMeter;
  readonly now?: () => number;
  /** Job id used for W04 step keys. */
  readonly jobId?: string;
}

interface CursorTarget {
  readonly url: string;
  readonly sourceType: SourceType | null;
  readonly sourceId: string | null;
}

interface CursorState {
  readonly v: 1;
  readonly roundId: string;
  readonly searchDone: boolean;
  readonly searchCursor: string | null;
  readonly pending: readonly CursorTarget[];
}

function encodeCursor(state: CursorState): string {
  return Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
}

function decodeCursor(raw: string): CursorState | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const value = parsed as Record<string, unknown>;
    if (value.v !== 1 || typeof value.roundId !== "string" || typeof value.searchDone !== "boolean") return null;
    if (value.searchCursor !== null && typeof value.searchCursor !== "string") return null;
    if (!Array.isArray(value.pending)) return null;
    const pending: CursorTarget[] = [];
    for (const entry of value.pending) {
      if (!entry || typeof entry !== "object") return null;
      const item = entry as Record<string, unknown>;
      if (typeof item.url !== "string") return null;
      const candidateType = typeof item.sourceType === "string" ? item.sourceType as SourceType : null;
      const sourceType = candidateType !== null && SOURCE_TYPES.includes(candidateType) ? candidateType : null;
      const sourceId = typeof item.sourceId === "string" ? item.sourceId : null;
      pending.push({ url: item.url, sourceType, sourceId });
    }
    return {
      v: 1, roundId: value.roundId, searchDone: value.searchDone,
      searchCursor: value.searchCursor ?? null, pending,
    };
  } catch {
    return null;
  }
}

function makeItem(input: {
  readonly state: SourceResultState;
  readonly canonicalUrl: string | null;
  readonly sourceId?: string | null;
  readonly originFamily?: string | null;
  readonly sourceType?: SourceType | null;
  readonly record?: SourceRecordLike | null;
  readonly reason?: string | null;
  readonly cursor?: string | null;
  readonly verifiedVersion?: string | null;
  readonly previousVersion?: string | null;
  readonly comparison?: SourceComparison;
  readonly usable?: boolean;
  readonly invalidatesDraft?: boolean;
}): SourceItemResult {
  return {
    state: input.state,
    canonicalUrl: input.canonicalUrl,
    sourceId: input.sourceId ?? null,
    originFamily: input.originFamily ?? null,
    sourceType: input.sourceType ?? null,
    record: input.record ?? null,
    reason: input.reason ?? null,
    cursor: input.cursor ?? null,
    verifiedVersion: input.verifiedVersion ?? null,
    previousVersion: input.previousVersion ?? null,
    comparison: input.comparison ?? "none",
    usable: input.usable ?? false,
    invalidatesDraft: input.invalidatesDraft ?? false,
  };
}

// Local alias to keep makeItem's parameter list readable without importing
// the full record type in every call site.
type SourceRecordLike = NonNullable<SourceItemResult["record"]>;

interface SearchRun {
  readonly state: SourceSearchOutcome["state"];
  readonly reason: string | null;
  readonly candidates: readonly SourceCandidateResult[];
  readonly refusals: readonly SourceRefusal[];
  readonly cursor: string | null;
  readonly truncated: boolean;
  readonly budgetRefs: readonly string[];
}

interface ReadOneParams {
  readonly roundId: string;
  readonly canonicalUrl: string;
  readonly sourceType: SourceType | null;
  readonly sourceId: string | null;
  readonly provenance: "known" | "search" | "cursor" | "free";
  readonly known: NonNullable<SourceItemResult["record"]> | null;
  readonly requiredQuotes: readonly string[];
  readonly mode: "read" | "recheck";
  readonly applicableAt?: number | null;
  readonly signal: AbortSignal;
  readonly jobId: string;
}

interface ReadOneResult {
  readonly item: SourceItemResult;
  readonly budgetRefs: readonly string[];
  /** True when the adapter read was attempted. */
  readonly invoked: boolean;
}

interface GroupParts {
  readonly items: readonly SourceItemResult[];
  readonly candidates: readonly SourceCandidateResult[];
  readonly refusals: readonly SourceRefusal[];
  readonly search: SourceSearchSummary | null;
  readonly cursor: string | null;
  readonly gap: readonly SourceGap[];
  readonly budgetRefs: readonly string[];
  readonly sourcePlan: readonly string[];
}

function buildGroup(plan: SourceCheckPlan, parts: GroupParts): SourceGroupResult {
  const items = [...parts.items];
  const anyIncomplete = items.some((item) => item.state === "incomplete") || parts.cursor !== null;
  const unverifiedCandidate = parts.candidates.some((candidate) => !candidate.verified
    && (candidate.reason === "source_unverified" || candidate.reason === "time_unverified"));
  let nextReason: string | null;
  if (anyIncomplete || unverifiedCandidate) nextReason = "incomplete";
  else if (items.some((item) => item.state === "revoked")) nextReason = "revoked";
  else if (items.some((item) => item.state === "source_error")
    || parts.gap.some((entry) => entry.state === "source_error")) nextReason = "source_error";
  else if (items.some((item) => item.state === "found")) nextReason = "found";
  else if (items.some((item) => item.state === "unchanged")) nextReason = "unchanged";
  else nextReason = "no_match";
  return {
    questionId: plan.questionId,
    roundId: plan.roundId,
    subject: plan.subject,
    grantRevision: plan.grantRevision,
    claimIds: [...(plan.claimIds ?? [])],
    sourcePlan: parts.sourcePlan,
    items,
    candidates: parts.candidates,
    refusals: parts.refusals,
    search: parts.search,
    cursor: parts.cursor,
    gap: parts.gap,
    excludedHypotheses: [...(plan.excludedHypotheses ?? [])],
    nextReason,
    nextDue: null,
    budgetRefs: parts.budgetRefs,
    complete: !anyIncomplete && !unverifiedCandidate,
  };
}

function refOf(handle: SourceMeterHandle | null): string | null {
  return handle === null ? null : `${handle.jobId}:${handle.stepId}:${handle.meter}`;
}

export class SourceRuntime {
  readonly adapter: SourceAdapter;
  readonly policy: SourcePolicy;
  readonly #meter: SourceMeter | null;
  readonly #now: () => number;
  readonly #jobId: string;
  #seq = 0;

  constructor(options: SourceRuntimeOptions) {
    this.adapter = options.adapter;
    this.policy = options.policy;
    this.#meter = options.meter ?? null;
    this.#now = options.now ?? (() => Date.now());
    this.#jobId = options.jobId ?? "sources";
  }

  #nextStep(kind: SourceMeterKind, roundId: string): string {
    this.#seq += 1;
    return `${roundId}:${kind}:${this.#seq}`;
  }

  #begin(
    kind: SourceMeterKind, roundId: string, jobId: string, canonicalUrl: string | null,
  ): { readonly allowed: true; readonly handle: SourceMeterHandle | null } | { readonly allowed: false; readonly reason: string } {
    if (this.#meter === null) return { allowed: true, handle: null };
    const stepId = this.#nextStep(kind, roundId);
    const decision = this.#meter.begin({ kind, jobId, stepId, canonicalUrl });
    if (!decision.allowed) return { allowed: false, reason: decision.reason || "budget_denied" };
    return { allowed: true, handle: decision.handle };
  }

  #settle(handle: SourceMeterHandle | null, outcome: "accepted" | "failed" | "stale" | "unknown", reason: string | null = null): void {
    if (handle !== null) this.#meter?.settle(handle, { outcome, reason });
  }

  async #runSearch(
    roundId: string, query: SourceQueryRequest, searchCursor: string | null, signal: AbortSignal, jobId: string,
  ): Promise<SearchRun> {
    const authorization = this.policy.authorizeQuery(query, searchCursor);
    if (!authorization.allowed) {
      const state: SearchRun["state"] = authorization.kind === "revoked"
        ? "revoked"
        : authorization.kind === "incomplete" ? "incomplete" : "source_error";
      return {
        state, reason: authorization.reason, candidates: [],
        cursor: authorization.kind === "incomplete" ? searchCursor : null, truncated: false, budgetRefs: [],
        refusals: [{ stage: "query", target: null, reason: authorization.reason, beforeAdapterIo: true }],
      };
    }
    const allowed = authorization.query;
    const begin = this.#begin("search", roundId, jobId, null);
    if (!begin.allowed) {
      return {
        state: "incomplete", reason: `budget:${begin.reason}`, candidates: [],
        refusals: [], cursor: searchCursor, truncated: false, budgetRefs: [],
      };
    }
    const handle = begin.handle;
    const ref = refOf(handle);
    const budgetRefs = ref === null ? [] : [ref];
    let outcome: AdapterResult<SourceSearchPayload>;
    try {
      signal.throwIfAborted();
      outcome = await this.adapter.search(allowed, signal);
    } catch (error) {
      const aborted = signal.aborted;
      this.#settle(handle, "failed", aborted ? "aborted" : "adapter_exception");
      if (aborted) throw error;
      return {
        state: "source_error", reason: "adapter_exception", candidates: [], refusals: [],
        cursor: null, truncated: false, budgetRefs,
      };
    }
    if (signal.aborted) {
      this.#settle(handle, "failed", "aborted");
      signal.throwIfAborted();
    }
    const active = this.policy.checkActive({
      canonicalUrl: "", sourceId: null, originFamily: null, action: "search", now: this.#now(),
    });
    if (!active.active) {
      this.#settle(handle, "stale", active.reason ?? "revoked");
      return {
        state: "revoked", reason: active.reason ?? "revoked", candidates: [], refusals: [],
        cursor: null, truncated: false, budgetRefs,
      };
    }
    if (!outcome.ok) {
      this.#settle(handle, "failed", outcome.reason);
      return {
        state: "source_error", reason: outcome.reason, candidates: [], refusals: [],
        cursor: null, truncated: false, budgetRefs,
      };
    }

    const candidates: SourceCandidateResult[] = [];
    const refusals: SourceRefusal[] = [];
    let unverifiedRemaining = false;
    for (const candidate of outcome.value.candidates) {
      const verification = this.policy.verifyCandidate(candidate);
      candidates.push({ candidate, verified: verification.verified, read: false, reason: verification.reason });
      if (!verification.verified) {
        refusals.push({
          stage: "candidate", target: candidate.canonicalUrl,
          reason: verification.reason ?? "source_unverified", beforeAdapterIo: true,
        });
        if (verification.reason === "source_unverified" || verification.reason === "time_unverified") {
          unverifiedRemaining = true;
        }
      }
    }
    if (outcome.truncated === true) {
      this.#settle(handle, "accepted", "truncated");
      return {
        state: "incomplete", reason: "truncated", candidates, refusals,
        cursor: outcome.cursor ?? "search-cursor", truncated: true, budgetRefs,
      };
    }
    this.#settle(handle, "accepted", null);
    const verifiedCount = candidates.filter((candidate) => candidate.verified).length;
    if (verifiedCount === 0) {
      return {
        state: unverifiedRemaining ? "incomplete" : "no_match",
        reason: unverifiedRemaining ? "source_unverified" : "no_qualifying_result",
        candidates, refusals, cursor: null, truncated: false, budgetRefs,
      };
    }
    return { state: "ok", reason: null, candidates, refusals, cursor: null, truncated: false, budgetRefs };
  }

  async #readOne(params: ReadOneParams): Promise<ReadOneResult> {
    const { roundId, canonicalUrl, sourceType, sourceId, provenance, known, requiredQuotes, mode, signal, jobId } = params;
    const budgetRefs: string[] = [];
    signal.throwIfAborted();
    const effectiveType = sourceType ?? known?.sourceType ?? null;
    const expectedSourceId = sourceId ?? known?.sourceId ?? null;
    if (effectiveType === null || !SOURCE_TYPES.includes(effectiveType)) {
      return {
        item: makeItem({
          state: "source_error", canonicalUrl, sourceId: expectedSourceId,
          originFamily: known?.originFamily ?? null, sourceType: effectiveType, reason: "unsupported_source_type",
        }),
        budgetRefs, invoked: false,
      };
    }
    const check = this.policy.checkRead({
      canonicalUrl, sourceType: effectiveType, sourceId: expectedSourceId, provenance,
      applicableAt: params.applicableAt,
    });
    if (!check.allowed) {
      const state: SourceResultState = check.kind === "revoked"
        ? "revoked"
        : check.kind === "incomplete" ? "incomplete" : "source_error";
      return {
        item: makeItem({
          state, canonicalUrl, sourceId: expectedSourceId, originFamily: known?.originFamily ?? null,
          sourceType: effectiveType, reason: check.reason, invalidatesDraft: check.kind === "revoked",
        }),
        budgetRefs, invoked: false,
      };
    }

    const kind: SourceMeterKind = mode === "recheck" ? "recheck" : "read";
    const begin = this.#begin(kind, roundId, jobId, canonicalUrl);
    if (!begin.allowed) {
      return {
        item: makeItem({
          state: "incomplete", canonicalUrl, sourceId: expectedSourceId, originFamily: known?.originFamily ?? null,
          sourceType: effectiveType, reason: `budget:${begin.reason}`,
        }),
        budgetRefs, invoked: false,
      };
    }
    const handle = begin.handle;
    const ref = refOf(handle);
    if (ref !== null) budgetRefs.push(ref);

    let outcome: AdapterResult<RawSourceArticle>;
    try {
      signal.throwIfAborted();
      outcome = await this.adapter.read({
        canonicalUrl, sourceType: effectiveType, sourceId: expectedSourceId,
        purpose: mode === "recheck" ? "recheck" : "read", roundId,
      }, signal);
    } catch (error) {
      const aborted = signal.aborted;
      this.#settle(handle, "failed", aborted ? "aborted" : "adapter_exception");
      if (aborted) throw error;
      return {
        item: makeItem({
          state: "source_error", canonicalUrl, sourceId: expectedSourceId,
          originFamily: known?.originFamily ?? null, sourceType: effectiveType, reason: "adapter_exception",
        }),
        budgetRefs, invoked: true,
      };
    }
    if (signal.aborted) {
      this.#settle(handle, "failed", "aborted");
      signal.throwIfAborted();
    }

    const active = this.policy.checkActive({
      canonicalUrl, sourceId: expectedSourceId, originFamily: known?.originFamily ?? null,
      action: kind, now: this.#now(),
    });
    if (!active.active) {
      this.#settle(handle, "stale", active.reason ?? "revoked");
      return {
        item: makeItem({
          state: "revoked", canonicalUrl, sourceId: expectedSourceId,
          originFamily: known?.originFamily ?? null, sourceType: effectiveType,
          reason: active.reason ?? "revoked", invalidatesDraft: true,
        }),
        budgetRefs, invoked: true,
      };
    }
    if (!outcome.ok) {
      this.#settle(handle, "failed", outcome.reason);
      return {
        item: makeItem({
          state: "source_error", canonicalUrl, sourceId: expectedSourceId,
          originFamily: known?.originFamily ?? null, sourceType: effectiveType, reason: outcome.reason,
        }),
        budgetRefs, invoked: true,
      };
    }
    if (outcome.truncated === true) {
      const reason = typeof outcome.reason === "string" && outcome.reason.length > 0
        ? outcome.reason
        : "truncated";
      this.#settle(handle, "failed", reason);
      return {
        item: makeItem({
          state: "incomplete", canonicalUrl, sourceId: expectedSourceId,
          originFamily: known?.originFamily ?? null, sourceType: effectiveType,
          reason, cursor: outcome.cursor ?? null,
        }),
        budgetRefs, invoked: true,
      };
    }

    const raw = outcome.value;
    if (raw.canonicalUrl !== canonicalUrl) {
      this.#settle(handle, "failed", "canonical_mismatch");
      return {
        item: makeItem({
          state: "source_error", canonicalUrl, sourceId: expectedSourceId,
          originFamily: known?.originFamily ?? null, sourceType: effectiveType, reason: "canonical_mismatch",
        }),
        budgetRefs, invoked: true,
      };
    }
    const rawSourceId = (raw.sourceId ?? "").trim();
    if (expectedSourceId !== null && rawSourceId !== "" && rawSourceId !== expectedSourceId) {
      this.#settle(handle, "failed", "source_identity_mismatch");
      return {
        item: makeItem({
          state: "source_error", canonicalUrl, sourceId: expectedSourceId,
          originFamily: known?.originFamily ?? null, sourceType: effectiveType, reason: "source_identity_mismatch",
        }),
        budgetRefs, invoked: true,
      };
    }
    const resolvedSourceId = rawSourceId || expectedSourceId || "";

    let record: NonNullable<SourceItemResult["record"]>;
    try {
      record = normalizeSourceArticle(raw, {
        fetchedAt: this.#now(), parserVersion: raw.parserVersion ?? SOURCE_PARSER_VERSION, sourceType: effectiveType,
      });
    } catch (error) {
      const reason = error instanceof SourceContentError ? error.reason : "parse_failed";
      this.#settle(handle, "failed", reason);
      return {
        item: makeItem({
          state: "source_error", canonicalUrl, sourceId: resolvedSourceId || null,
          originFamily: raw.originFamily ?? known?.originFamily ?? null, sourceType: effectiveType, reason,
        }),
        budgetRefs, invoked: true,
      };
    }

    const recordCheck = this.policy.checkReadResult({
      canonicalUrl: record.canonicalUrl, sourceId: record.sourceId,
      sourceType: record.sourceType, applicableAt: record.applicableAt,
    });
    if (!recordCheck.allowed) {
      this.#settle(handle, "failed", recordCheck.reason);
      const recordState: SourceResultState = recordCheck.kind === "revoked"
        ? "revoked"
        : recordCheck.kind === "incomplete" ? "incomplete" : "source_error";
      return {
        item: makeItem({
          state: recordState,
          canonicalUrl, sourceId: record.sourceId || null, originFamily: record.originFamily,
          sourceType: record.sourceType, reason: recordCheck.reason,
          invalidatesDraft: recordCheck.kind === "revoked",
        }),
        budgetRefs, invoked: true,
      };
    }

    let item: SourceItemResult;
    if (known !== null) {
      const comparison = compareSourceVersions(known, record, requiredQuotes);
      if (comparison.kind === "same") {
        item = makeItem({
          state: "unchanged", canonicalUrl, sourceId: record.sourceId, originFamily: record.originFamily,
          sourceType: record.sourceType, record, verifiedVersion: record.version, previousVersion: known.version,
          comparison: "same", usable: true,
        });
      } else if (comparison.kind === "changed") {
        item = makeItem({
          state: "found", canonicalUrl, sourceId: record.sourceId, originFamily: record.originFamily,
          sourceType: record.sourceType, record, reason: comparison.reason,
          verifiedVersion: record.version, previousVersion: known.version,
          comparison: "changed", usable: mode === "read", invalidatesDraft: true,
        });
      } else {
        item = makeItem({
          state: "source_error", canonicalUrl, sourceId: known.sourceId || record.sourceId || null,
          originFamily: known.originFamily ?? record.originFamily, sourceType: record.sourceType,
          reason: comparison.reason, previousVersion: known.version, comparison: "incomparable",
          invalidatesDraft: true,
        });
      }
    } else {
      item = makeItem({
        state: "found", canonicalUrl, sourceId: record.sourceId, originFamily: record.originFamily,
        sourceType: record.sourceType, record, verifiedVersion: record.version, comparison: "new", usable: true,
      });
    }

    const settleReason = item.state === "source_error"
      ? `rejected:${item.reason ?? "invalid"}`
      : item.state === "found" && item.reason !== null ? item.reason : null;
    this.#settle(handle, "accepted", settleReason);
    return { item, budgetRefs, invoked: true };
  }

  /** Public search only; it never performs article reads. */
  async search(request: SourceSearchRequest, signal: AbortSignal): Promise<SourceSearchOutcome> {
    const run = await this.#runSearch(request.roundId, request.query, request.cursor ?? null, signal, request.jobId ?? this.#jobId);
    return {
      state: run.state, reason: run.reason, candidates: run.candidates, refusals: run.refusals,
      cursor: run.cursor, truncated: run.truncated, budgetRefs: run.budgetRefs,
    };
  }

  /** Read one target already known to the caller; no search is performed. */
  async read(target: SourceReadTarget, signal: AbortSignal): Promise<SourceItemResult> {
    const known = target.known ?? null;
    const onlyAllowedType = this.policy.allowedSourceTypes().length === 1
      ? this.policy.allowedSourceTypes()[0]!
      : null;
    const provenance: "known" | "cursor" | "free" = target.provenance
      ?? ((this.policy.isHostKnownTarget(target.canonicalUrl) || known !== null) ? "known" : "free");
    const result = await this.#readOne({
      roundId: target.roundId,
      canonicalUrl: target.canonicalUrl,
      sourceType: target.sourceType ?? known?.sourceType ?? onlyAllowedType,
      sourceId: target.sourceId ?? known?.sourceId ?? null,
      provenance,
      known,
      requiredQuotes: target.requiredQuotes ?? [],
      mode: "read",
      signal,
      jobId: this.#jobId,
    });
    return result.item;
  }

  /**
   * Check a planned group. A known article A that is unchanged never stops the
   * loop from reading B; when the meter refuses another unit the remaining
   * targets stay `incomplete` with a resumable cursor and explicit gap.
   */
  async check(plan: SourceCheckPlan, signal: AbortSignal): Promise<SourceGroupResult> {
    const items: SourceItemResult[] = [];
    const candidates: SourceCandidateResult[] = [];
    const refusals: SourceRefusal[] = [];
    const gap: SourceGap[] = [];
    const budgetRefs: string[] = [];
    const sourcePlan = plan.targets && plan.targets.length > 0
      ? plan.targets.map((target) => target.canonicalUrl)
      : (plan.query?.terms ?? []).map((term, index) =>
        this.policy.containsPrivateText(term) ? `term:#${index}` : `term:${term}`);
    let searchSummary: SourceSearchSummary | null = null;
    let groupCursor: string | null = null;
    const parts = (overrides: Partial<GroupParts> = {}): GroupParts => ({
      items, candidates, refusals, search: searchSummary, cursor: groupCursor, gap,
      budgetRefs, sourcePlan, ...overrides,
    });

    const binding = this.policy.checkBinding(plan);
    if (!binding.allowed) {
      const state: SourceResultState = binding.kind === "revoked" ? "revoked" : "source_error";
      refusals.push({ stage: "plan", target: null, reason: binding.reason, beforeAdapterIo: true });
      gap.push({ scope: "plan", target: null, state, reason: binding.reason });
      for (const target of plan.targets ?? []) {
        items.push(makeItem({
          state, canonicalUrl: target.canonicalUrl, sourceType: target.sourceType ?? null,
          sourceId: target.sourceId ?? null, reason: binding.reason, invalidatesDraft: state === "revoked",
        }));
      }
      if (items.length === 0) {
        items.push(makeItem({ state, canonicalUrl: null, reason: binding.reason, invalidatesDraft: state === "revoked" }));
      }
      return buildGroup(plan, parts());
    }

    let cursorState: CursorState | null = null;
    if (plan.cursor !== undefined && plan.cursor !== null) {
      cursorState = decodeCursor(plan.cursor);
      if (cursorState === null || cursorState.roundId !== plan.roundId) {
        const reason = cursorState === null ? "invalid_cursor" : "cursor_round_mismatch";
        refusals.push({ stage: "plan", target: null, reason, beforeAdapterIo: true });
        gap.push({ scope: "plan", target: null, state: "source_error", reason });
        items.push(makeItem({ state: "source_error", canonicalUrl: null, reason }));
        return buildGroup(plan, parts());
      }
    }

    const targetMap = new Map<string, SourceCheckTarget>();
    for (const target of plan.targets ?? []) targetMap.set(target.canonicalUrl, target);
    const knownMap = plan.known ?? {};
    const onlyAllowedType = this.policy.allowedSourceTypes().length === 1
      ? this.policy.allowedSourceTypes()[0]!
      : null;
    const discovered = new Map<string, SourceCandidateResult>();
    const describePending = (entry: CursorTarget): CursorTarget => {
      const target = targetMap.get(entry.url);
      const candidate = discovered.get(entry.url)?.candidate;
      const known = target?.known ?? knownMap[entry.url] ?? null;
      return {
        url: entry.url,
        sourceType: entry.sourceType ?? target?.sourceType ?? candidate?.sourceType ?? known?.sourceType ?? onlyAllowedType,
        sourceId: entry.sourceId ?? target?.sourceId ?? candidate?.sourceId ?? known?.sourceId ?? null,
      };
    };
    const fromCursor = new Set<string>(cursorState?.pending.map((entry) => entry.url) ?? []);
    let searchDone = cursorState !== null ? cursorState.searchDone : plan.query === undefined;
    const searchCursor = cursorState?.searchCursor ?? null;
    let searchResumeNeeded = false;
    let searchResumeCursor: string | null = searchCursor;

    const pendingQueue: CursorTarget[] = [];
    if (cursorState !== null) {
      for (const entry of cursorState.pending) {
        const target = targetMap.get(entry.url);
        pendingQueue.push({
          url: entry.url,
          sourceType: entry.sourceType ?? target?.sourceType ?? knownMap[entry.url]?.sourceType ?? onlyAllowedType,
          sourceId: entry.sourceId ?? target?.sourceId ?? knownMap[entry.url]?.sourceId ?? null,
        });
      }
    } else {
      for (const target of plan.targets ?? []) {
        pendingQueue.push({
          url: target.canonicalUrl,
          sourceType: target.sourceType ?? knownMap[target.canonicalUrl]?.sourceType ?? onlyAllowedType,
          sourceId: target.sourceId ?? knownMap[target.canonicalUrl]?.sourceId ?? null,
        });
      }
    }

    if (plan.query !== undefined && !searchDone) {
      const run = await this.#runSearch(plan.roundId, plan.query, searchCursor, signal, this.#jobId);
      budgetRefs.push(...run.budgetRefs);
      refusals.push(...run.refusals);
      candidates.push(...run.candidates);
      for (const candidate of run.candidates) discovered.set(candidate.candidate.canonicalUrl, candidate);
      searchSummary = { state: run.state, reason: run.reason, cursor: run.cursor, truncated: run.truncated };
      for (const candidate of run.candidates) {
        if (!candidate.verified && (candidate.reason === "source_unverified" || candidate.reason === "time_unverified")) {
          gap.push({ scope: "candidate", target: candidate.candidate.canonicalUrl, state: "incomplete", reason: candidate.reason });
        }
      }
      if (run.state === "revoked" || run.state === "source_error") {
        searchDone = true;
        gap.push({ scope: "search", target: null, state: run.state, reason: run.reason });
        if (pendingQueue.length === 0) {
          items.push(makeItem({
            state: run.state === "revoked" ? "revoked" : "source_error",
            canonicalUrl: null, reason: run.reason, invalidatesDraft: run.state === "revoked",
          }));
          return buildGroup(plan, parts());
        }
      } else if (run.state === "incomplete") {
        if (run.reason === "truncated") {
          searchDone = false;
          searchResumeNeeded = true;
          searchResumeCursor = run.cursor;
          gap.push({ scope: "search", target: null, state: "incomplete", reason: "truncated" });
        } else if (run.reason === "source_unverified") {
          searchDone = true;
          if (pendingQueue.length === 0) return buildGroup(plan, parts({ search: searchSummary }));
        } else {
          // Budget refusal happened before the search adapter I/O.
          searchDone = false;
          searchResumeNeeded = true;
          searchResumeCursor = searchCursor;
          gap.push({ scope: "search", target: null, state: "incomplete", reason: run.reason });
          const cursor = encodeCursor({
            v: 1, roundId: plan.roundId, searchDone: false,
            searchCursor: searchResumeCursor, pending: pendingQueue.map(describePending),
          });
          groupCursor = cursor;
          if (pendingQueue.length === 0) {
            items.push(makeItem({ state: "incomplete", canonicalUrl: null, reason: run.reason, cursor }));
          } else {
            for (const pending of pendingQueue) {
              items.push(makeItem({
                state: "incomplete", canonicalUrl: pending.url, sourceType: pending.sourceType,
                sourceId: pending.sourceId, reason: run.reason, cursor,
              }));
            }
          }
          return buildGroup(plan, parts({ cursor, search: searchSummary }));
        }
      } else if (run.state === "ok") {
        searchDone = true;
        if (pendingQueue.length === 0) {
          for (const candidate of run.candidates) {
            if (!candidate.verified) continue;
            pendingQueue.push({
              url: candidate.candidate.canonicalUrl,
              sourceType: candidate.candidate.sourceType ?? null,
              sourceId: candidate.candidate.sourceId ?? null,
            });
          }
        }
      } else {
        searchDone = true;
      }
    }

    const readUrls = new Set<string>();
    let readsInvoked = 0;
    for (let index = 0; index < pendingQueue.length; index++) {
      const pending = pendingQueue[index]!;
      signal.throwIfAborted();
      if (plan.maxReads !== undefined && readsInvoked >= plan.maxReads) {
        const rest = pendingQueue.slice(index);
        const cursor = encodeCursor({
          v: 1, roundId: plan.roundId, searchDone: !searchResumeNeeded,
          searchCursor: searchResumeCursor, pending: rest.map(describePending),
        });
        groupCursor = cursor;
        for (const entry of rest) {
          items.push(makeItem({
            state: "incomplete", canonicalUrl: entry.url, sourceType: entry.sourceType,
            sourceId: entry.sourceId, reason: "read_cap", cursor,
          }));
          gap.push({ scope: "article", target: entry.url, state: "incomplete", reason: "read_cap" });
        }
        break;
      }

      const target = targetMap.get(pending.url);
      const known = target?.known ?? knownMap[pending.url] ?? null;
      const requiredQuotes = target?.requiredQuotes ?? plan.requiredQuotes?.[pending.url] ?? [];
      const candidateResult = discovered.get(pending.url);
      const candidate = candidateResult?.candidate;
      const sourceType = pending.sourceType ?? target?.sourceType ?? candidate?.sourceType ?? known?.sourceType ?? onlyAllowedType;
      const sourceId = pending.sourceId ?? target?.sourceId ?? candidate?.sourceId ?? known?.sourceId ?? null;
      let provenance: "known" | "search" | "cursor" | "free";
      if (fromCursor.has(pending.url)) provenance = "cursor";
      else if (this.policy.isHostKnownTarget(pending.url) || known !== null || target?.known) provenance = "known";
      else if (discovered.has(pending.url)) provenance = "search";
      else provenance = "free";

      if (sourceType === null) {
        refusals.push({ stage: "target", target: pending.url, reason: "unsupported_source_type", beforeAdapterIo: true });
        const item = makeItem({
          state: "source_error", canonicalUrl: pending.url, sourceId,
          originFamily: known?.originFamily ?? candidate?.originFamily ?? null,
          sourceType: null, reason: "unsupported_source_type",
        });
        items.push(item);
        gap.push({ scope: "article", target: pending.url, state: "source_error", reason: "unsupported_source_type" });
        continue;
      }

      const read = await this.#readOne({
        roundId: plan.roundId,
        canonicalUrl: pending.url,
        sourceType,
        sourceId,
        provenance,
        known,
        requiredQuotes,
        mode: "read",
        signal,
        jobId: this.#jobId,
      });
      budgetRefs.push(...read.budgetRefs);
      if (read.invoked) {
        readsInvoked += 1;
        readUrls.add(pending.url);
      }
      if (!read.invoked && (read.item.state === "source_error" || read.item.state === "revoked"
        || (read.item.state === "incomplete" && !(read.item.reason ?? "").startsWith("budget:")))) {
        refusals.push({
          stage: "target", target: pending.url, reason: read.item.reason ?? "refused", beforeAdapterIo: true,
        });
      }

      if (read.item.state === "incomplete") {
        const rest = pendingQueue.slice(index);
        const cursor = encodeCursor({
          v: 1, roundId: plan.roundId, searchDone: !searchResumeNeeded,
          searchCursor: searchResumeCursor, pending: rest.map(describePending),
        });
        groupCursor = cursor;
        const reason = read.item.reason ?? "incomplete";
        items.push({ ...read.item, cursor });
        gap.push({ scope: "article", target: pending.url, state: "incomplete", reason });
        for (let next = index + 1; next < pendingQueue.length; next++) {
          const entry = pendingQueue[next]!;
          items.push(makeItem({
            state: "incomplete", canonicalUrl: entry.url, sourceType: entry.sourceType,
            sourceId: entry.sourceId, reason, cursor,
          }));
          gap.push({ scope: "article", target: entry.url, state: "incomplete", reason });
        }
        break;
      }

      items.push(read.item);
      if (read.item.state === "source_error" || read.item.state === "revoked") {
        gap.push({ scope: "article", target: pending.url, state: read.item.state, reason: read.item.reason });
      }
    }

    if (searchResumeNeeded && groupCursor === null) {
      groupCursor = encodeCursor({
        v: 1, roundId: plan.roundId, searchDone: false, searchCursor: searchResumeCursor, pending: [],
      });
    }
    if (items.length === 0 && groupCursor === null) {
      items.push(makeItem({
        state: "no_match", canonicalUrl: null, reason: "no_qualifying_result",
      }));
    }
    const finalCandidates = candidates.map((candidate) => ({
      ...candidate, read: readUrls.has(candidate.candidate.canonicalUrl),
    }));
    return buildGroup(plan, parts({
      candidates: finalCandidates, search: searchSummary, cursor: groupCursor,
    }));
  }

  /**
   * W11 pre-publication authoritative re-read. It always performs a fresh
   * adapter read (and one `external_read` reservation); local cache never
   * short-circuits it. Only a complete unchanged read returns `verified`.
   */
  async recheck(request: SourceRecheckRequest, signal: AbortSignal): Promise<SourceRecheckResult> {
    const known = request.known;
    const roundId = request.roundId ?? "recheck";
    if (!known || !known.canonicalUrl || !isSelfConsistentRecord(known)) {
      const reason = "known_version_unverifiable";
      return {
        state: "source_error", decision: "invalid", usable: false, invalidatesDraft: true,
        record: null, reason, canonicalUrl: known?.canonicalUrl ?? "",
        sourceId: known?.sourceId ?? null, originFamily: known?.originFamily ?? null,
        previousVersion: known?.version ?? "", verifiedVersion: null,
        cursor: null, gap: reason, budgetRefs: [],
      };
    }
    const read = await this.#readOne({
      roundId,
      canonicalUrl: known.canonicalUrl,
      sourceType: known.sourceType,
      sourceId: known.sourceId,
      provenance: "known",
      known,
      requiredQuotes: request.requiredQuotes ?? [],
      mode: "recheck",
      signal,
      jobId: this.#jobId,
    });
    const item = read.item;
    let decision: RecheckDecision;
    let usable: boolean;
    let invalidatesDraft = item.invalidatesDraft;
    let gap: string | null = null;
    switch (item.state) {
      case "unchanged":
        decision = "verified"; usable = true; invalidatesDraft = false;
        break;
      case "found":
        decision = "changed"; usable = false; invalidatesDraft = true;
        break;
      case "incomplete":
        decision = "incomplete"; usable = false; invalidatesDraft = false; gap = item.reason;
        break;
      case "revoked":
        decision = "revoked"; usable = false; invalidatesDraft = true; gap = item.reason;
        break;
      case "no_match":
        decision = "source_error"; usable = false; gap = item.reason;
        break;
      case "source_error": {
        const invalid = item.comparison === "incomparable"
          || item.reason === "parser_incomparable"
          || item.reason === "known_version_unverifiable"
          || item.reason === "next_version_unverifiable"
          || item.reason === "quote_unlocatable";
        decision = invalid ? "invalid" : "source_error";
        usable = false;
        if (invalid) invalidatesDraft = true;
        gap = item.reason;
        break;
      }
    }
    return {
      state: item.state,
      decision,
      usable,
      invalidatesDraft,
      record: item.record,
      reason: item.reason,
      canonicalUrl: known.canonicalUrl,
      sourceId: item.sourceId ?? known.sourceId,
      originFamily: item.originFamily ?? known.originFamily,
      previousVersion: known.version,
      verifiedVersion: item.verifiedVersion,
      cursor: item.cursor,
      gap,
      budgetRefs: read.budgetRefs,
    };
  }
}
