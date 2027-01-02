// Layer-10 W02: opt-in admission, batching and joint observation for the
// OpenClaw plugin service. This is the only writer of the layer-10 store in
// this package. It records proposals as inert evidence/derived objects and
// protective holds; it never applies control, interest or feedback authority.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import {
  ControlBook, LayerStore, StorageError, applyObservationControls, ingestInterestObservation,
  recentInterestExperiences, resetInterestSession,
} from "../../core/index.ts";
import type { AppliedControlRecord, DelegationInput, QuestionAnswerInput } from "../../core/index.ts";
import {
  release as releaseBudget, reserve as reserveBudget, settle as settleBudget, start as startBudget,
} from "../../core/budget/index.ts";
import type { DerivedMemberInput, InboundEvent } from "../../core/store/types.ts";
import type { Config } from "../config.ts";
import type { Model } from "../model.ts";
import { DEFAULT_MAX_BATCH_CHARS, eligibilityAt, fitBatch, headUnresolved, readyRun } from "./batch.ts";
import {
  OBSERVATION_FORMAT, OBSERVATION_FORMAT_V2, ObservationFormatError, UNBOUNDED_TARGET, boundedCatalog, isTightening,
  observationPromptV1, observationPromptV2, parseObservationV1, parseObservationV2,
  validateAnswerToolArgs, validateDelegateToolArgs,
  type AnswerRequest, type ControlKind, type DelegateRequest, type ObservationCatalog, type ParsedItem,
  type ParsedItemV2, type ParsedObservationV2, type RequestProposal,
} from "./protocol.ts";
import { deniedToolResult, type Layer10ToolResult, type RegistrationView } from "./tools.ts";

type Job = Parameters<PluginServiceSchedulerV1["schedule"]>[0];

export interface Layer10Options {
  /** Exact store file. Overrides root. Must already exist unless create is true. */
  file?: string;
  /** Private directory holding one store per verified profile/binding. */
  root?: string;
  /** Explicit provisioning only; normal startup must leave this false. */
  create?: boolean;
  /** Program-issued candidates. W03/W06/W07 replace this placeholder. */
  catalog?: ObservationCatalog | (() => ObservationCatalog);
  /** Bound on the total owner-text code units sent in one observation. */
  maxBatchChars?: number;
  /** Host-injected urgency signal. It ends the window early, never reorders. */
  urgent?: (message: { source: "pet" | "weixin"; messageId: string; text: string }) => boolean;
  /** Observation lease; should exceed the existing 20 s model timeout. */
  leaseMs?: number;
  busyTimeoutMs?: number;
  /** W12 safety journal used for deletion increments when backups are enabled. */
  journalFile?: string;
  /** W03→W12 write-ahead hook for applied forgets (runs inside commit). */
  beforeForgetCommit?: (forget: {
    readonly target: string; readonly purpose: string;
    readonly revokedRootIds: readonly string[]; readonly forgetTargets: readonly string[];
  }) => void;
  /**
   * W13: when the formal configuration keeps `learning` off while
   * `observation` is on, the W06 ingest in the B transaction must not run.
   * Omitted means enabled, so injected/E1 observation tests are unchanged.
   */
  learning?: boolean;
  /** W03: current content instance for a skip-once control (W10/W11 supply it). */
  contentInstance?: (target: string, purpose: string) => string | undefined;
  /**
   * W11: called after an authenticated owner input is registered (fresh or
   * duplicate) with any host-verified reply metadata. Reference resolution and
   * attribution stay in W11; the controller never guesses from text.
   */
  reference?: (input: Layer10InboundReference) => void;
  /** W03: context for ambiguities so a scoped hold/question can be created. */
  ambiguity?: (context: {
    incidentId: string; eventId: string; target: string; purpose: string; reason: string;
    /** Current verified owner input text, for a conservative closing check. */
    text?: string;
  }) => {
    question?: {
      action: "close" | "skip" | "clarify";
      yesMeaning?: "apply" | "keep" | "clarify";
      noMeaning?: "apply" | "keep" | "clarify";
      contentKey?: string;
      expiresAt?: number;
      questionVersion?: number;
    };
    closing?: boolean;
    materialImpact?: boolean;
    naturalReminder?: boolean;
  } | undefined;
  /**
   * W03/W10/W11: called after an observation batch has committed controls so
   * the host can withdraw proposals/invitations whose authority was stopped.
   * Runs outside the store transaction.
   */
  onApplied?: () => void;
  /**
   * W03/W12: called after an applied forget control has been committed in
   * the same W01 transaction. The host starts the restartable W12 forget run
   * and maintenance; immediate refusal already happened in the transaction.
   */
  onForget?: (forgets: readonly { target: string; purpose: string; revokedRootIds?: readonly string[]; forgetTargets?: readonly string[] }[]) => void;
  /**
   * W02 C01/C02: whether the current formal configuration authorizes a new
   * explicit owner delegation for this purpose. W03 still computes the final
   * term/permission; this only supplies the public research allowance (and
   * the opening capability switch). Omitted means the injected/E1 path keeps
   * its historical allow-by-default behavior.
   */
  delegationAllowed?: (purpose: "research" | "opening") => boolean;
  /**
   * W02 C02: the controller speaks one explicit observation unit. Formal
   * layer-10 configuration always selects "observation.v2"; direct embedders
   * that still inject the old v1 fixture keep "observation.v1" unless they
   * opt in. The two prompts/parsers are never mixed in one response.
   */
  observationFormat?: "v1" | "v2";
}

export interface Layer10InboundReference {
  readonly source: "pet" | "weixin";
  readonly sessionId: string;
  readonly runId: string;
  readonly messageId: string;
  readonly eventId: string;
  readonly textDigest: string;
  /** Opaque host quote/reply metadata; never inferred from message text. */
  readonly replyTo?: {
    readonly quotedMessageId?: unknown;
    readonly quotedSenderId?: unknown;
    readonly explicitAttemptId?: unknown;
    readonly explicitMessageId?: unknown;
  };
  /** Authenticated sender/channel identity when the host supplies it. */
  readonly senderId?: string;
  readonly channel?: string;
  readonly accountId?: string;
}

export interface Layer10StoreHandle {
  readonly store: LayerStore;
  readonly scopeRef: string;
  readonly bindingEpoch: string;
  readonly sessionEpoch: string;
}

export interface Layer10Host {
  directory: string;
  now: () => number;
  signal: AbortSignal;
  log: (event: string) => void;
  schedule: (job: Job) => void;
  model: Model;
}

export interface Layer10BatchRecord {
  batchId: string;
  incidentId: string;
  eventIds: string[];
  inputSeqs: number[];
  sessionEpoch: string;
  firstReadyAt: number;
  eligibleAt: number;
  submittedAt: number | null;
  scheduledDelayMs: number | null;
  modelCalls: number;
  outcome: string;
  reason: string | null;
  dropped: number;
}

export interface Layer10Counts {
  admitted: number;
  duplicates: number;
  conflicts: number;
  observationCalls: number;
  batches: number;
  applied: number;
  reviewed: number;
  unverified: number;
  crossEndpointDuplicates: number;
  dropped: number;
  gaps: number;
  invalidResponses: number;
  modelFailures: number;
  inputTooLarge: number;
  ready: number;
}

export interface Layer10Snapshot {
  enabled: true;
  available: boolean;
  file: string;
  scopeRef: string;
  bindingEpoch: string;
  sessionEpoch: string | null;
  counts: Layer10Counts;
  batches: readonly Layer10BatchRecord[];
  pending: number;
  readyPending: number;
  unverifiedPending: number;
  activeHolds: number;
  evidence: number;
  derived: number;
  publication: {
    attempts: number;
    unknownAttempts: number;
    references: number;
    corrections: number;
  };
}

interface RunAdmission {
  eventId: string;
  sessionId: string;
  source: "pet" | "weixin";
  messageId: string;
  textDigest: string;
  sessionEpoch: string;
}

const BATCH_JOB = "lulu-layer10-batch";
const INTEREST_RETENTION_MS = 7 * 86_400_000;
const MAX_RESIDENT_TEXTS = 512;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function short(value: string, length = 32): string {
  return sha256(value).slice(0, length);
}

function privateDirectory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) {
    throw Error("Lulu requires a private state directory");
  }
  return path;
}

export class Layer10Observer {
  readonly #c: Config;
  readonly #host: Layer10Host;
  readonly #options: Layer10Options;
  readonly #scopeRef: string;
  readonly #bindingEpoch: string;
  readonly #file: string;
  #store?: LayerStore;
  #state: "new" | "open" | "unavailable" = "new";
  readonly #runs = new Map<string, RunAdmission>();
  readonly #texts = new Map<string, string>();
  readonly #urgent = new Set<string>();
  readonly #batches: Layer10BatchRecord[] = [];
  readonly #counts: Layer10Counts = {
    admitted: 0, duplicates: 0, conflicts: 0, observationCalls: 0, batches: 0, applied: 0, reviewed: 0,
    unverified: 0, crossEndpointDuplicates: 0, dropped: 0, gaps: 0, invalidResponses: 0, modelFailures: 0,
    inputTooLarge: 0, ready: 0,
  };
  #controller = new AbortController();
  #reference?: Layer10Options["reference"];
  #closed = false;
  #inFlight = false;
  #hostSessionId?: string;
  #hostSessionBase?: string;

  constructor(c: Config, host: Layer10Host, options: Layer10Options) {
    this.#c = c;
    this.#host = host;
    this.#options = options;
    this.#scopeRef = "lulu.scope." + short(JSON.stringify([c.ownerId]), 32);
    this.#bindingEpoch = "b." + short(JSON.stringify([
      c.ownerId, c.deviceId ?? null, c.weixin?.channel ?? null, c.weixin?.accountId ?? null, c.weixin?.senderId ?? null,
    ]), 32);
    try {
      if (options.file) {
        this.#file = options.file;
      } else {
        const root = options.root ?? join(host.directory, "lulu", "layer10");
        this.#file = join(privateDirectory(root), this.#bindingEpoch + ".db");
      }
    } catch {
      this.#file = "";
      this.#state = "unavailable";
      this.#host.log("layer10-store-unavailable");
      return;
    }
    if (this.#ensureOpen()) this.#scheduleNext();
  }

  get active(): boolean {
    return !this.#closed;
  }

  /**
   * W11: the shared W01 single-writer store owned by this observer. Callers
   * must write only inside `LayerStore.transaction`; the observer keeps the
   * close/shutdown ownership.
   */
  storeHandle(): Layer10StoreHandle | undefined {
    const store = this.#ensureOpen();
    if (!store) return undefined;
    return {
      store, scopeRef: this.#scopeRef, bindingEpoch: this.#bindingEpoch,
      sessionEpoch: store.state().sessionEpoch,
    };
  }

  #ensureOpen(): LayerStore | undefined {
    if (this.#closed || this.#state === "unavailable") return undefined;
    if (this.#store) return this.#store;
    try {
      const store = LayerStore.open({
        file: this.#file, scopeRef: this.#scopeRef, bindingEpoch: this.#bindingEpoch,
        create: this.#options.create === true, now: this.#host.now,
        busyTimeoutMs: this.#options.busyTimeoutMs ?? 50, timeZone: "Asia/Shanghai",
      });
      this.#store = store;
      this.#state = "open";
      this.#recover(store);
      return store;
    } catch (error) {
      this.#state = "unavailable";
      this.#host.log(error instanceof StorageError ? "layer10-store-" + error.kind : "layer10-store-unavailable");
      return undefined;
    }
  }

  // A ready input recovered after a restart has no resident owner text in W02.
  // Keep it protected and stop automatic observation; a host replay can
  // re-admit the same source id and supply the text again.
  #recover(store: LayerStore): void {
    try {
      for (const event of store.inboundEvents()) {
        if (event.status !== "ready" || this.#texts.has(event.id)) continue;
        const result = store.setInboundStatus(event.id, event.revision, "unverified", "original_text_unavailable");
        if (result.outcome === "applied") this.#host.log("layer10-original-text-unavailable");
      }
    } catch (error) {
      this.#fail(error);
    }
  }

  #namespace(source: "pet" | "weixin"): string {
    const c = this.#c;
    if (source === "pet") return "pet." + short(JSON.stringify(["pet", c.deviceId ?? null]), 24);
    return "weixin." + short(JSON.stringify([
      "weixin", c.weixin?.channel ?? null, c.weixin?.accountId ?? null, c.weixin?.senderId ?? null,
    ]), 24);
  }

  #sessionBase(sessionId: string): string {
    return "s:" + short(JSON.stringify([this.#scopeRef, this.#bindingEpoch, sessionId]), 32);
  }

  #ensureSession(store: LayerStore, sessionId: string): void {
    const base = this.#sessionBase(sessionId);
    const current = store.state().sessionEpoch;
    if (current !== base && !current.startsWith(base + ":r:")) {
      const result = store.beginSession(base);
      if (result.outcome !== "applied" && result.outcome !== "duplicate") this.#host.log("layer10-session-" + result.outcome);
    }
    this.#hostSessionId = sessionId;
    this.#hostSessionBase = base;
  }

  #rememberText(eventId: string, text: string): void {
    this.#texts.delete(eventId);
    this.#texts.set(eventId, text);
    while (this.#texts.size > MAX_RESIDENT_TEXTS) {
      const oldest = this.#texts.keys().next().value;
      if (oldest === undefined) break;
      this.#texts.delete(oldest);
      this.#host.log("layer10-resident-text-evicted");
    }
  }

  /** before_dispatch: invalidate open drafts for a new, non-duplicate valid input. */
  stage(input: { source: "pet" | "weixin"; messageId?: string; text: string }): void {
    if (this.#closed || !input.messageId) return;
    const store = this.#ensureOpen();
    if (!store) return;
    try {
      const namespace = this.#namespace(input.source);
      const existing = store.inboundEvents().find(
        (event) => event.sourceNamespace === namespace && event.sourceMessageId === input.messageId,
      );
      // An exact or conflicting replay is not a new owner letter. The event
      // itself is registered later by prepare; here only the staged body's
      // effect on open drafts is committed.
      if (existing) return;
      store.invalidateDrafts("staged_input");
      this.#host.log("layer10-draft-invalidated");
    } catch (error) {
      this.#fail(error);
    }
  }

  /**
   * prepare: register one verified owner input. Dedupe, ordered input_seq and
   * draft invalidation commit in the W01 A boundary. Without identity or
   * source metadata no owner event is invented; a protective hold is left.
   */
  admit(input: {
    source: "pet" | "weixin"; sessionId: string; runId: string; messageId?: string; text?: string;
    replyTo?: Layer10InboundReference["replyTo"];
    senderId?: string; channel?: string; accountId?: string;
  }): void {
    if (this.#closed) return;
    if (!input.messageId) {
      this.protectGap("owner_input_missing_source_id", { sessionId: input.sessionId, runId: input.runId });
      return;
    }
    if (!input.text?.trim()) {
      this.protectGap("owner_input_missing_text", { sessionId: input.sessionId, runId: input.runId });
      return;
    }
    const store = this.#ensureOpen();
    if (!store) return;
    try {
      const digest = sha256(input.text);
      const existingRun = this.#runs.get(input.runId);
      if (existingRun) {
        if (existingRun.messageId === input.messageId && existingRun.textDigest === digest) return;
        this.#host.log("layer10-ambiguous-run");
        return;
      }
      const namespace = this.#namespace(input.source);
      const existing = store.inboundEvents().find((event) =>
        event.sourceNamespace === namespace && event.sourceMessageId === input.messageId);
      if (existing?.contentFingerprint === digest) {
        // A pure replay is identified by its source key and content before any
        // host-session state can change. An old-session replay must not switch
        // the epoch or interrupt work in the current session.
        this.#counts.duplicates++;
        return;
      }
      // A conflicting source key must still reach the store's conflict
      // isolation, but it cannot switch the current session either.
      if (!existing) this.#ensureSession(store, input.sessionId);
      const result = store.registerInbound({
        sourceNamespace: namespace, sourceMessageId: input.messageId,
        contentFingerprint: digest, receivedAt: this.#host.now(),
        hostLocator: JSON.stringify({ sessionId: input.sessionId, runId: input.runId, source: input.source }),
      });
      if (result.outcome === "invalid") {
        this.#counts.conflicts++;
        this.#host.log("layer10-inbound-conflict");
        return;
      }
      if (!result.event || (result.outcome !== "applied" && result.outcome !== "duplicate")) {
        this.#host.log("layer10-admission-" + result.outcome);
        return;
      }
      if (result.outcome === "duplicate") {
        // A pure platform replay is not a new owner letter: do not remember
        // its text, re-open a failed/unverified input or start another turn.
        this.#counts.duplicates++;
        return;
      }
      this.#counts.admitted++;
      const event = result.event;
      this.#runs.set(input.runId, {
        eventId: event.id, sessionId: input.sessionId, source: input.source, messageId: input.messageId,
        textDigest: digest, sessionEpoch: event.sessionEpoch,
      });
      const reference = this.#reference ?? this.#options.reference;
      if (reference) {
        try {
          reference({
            source: input.source, sessionId: input.sessionId, runId: input.runId,
            messageId: input.messageId, eventId: event.id, textDigest: digest,
            ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
            ...(input.senderId !== undefined ? { senderId: input.senderId } : {}),
            ...(input.channel !== undefined ? { channel: input.channel } : {}),
            ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
          });
        } catch {
          this.#host.log("layer10-reference-unavailable");
        }
      }
      if (event.status === "registered" || event.status === "ready" || event.status === "unverified") {
        this.#rememberText(event.id, input.text);
        if (this.#options.urgent?.({ source: input.source, messageId: input.messageId, text: input.text })) {
          this.#urgent.add(event.id);
        }
      }
    } catch (error) {
      this.#fail(error);
    }
  }

  /** W11: install the reference/attribution hook after the publisher exists. */
  setReference(hook: Layer10Options["reference"]): void {
    this.#reference = hook;
  }


  /** Leave a durable protective hold when a verified input lacks usable metadata. */
  protectGap(reason: string, context: { sessionId?: string; runId?: string } = {}): void {
    if (this.#closed) return;
    const store = this.#ensureOpen();
    if (!store) return;
    try {
      const incidentId = "admission-gap." + short(JSON.stringify([
        reason, context.sessionId ?? "", context.runId ?? "", this.#host.now(),
      ]), 32);
      store.putHold({ incidentId, targetId: UNBOUNDED_TARGET, purpose: "all", reason });
      this.#counts.gaps++;
      this.#host.log("layer10-admission-gap:" + reason);
    } catch (error) {
      this.#fail(error);
    }
  }

  currentRun(runId: string): RunAdmission | undefined {
    return this.#runs.get(runId);
  }

  /** W02 C01: this run is the currently admitted foreground owner turn. */
  isForegroundTurn(runId: string, sessionId: string): boolean {
    return this.#toolTurn(runId, sessionId) !== undefined;
  }

  /**
   * Foreground delegation proposal. The current turn's verified owner text is
   * re-checked with the same request validator as observation.v2; W03 computes
   * the final term, permission and durable decision in one local transaction.
   */
  requestDelegation(runId: string, sessionId: string, args: unknown): Layer10ToolResult {
    const turn = this.#toolTurn(runId, sessionId);
    if (!turn) return deniedToolResult("not_authorized_current_turn", "denied");
    const { store, event, text } = turn;
    const catalog = this.#catalog();
    const checked = validateDelegateToolArgs(args, text, catalog);
    if (!checked.ok) return this.#invalidToolResult(store, event.id, "delegate", null, null, checked.reason);
    const request = checked.request;
    try {
      const book = new ControlBook(store, { now: this.#host.now });
      const record = store.transaction((tx) => book.applyDelegation(tx, {
        kind: "delegate", target: request.target, purpose: request.purpose, quote: request.quote,
        term: request.term,
        ...(request.new_label !== undefined ? { new_label: request.new_label } : {}),
        ...(request.time_quote !== undefined ? { time_quote: request.time_quote } : {}),
        ...(request.source_quote !== undefined ? { source_quote: request.source_quote } : {}),
        eventId: event.id, text, catalog, scopeRef: this.#scopeRef, bindingEpoch: this.#bindingEpoch,
        policyAllowed: this.#delegationAllowed(request.purpose), evidenceTrusted: true,
      }));
      const target = record.target ?? request.target;
      const opId = record.decisionId
        ?? this.#opId("delegate", event.id, target, request.purpose, request.term);
      const state = this.#resultState(store, record, "delegate", target, request.purpose);
      return {
        op_id: opId, outcome: record.result, reason: record.reason,
        current_revision: store.state().controlRevision,
        next_condition: this.#nextCondition(state),
        registration_state: state,
      };
    } catch {
      return {
        op_id: this.#opId("delegate", event.id, request.target, request.purpose, request.term),
        outcome: "unavailable", reason: "storage_error", current_revision: store.state().controlRevision,
        next_condition: "retry_when_store_available", registration_state: "failed",
      };
    }
  }

  /**
   * Foreground clarification answer. Only the current question version, owner
   * literal quote, binding and input order can change the single question;
   * an unclear reply keeps the scoped hold.
   */
  answerClarification(runId: string, sessionId: string, args: unknown): Layer10ToolResult {
    const turn = this.#toolTurn(runId, sessionId);
    if (!turn) return deniedToolResult("not_authorized_current_turn", "denied");
    const { store, event, text } = turn;
    const catalog = this.#catalog();
    const checked = validateAnswerToolArgs(args, catalog);
    if (!checked.ok) return this.#invalidToolResult(store, event.id, "answer", null, null, checked.reason);
    const request: AnswerRequest = checked.request;
    try {
      const book = new ControlBook(store, { now: this.#host.now });
      const record = book.answerQuestion({
        questionId: request.question_ref, expectedVersion: request.expected_version,
        choice: request.direction === "unclear" ? "ambiguous" : request.direction,
        ownerEventId: event.id, quote: request.quote, ownerText: text, inputSeq: event.inputSeq,
        scopeRef: this.#scopeRef, bindingEpoch: this.#bindingEpoch,
      });
      const opId = this.#opId("answer", event.id, request.question_ref, String(request.expected_version),
        request.direction);
      const state = this.#resultState(store, record, "answer", record.target, record.purpose ?? undefined);
      return {
        op_id: opId, outcome: record.result, reason: record.reason,
        current_revision: store.state().controlRevision,
        next_condition: this.#nextCondition(state), registration_state: state,
      };
    } catch {
      return {
        op_id: this.#opId("answer", event.id, request.question_ref, String(request.expected_version),
          request.direction),
        outcome: "unavailable", reason: "storage_error", current_revision: store.state().controlRevision,
        next_condition: "retry_when_store_available", registration_state: "failed",
      };
    }
  }

  #toolTurn(runId: string, sessionId: string): { store: LayerStore; event: InboundEvent; text: string } | undefined {
    if (this.#closed) return undefined;
    const run = this.#runs.get(runId);
    if (!run || run.sessionId !== sessionId) return undefined;
    const store = this.#ensureOpen();
    if (!store) return undefined;
    const event = store.inboundEvents().find((candidate) => candidate.id === run.eventId);
    if (!event || (event.status !== "registered" && event.status !== "ready")) return undefined;
    if (event.sessionEpoch !== store.state().sessionEpoch) return undefined;
    const text = this.#texts.get(event.id);
    if (text === undefined || sha256(text) !== run.textDigest) return undefined;
    return { store, event, text };
  }

  #delegationAllowed(purpose: "research" | "opening"): boolean {
    try {
      return this.#options.delegationAllowed ? this.#options.delegationAllowed(purpose) : true;
    } catch {
      return false;
    }
  }

  #opId(kind: string, eventId: string, target: string, purpose: string, extra: string): string {
    return "op." + short(JSON.stringify([
      this.#scopeRef, this.#bindingEpoch, kind, eventId, target, purpose, extra,
    ]), 40);
  }

  #invalidToolResult(
    store: LayerStore, eventId: string, kind: "delegate" | "answer",
    target: string | null, purpose: string | null, reason: string,
  ): Layer10ToolResult {
    return {
      op_id: this.#opId(kind, eventId, target ?? "", purpose ?? "", reason),
      outcome: "invalid", reason, current_revision: store.state().controlRevision,
      next_condition: "review_request", registration_state: "failed",
    };
  }

  #nextCondition(state: RegistrationView): string | null {
    switch (state) {
      case "executable": return null;
      case "pending_verification": return "await_owner_verification";
      case "pending_registration": return "await_question_registration";
      case "restricted": return "review_restriction";
      case "failed": return "review_request";
      case "ended": return "new_explicit_owner_request";
    }
  }

  #resultState(
    store: LayerStore, record: AppliedControlRecord, kind: "delegate" | "answer",
    target: string | null | undefined, purpose: string | undefined,
  ): RegistrationView {
    if (record.result === "held") {
      const reason = record.reason ?? "";
      if (reason.startsWith("delegation_") && reason !== "delegation_conflict") return "pending_verification";
      return "restricted";
    }
    if (record.result === "denied") return "restricted";
    if (record.result === "invalid") {
      return record.reason === "already_expired" ? "ended" : "failed";
    }
    if (record.result === "stale") return "ended";
    if (record.result === "unavailable") return "failed";
    if (!target || !purpose) return "failed";
    return this.#registrationState(store, target, purpose);
  }

  #registrationState(store: LayerStore, target: string, purpose: string): RegistrationView {
    try {
      const book = new ControlBook(store, { now: this.#host.now });
      const decision = book.evaluate({ target, purpose });
      if (!decision.allowed) {
        const reason = decision.reason ?? "";
        if (reason === "pending_input" || reason === "unverified_input_pending") return "pending_verification";
        if (reason.startsWith("restricted:") || reason.startsWith("hold:")) return "restricted";
        if (reason === "grant_expired" || reason === "grant_revoked") return "ended";
        if (reason === "grant_missing" || reason === "identity_mismatch") return "failed";
        return "restricted";
      }
      if (purpose !== "research") return "executable";
      // "Researchable" requires both a current purpose grant AND the core
      // question registration; a pending todo is not executable yet.
      const registration = book.registrationForTarget(target);
      if (!registration) return "failed";
      if (registration.state === "pending" || registration.state === "claimed") return "pending_registration";
      if (registration.state === "registered") return "executable";
      if (registration.state === "blocked") return "restricted";
      if (registration.state === "failed") return "failed";
      return "ended";
    } catch {
      return "failed";
    }
  }

  /** finish: only after a verified successful completion and host anchor. */
  complete(runId: string, anchor: { sessionId: string; entryId: string }): void {
    if (this.#closed) return;
    const run = this.#runs.get(runId);
    this.#runs.delete(runId);
    if (!run || run.sessionId !== anchor.sessionId) return;
    const store = this.#ensureOpen();
    if (!store) return;
    try {
      const current = store.inboundEvents().find((event) => event.id === run.eventId);
      if (!current) {
        this.#host.log("layer10-event-missing");
        return;
      }
      if (current.status !== "registered" && current.status !== "ready" && current.status !== "unverified") {
        this.#host.log("layer10-complete-ignored:" + current.status);
        return;
      }
      const at = this.#host.now();
      const factId = "completion:" + short(JSON.stringify([anchor.sessionId, anchor.entryId]), 32);
      const result = store.transaction((tx) => {
        let event = current;
        if (current.status !== "ready") {
          const changed = tx.setInboundStatus(current.id, current.revision, "ready");
          if (changed.outcome !== "applied" && changed.outcome !== "duplicate") {
            return { ok: false as const, outcome: changed.outcome };
          }
          if (changed.event) event = changed.event;
        }
        const evidence = tx.recordContribution({
          rootType: "inbound", rootId: run.eventId, rootVersion: String(event.revision),
          purpose: "observation.completion", subjectId: "host", factId, signal: "completion_anchor",
          occurredAt: at,
        });
        return { ok: true as const, outcome: evidence.outcome };
      });
      if (!result.ok) {
        this.#host.log("layer10-ready-failed:" + result.outcome);
        return;
      }
      if (current.status === "registered" || current.status === "unverified") this.#counts.ready++;
      this.#scheduleNext();
    } catch (error) {
      this.#fail(error);
    }
  }

  incomplete(runId: string): void {
    this.#runs.delete(runId);
    if (!this.#closed) this.#host.log("layer10-owner-turn-incomplete");
  }

  resetSession(): void {
    if (this.#closed) return;
    this.#controller.abort();
    this.#controller = new AbortController();
    this.#runs.clear();
    const store = this.#store;
    if (!store) return;
    try {
      const base = this.#hostSessionBase
        ?? ("s:" + short(JSON.stringify([this.#scopeRef, this.#bindingEpoch, randomUUID()]), 32));
      const epoch = base + ":r:" + randomUUID();
      const result = resetInterestSession(store, epoch);
      if (result.outcome === "applied" || result.outcome === "duplicate") {
        // Ready inputs from the old session generation must not be observed by
        // the new session; keep them protected for reconciliation.
        for (const event of store.inboundEvents()) {
          if ((event.status === "ready" || event.status === "reviewed") && event.sessionEpoch !== epoch) {
            store.setInboundStatus(event.id, event.revision, "unverified", "session_reset");
            this.#counts.unverified++;
          }
        }
      }
      this.#host.log("layer10-session-reset-" + result.outcome);
    } catch (error) {
      this.#fail(error);
    }
  }

  shutdown(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#controller.abort();
    this.#runs.clear();
    try {
      this.#store?.close();
    } catch { /* the process is stopping; the store stays as last committed */ }
    this.#store = undefined;
  }

  #catalog(): ObservationCatalog {
    try {
      const configured = typeof this.#options.catalog === "function" ? this.#options.catalog() : this.#options.catalog;
      return boundedCatalog(configured);
    } catch {
      this.#host.log("layer10-catalog-unavailable");
      return boundedCatalog(undefined);
    }
  }

  #fail(error: unknown): void {
    this.#host.log(error instanceof StorageError ? "layer10-storage-" + error.kind : "layer10-error");
  }

  #markUnverified(store: LayerStore, event: InboundEvent, reason: string): void {
    try {
      const current = store.inboundEvents().find((candidate) => candidate.id === event.id);
      if (!current || current.status === "applied" || current.status === "unverified") return;
      const result = store.setInboundStatus(current.id, current.revision, "unverified", reason);
      if (result.outcome === "applied") this.#counts.unverified++;
      else if (result.outcome !== "duplicate") this.#host.log("layer10-hold-failed:" + result.outcome);
    } catch (error) {
      this.#fail(error);
    }
  }

  #markManyUnverified(store: LayerStore, events: readonly InboundEvent[], reason: string): void {
    for (const event of events) this.#markUnverified(store, event, reason);
  }

  #markReviewed(store: LayerStore, event: InboundEvent): void {
    try {
      const current = store.inboundEvents().find((candidate) => candidate.id === event.id);
      if (!current || current.status === "applied" || current.status === "reviewed") return;
      const result = store.setInboundStatus(current.id, current.revision, "reviewed", "queued_behind_unverified");
      if (result.outcome === "applied") this.#counts.reviewed++;
      else this.#host.log("layer10-reviewed-failed:" + result.outcome);
    } catch (error) {
      this.#fail(error);
    }
  }

  #settle(store: LayerStore, jobId: string, claimEpoch: number, outcome: string): void {
    try {
      const result = store.settleJob({ jobId, stepId: "observe", meter: "observation", claimEpoch, outcome });
      if (result.outcome !== "applied") this.#host.log("layer10-job-settle-" + result.outcome);
    } catch (error) {
      this.#fail(error);
    }
  }

  /** Reserve and start the W04 observation model unit before a model call. */
  #reserveBudget(store: LayerStore, jobId: string): { ok: true } | { ok: false; reason: string } {
    try {
      return store.transaction((tx) => {
        const key = { jobId, stepId: "observe", meter: "observation_model" as const };
        const reserved = reserveBudget(tx, { ...key, kind: "observation_batch" });
        if (reserved.outcome !== "applied") {
          return { ok: false as const, reason: reserved.reason ?? reserved.outcome };
        }
        const started = startBudget(tx, key);
        if (started.outcome !== "applied") {
          releaseBudget(tx, { ...key, reason: "observation_budget_start_failed" });
          return { ok: false as const, reason: started.reason ?? started.outcome };
        }
        return { ok: true as const };
      });
    } catch {
      return { ok: false, reason: "budget_unavailable" };
    }
  }

  #settleBudget(store: LayerStore, jobId: string, outcome: "accepted" | "failed", reason?: string): void {
    try {
      store.transaction((tx) => {
        settleBudget(tx, {
          jobId, stepId: "observe", meter: "observation_model", outcome,
          ...(reason !== undefined ? { reason } : {}),
        });
      });
    } catch {
      this.#host.log("layer10-observation-budget-settle-failed");
    }
  }

  #scheduleNext(): void {
    if (this.#closed || this.#inFlight) return;
    const store = this.#store;
    if (!store) return;
    try {
      const events = store.inboundEvents();
      const head = headUnresolved(events);
      if (!head || head.status !== "ready") return;
      const maxChars = this.#options.maxBatchChars ?? DEFAULT_MAX_BATCH_CHARS;
      const text = this.#texts.get(head.id);
      if (text === undefined) {
        this.#markUnverified(store, head, "original_text_unavailable");
        return;
      }
      if (text.length > maxChars) {
        this.#markUnverified(store, head, "input_too_large");
        this.#counts.inputTooLarge++;
        this.#host.log("layer10-input-too-large");
        return;
      }
      const run = readyRun(events, head);
      const eligibleAt = eligibilityAt(run.map((event) => ({
        updatedAt: event.updatedAt, urgent: this.#urgent.has(event.id),
      })));
      const delay = Math.max(0, eligibleAt - this.#host.now());
      this.#host.schedule({ id: BATCH_JOB, delayMs: delay, mode: "replace", run: () => this.#runBatch() });
    } catch (error) {
      this.#fail(error);
    }
  }

  async #runBatch(): Promise<void> {
    if (this.#closed || this.#inFlight) return;
    const store = this.#store;
    if (!store) return;
    let reschedule = true;
    try {
      const events = store.inboundEvents();
      const head = headUnresolved(events);
      if (!head || head.status !== "ready") return;
      const maxChars = this.#options.maxBatchChars ?? DEFAULT_MAX_BATCH_CHARS;
      const headText = this.#texts.get(head.id);
      if (headText === undefined) {
        this.#markUnverified(store, head, "original_text_unavailable");
        return;
      }
      if (headText.length > maxChars) {
        this.#markUnverified(store, head, "input_too_large");
        this.#counts.inputTooLarge++;
        this.#host.log("layer10-input-too-large");
        return;
      }
      const now = this.#host.now();
      const run = readyRun(events, head);
      const eligibleAt = eligibilityAt(run.map((event) => ({
        updatedAt: event.updatedAt, urgent: this.#urgent.has(event.id),
      })));
      if (now < eligibleAt) {
        this.#host.schedule({ id: BATCH_JOB, delayMs: eligibleAt - now, mode: "replace", run: () => this.#runBatch() });
        reschedule = false;
        return;
      }
      const candidates: { event: InboundEvent; text: string }[] = [];
      for (const event of run) {
        const text = this.#texts.get(event.id);
        if (text === undefined) break;
        candidates.push({ event, text });
      }
      const count = fitBatch(candidates.map((candidate) => candidate.text), maxChars);
      if (!count) {
        this.#markUnverified(store, head, "input_too_large");
        this.#counts.inputTooLarge++;
        this.#host.log("layer10-input-too-large");
        return;
      }
      const selected = candidates.slice(0, count);
      const batchEvents = selected.map((candidate) => candidate.event);
      const maxSeq = batchEvents[batchEvents.length - 1]!.inputSeq;
      const seed = JSON.stringify([
        this.#scopeRef, this.#bindingEpoch, head.sessionEpoch,
        ...batchEvents.map((event) => [event.id, event.revision]),
      ]);
      const batchId = "batch." + short(seed, 40);
      const incidentId = "incident." + short(seed, 40);
      const record: Layer10BatchRecord = {
        batchId, incidentId, eventIds: batchEvents.map((event) => event.id),
        inputSeqs: batchEvents.map((event) => event.inputSeq), sessionEpoch: head.sessionEpoch,
        firstReadyAt: head.updatedAt, eligibleAt, submittedAt: now,
        scheduledDelayMs: Math.max(0, now - eligibleAt), modelCalls: 0, outcome: "pending", reason: null, dropped: 0,
      };
      this.#batches.push(record);
      if (this.#batches.length > 64) this.#batches.shift();
      this.#counts.batches++;
      this.#inFlight = true;
      try {
        const claim = store.claimJob({
          jobId: "obs." + short(seed, 40), stepId: "observe", meter: "observation", kind: "observation",
          leaseMs: this.#options.leaseMs ?? 30_000,
          inputVersions: { sessionEpoch: head.sessionEpoch, inputSeq: maxSeq },
        });
        if (claim.outcome !== "applied" || !claim.job) {
          record.outcome = "claim_" + claim.outcome;
          record.reason = claim.reason;
          if (claim.outcome === "held" || (claim.outcome === "denied" && claim.reason !== "job_claimed")) {
            this.#markManyUnverified(store, batchEvents, "observation_claim_" + claim.outcome);
          } else if (claim.outcome === "denied") {
            reschedule = false;
          }
          this.#host.log("layer10-observation-claim-" + claim.outcome);
          return;
        }
        const claimEpoch = claim.job.claimEpoch;
        const started = store.startJob({ jobId: claim.job.jobId, stepId: "observe", meter: "observation", claimEpoch });
        if (started.outcome !== "applied") {
          record.outcome = "start_" + started.outcome;
          this.#settle(store, claim.job.jobId, claimEpoch, "released");
          this.#markManyUnverified(store, batchEvents, "observation_not_started");
          return;
        }
        const budget = this.#reserveBudget(store, claim.job.jobId);
        if (!budget.ok) {
          record.outcome = "budget_" + budget.reason;
          record.reason = budget.reason;
          this.#settle(store, claim.job.jobId, claimEpoch, "released");
          this.#markManyUnverified(store, batchEvents, "observation_budget_" + budget.reason);
          this.#host.log("layer10-observation-budget-" + budget.reason);
          return;
        }
        record.modelCalls = 1;
        this.#counts.observationCalls++;
        const catalog = this.#catalog();
        const interestCandidates = recentInterestExperiences(store, { subject: "owner", limit: 8 }).map((entry) => ({
          id: entry.experienceId, label: entry.label, date: entry.basisDate,
          state: entry.state, merged_into: entry.mergedInto,
        }));
        const format = this.#options.observationFormat ?? "v1";
        const prompt = (format === "v2" ? observationPromptV2 : observationPromptV1)({
          events: selected.map(({ event, text }) => ({ id: event.id, seq: event.inputSeq, text })),
          priorEvents: events.filter((event) => event.inputSeq < head.inputSeq && event.sessionEpoch === head.sessionEpoch)
            .slice(-8).map((event) => ({ id: event.id, seq: event.inputSeq })),
          catalog, now, interestCandidates,
        });
        const controller = this.#controller;
        const signal = AbortSignal.any([this.#host.signal, controller.signal]);
        let raw: Record<string, unknown>;
        try {
          raw = await this.#host.model(prompt, signal);
        } catch {
          this.#settleBudget(store, claim.job.jobId, "failed", "model_failed");
          this.#counts.modelFailures++;
          this.#settle(store, claim.job.jobId, claimEpoch, "failed");
          record.outcome = "model_failed";
          this.#host.log("layer10-observation-failed");
          if (!this.#closed) {
            this.#markManyUnverified(store, batchEvents, controller.signal.aborted
              ? "observation_interrupted" : "observation_failed");
          }
          return;
        }
        // The provider returned: the W04 observation unit is consumed even if
        // its payload is later rejected as invalid or the session changes.
        this.#settleBudget(store, claim.job.jobId, "accepted");
        if (this.#closed) return;
        if (signal.aborted || store.state().sessionEpoch !== head.sessionEpoch) {
          this.#settle(store, claim.job.jobId, claimEpoch, "unknown");
          record.outcome = "interrupted";
          this.#markManyUnverified(store, batchEvents, "observation_interrupted");
          this.#host.log("layer10-observation-interrupted");
          return;
        }
        const latest = store.inboundEvents();
        const currentById = new Map(latest.map((event) => [event.id, event]));
        let parsed: ParsedObservationV2;
        try {
          const parseOptions = {
            expected: selected.map(({ event, text }) => ({
              id: event.id, seq: event.inputSeq, text, sessionEpoch: event.sessionEpoch, receivedAt: event.receivedAt,
            })),
            catalog,
            interestCandidates,
            earlierEvent: (prior: string, eventId: string) => {
              const before = currentById.get(prior);
              const current = currentById.get(eventId);
              return !!before && !!current && before.inputSeq < current.inputSeq
                && before.sessionEpoch === current.sessionEpoch;
            },
          };
          if (format === "v2") {
            parsed = parseObservationV2(raw, parseOptions);
          } else {
            const legacy = parseObservationV1(raw, parseOptions);
            parsed = {
              format: OBSERVATION_FORMAT_V2,
              items: legacy.items.map((item) => ({ ...item, requests: [] })),
            };
          }
        } catch (error) {
          const reason = error instanceof ObservationFormatError ? error.reason : "invalid_shape";
          this.#counts.invalidResponses++;
          this.#settle(store, claim.job.jobId, claimEpoch, "invalid");
          record.outcome = "invalid";
          record.reason = reason;
          this.#host.log("layer10-observation-invalid:" + reason);
          this.#markManyUnverified(store, batchEvents, "invalid_observation:" + reason);
          return;
        }
        record.dropped = parsed.items.reduce((sum, item) => sum + item.dropped.length, 0);
        this.#counts.dropped += record.dropped;
        const parsedById = new Map(parsed.items.map((item) => [item.event, item]));
        const current = selected.map(({ event }) => currentById.get(event.id) ?? event);
        const firstFatal = current.findIndex((event) => parsedById.get(event.id)?.fatal);
        if (firstFatal >= 0) {
          let appliedPrefix = 0;
          if (firstFatal > 0) {
            const prefix = current.slice(0, firstFatal);
            const prefixResult = this.#commit(store, incidentId + ".prefix", prefix, parsedById, latest);
            if (prefixResult.outcome === "applied") {
              appliedPrefix = prefix.length;
              this.#counts.applied += prefix.length;
              this.#counts.crossEndpointDuplicates += prefixResult.crossEndpointDuplicates;
              for (const event of prefix) this.#texts.delete(event.id);
              try { this.#options.onForget?.(prefixResult.forgets); } catch { /* W12 startup recovery remains safe */ }
              try { this.#options.onApplied?.(); } catch { /* host withdrawal is retried on the next wake */ }
            } else {
              this.#markManyUnverified(store, prefix, "observation_commit_" + prefixResult.outcome);
            }
          }
          for (let index = firstFatal; index < current.length; index++) {
            const event = current[index]!;
            const item = parsedById.get(event.id);
            if (!item || item.fatal) this.#markUnverified(store, event, "invalid_item:" + (item?.fatal ?? "missing"));
            else this.#markReviewed(store, event);
          }
          record.outcome = "partial";
          record.reason = "event_unverified";
          this.#settle(store, claim.job.jobId, claimEpoch, appliedPrefix ? "partial" : "invalid");
          this.#host.log("layer10-observation-partial");
          return;
        }
        const committed = this.#commit(store, incidentId, current, parsedById, latest);
        if (committed.outcome === "applied") {
          record.outcome = "applied";
          this.#counts.applied += current.length;
          this.#counts.crossEndpointDuplicates += committed.crossEndpointDuplicates;
          for (const event of current) this.#texts.delete(event.id);
          try { this.#options.onForget?.(committed.forgets); } catch { /* W12 startup recovery remains safe */ }
          try { this.#options.onApplied?.(); } catch { /* host withdrawal is retried on the next wake */ }
          this.#settle(store, claim.job.jobId, claimEpoch, "applied");
          this.#host.log("layer10-observation-applied");
        } else {
          record.outcome = "commit_" + committed.outcome;
          record.reason = committed.reason;
          this.#settle(store, claim.job.jobId, claimEpoch, "held");
          this.#markManyUnverified(store, current, "observation_commit_" + committed.outcome);
          this.#host.log("layer10-observation-commit-" + committed.outcome);
        }
      } finally {
        this.#inFlight = false;
      }
    } catch (error) {
      this.#fail(error);
    } finally {
      if (reschedule && !this.#closed) this.#scheduleNext();
    }
  }

  /**
   * B boundary: record only inert evidence, derived proposals and protective
   * holds inside the same transaction that applies the inbound events.
   */
  #commit(
    store: LayerStore, incidentId: string, events: readonly InboundEvent[],
    parsedById: ReadonlyMap<string, ParsedItemV2>, latest: readonly InboundEvent[],
  ): { outcome: string; reason: string | null; crossEndpointDuplicates: number;
    forgets: readonly { target: string; purpose: string; revokedRootIds?: readonly string[]; forgetTargets?: readonly string[] }[] } {
    const forgets: { target: string; purpose: string; revokedRootIds?: readonly string[]; forgetTargets?: readonly string[] }[] = [];
    try {
      let crossEndpointDuplicates = 0;
      const result = store.commitObservation({
        incidentId,
        inboundIds: events.map((event) => event.id),
        apply: (tx) => {
          for (const event of events) {
            const item = parsedById.get(event.id);
            if (!item || item.fatal) continue;
            // Same text is never a trusted cross-endpoint correlation by itself.
            // A new input is still observed so new controls, amends and
            // unresolved protections apply; only interests/feedback are kept
            // out of the independent learning basis for repeated text.
            const earlierSameText = latest.filter((candidate) =>
              candidate.id !== event.id && candidate.inputSeq < event.inputSeq
              && candidate.contentFingerprint === event.contentFingerprint);
            if (earlierSameText.length) {
              this.#host.log("layer10-repeated-text-controls-only");
              if (earlierSameText.some((candidate) => candidate.sourceNamespace !== event.sourceNamespace)) {
                crossEndpointDuplicates++;
              }
            }
            const evidence = new Map<string, DerivedMemberInput>();
            const recorded = {
              controls: [] as ParsedItem["controls"], interests: [] as ParsedItem["interests"],
              feedback: [] as ParsedItem["feedback"], amends: [] as ParsedItem["amends"],
              unresolved: [] as ParsedItem["unresolved"], requests: [] as RequestProposal[],
            };
            const recordEvidence = (purpose: string, fact: string, signal: string, quote: string, expiresAt?: number) => {
              const contribution = tx.recordContribution({
                rootType: "inbound", rootId: event.id, rootVersion: String(event.revision), purpose,
                subjectId: "owner", factId: "w02:" + short(JSON.stringify([purpose, fact, quote]), 40),
                signal, quoteSpan: quote, occurredAt: event.receivedAt,
                ...(expiresAt !== undefined ? { expiresAt } : {}),
              });
              if (!contribution.evidence
                || (contribution.outcome !== "applied" && contribution.outcome !== "duplicate")) return false;
              evidence.set(contribution.evidence.id + ":" + contribution.evidence.revision, {
                kind: "evidence", id: contribution.evidence.id, revision: contribution.evidence.revision,
              });
              return true;
            };
            const expiresAt = event.receivedAt + INTEREST_RETENTION_MS;
            for (const control of item.controls) {
              if (recordEvidence("observation.control", JSON.stringify(control), control.kind, control.quote)) {
                recorded.controls.push(control);
              }
            }
            for (const interest of item.interests) {
              if (!earlierSameText.length
                && recordEvidence("observation.interest", JSON.stringify(interest), interest.signal, interest.quote, expiresAt)) {
                recorded.interests.push(interest);
              }
            }
            for (const feedback of item.feedback) {
              if (!earlierSameText.length
                && recordEvidence("observation.feedback", JSON.stringify(feedback), feedback.axis + ":" + feedback.value,
                feedback.quote, expiresAt)) recorded.feedback.push(feedback);
            }
            for (const amend of item.amends) {
              if (recordEvidence("observation.amend", JSON.stringify(amend), "amend", amend.quote)) {
                recorded.amends.push(amend);
              }
            }
            for (const unresolved of item.unresolved) {
              if (recordEvidence("observation.unresolved", JSON.stringify(unresolved), "unresolved", unresolved.quote)) {
                recorded.unresolved.push(unresolved);
              }
            }
            for (const request of item.requests) {
              if (recordEvidence("observation.request", JSON.stringify(request), request.kind, request.quote)) {
                recorded.requests.push(request);
              }
            }
            if (evidence.size) {
              const payload = {
                format: this.#options.observationFormat === "v2" ? OBSERVATION_FORMAT_V2 : OBSERVATION_FORMAT,
                event: event.id, ...recorded, dropped: item.dropped,
              };
              const added = tx.addDerived({
                type: "lulu.observation.proposal.v1", id: event.id,
                fingerprint: sha256(JSON.stringify(payload)), payload, groups: [[...evidence.values()]],
              });
              if (added.outcome !== "applied" && added.outcome !== "duplicate") {
                this.#host.log("layer10-proposal-" + added.outcome);
              }
            }
            // Protective placeholders only. W03 owns concrete control semantics.
            const scopeCatalog = this.#catalog();
            const scopeTarget = (target: string): string =>
              target === "*" || scopeCatalog.globalTargets.includes(target) ? "*" : target;
            const groups = new Map<string, { target: string; purpose: string; kinds: Set<string> }>();
            for (const control of recorded.controls) {
              const target = scopeTarget(control.target);
              const key = target + "\n" + control.purpose;
              const group = groups.get(key) ?? { target, purpose: control.purpose, kinds: new Set<string>() };
              group.kinds.add(control.kind);
              groups.set(key, group);
            }
            for (const group of groups.values()) {
              if (group.kinds.size > 1) {
                tx.putHold({ incidentId, targetId: group.target, purpose: group.purpose, reason: "conflicting_control_proposals" });
                continue;
              }
              const kind = [...group.kinds][0] as ControlKind;
              if (isTightening(kind)) {
                tx.putHold({ incidentId, targetId: group.target, purpose: group.purpose, reason: "verified_control:" + kind });
              }
            }
            for (const amend of recorded.amends) {
              tx.putHold({ incidentId, targetId: scopeTarget(amend.target), purpose: "all", reason: "verified_control:amend" });
            }
            for (const unresolved of recorded.unresolved) {
              const targets = unresolved.targets.length ? unresolved.targets : [UNBOUNDED_TARGET];
              for (const target of targets) {
                tx.putHold({ incidentId, targetId: scopeTarget(target), purpose: unresolved.purpose, reason: "unresolved:" + unresolved.reason });
              }
            }
            // W03: apply the verified controls, holds and clarification
            // eligibility in this same B transaction. W02's inert evidence,
            // derived proposals and protective placeholders above remain for
            // audit; W03's tables are authoritative for purpose checks.
            const firstUnresolved = recorded.unresolved[0];
            const ambiguity = firstUnresolved && this.#options.ambiguity
              ? this.#options.ambiguity({
                incidentId, eventId: event.id, target: firstUnresolved.targets[0] ?? UNBOUNDED_TARGET,
                purpose: firstUnresolved.purpose, reason: firstUnresolved.reason,
                text: this.#texts.get(event.id),
              })
              : undefined;
            const delegations: DelegationInput[] = [];
            const answers: QuestionAnswerInput[] = [];
            for (const request of recorded.requests) {
              if (request.kind === "delegate") {
                delegations.push({
                  kind: "delegate", target: request.target, purpose: request.purpose, quote: request.quote,
                  term: request.term,
                  ...(request.new_label !== undefined ? { new_label: request.new_label } : {}),
                  ...(request.time_quote !== undefined ? { time_quote: request.time_quote } : {}),
                  ...(request.source_quote !== undefined ? { source_quote: request.source_quote } : {}),
                  policyAllowed: this.#delegationAllowed(request.purpose), evidenceTrusted: true,
                });
              } else {
                answers.push({
                  questionId: request.question_ref, expectedVersion: request.expected_version,
                  choice: request.direction === "unclear" ? "ambiguous" : request.direction,
                  ownerEventId: event.id, quote: request.quote, ownerText: this.#texts.get(event.id),
                  inputSeq: event.inputSeq, scopeRef: this.#scopeRef, bindingEpoch: this.#bindingEpoch,
                });
              }
            }
            const appliedControls = applyObservationControls(tx, {
              incidentId, eventId: event.id, inputSeq: event.inputSeq, receivedAt: event.receivedAt,
              text: this.#texts.get(event.id), catalog: scopeCatalog,
              controls: recorded.controls, unresolved: recorded.unresolved, amends: recorded.amends,
              delegations, answers,
              contentInstance: this.#options.contentInstance,
              question: ambiguity?.question,
              closing: ambiguity?.closing,
              materialImpact: ambiguity?.materialImpact,
              naturalReminder: ambiguity?.naturalReminder,
              ...(this.#options.beforeForgetCommit ? { beforeForgetCommit: this.#options.beforeForgetCommit } : {}),
            });
            for (const applied of appliedControls) {
              if (applied.kind === "forget" && applied.result === "applied" && applied.target) {
                forgets.push({
                  target: applied.target, purpose: applied.purpose ?? "all",
                  ...(applied.revokedRootIds ? { revokedRootIds: [...applied.revokedRootIds] } : {}),
                  ...(applied.forgetTargets ? { forgetTargets: [...applied.forgetTargets] } : {}),
                });
              }
            }
            // W06: turn the already verified interest/feedback proposals into
            // deduplicated, subject-scoped learning in this same B transaction.
            // Control authority stays with W03; W06 only writes its own tables
            // and its own W01 evidence contributions. W13: the formal
            // `learning` capability is independent from joint observation, so
            // an explicitly disabled learning switch skips the ingest. The
            // observation evidence/proposal above is still recorded inertly.
            if (this.#options.learning !== false) {
              ingestInterestObservation(tx, {
                incidentId, eventId: event.id, text: this.#texts.get(event.id) ?? "",
                interests: recorded.interests, feedback: recorded.feedback,
              });
            }
          }
        },
      });
      return { outcome: result.outcome, reason: result.reason, crossEndpointDuplicates, forgets };
    } catch (error) {
      this.#fail(error);
      return { outcome: "unavailable", reason: "storage_error", crossEndpointDuplicates: 0, forgets: [] };
    }
  }

  #publicationCounts(store: LayerStore): Layer10Snapshot["publication"] {
    try {
      return store.transaction((tx) => {
        const attempts = tx.attempts();
        const count = (table: string, sql: string) => {
          const exists = tx.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
          return exists ? Number((tx.db.prepare(sql).get() as { n: number }).n) : 0;
        };
        return {
          attempts: attempts.length,
          unknownAttempts: attempts.filter((attempt) => attempt.state !== "cancelled_before_call"
            && (["pending", "unknown"].includes(attempt.hostCall)
              || ["pending", "unknown"].includes(attempt.transcript)
              || ["pending", "unknown"].includes(attempt.channel))).length,
          references: count("publication_reference", "SELECT count(*) AS n FROM publication_reference WHERE revoked_at IS NULL"),
          corrections: count("publication_correction", "SELECT count(*) AS n FROM publication_correction"),
        };
      });
    } catch {
      return { attempts: 0, unknownAttempts: 0, references: 0, corrections: 0 };
    }
  }

  snapshot(): Layer10Snapshot {
    const base: Layer10Snapshot = {
      enabled: true, available: !!this.#store, file: this.#file, scopeRef: this.#scopeRef,
      bindingEpoch: this.#bindingEpoch, sessionEpoch: null, counts: { ...this.#counts },
      batches: [...this.#batches], pending: 0, readyPending: 0, unverifiedPending: 0,
      activeHolds: 0, evidence: 0, derived: 0,
      publication: { attempts: 0, unknownAttempts: 0, references: 0, corrections: 0 },
    };
    const store = this.#store;
    if (!store) return base;
    try {
      const recovery = store.recovery();
      const events = store.inboundEvents();
      return {
        ...base,
        sessionEpoch: store.state().sessionEpoch,
        counts: { ...base.counts, conflicts: store.conflicts().length },
        pending: recovery.pendingInputs,
        readyPending: events.filter((event) => event.status === "ready").length,
        unverifiedPending: recovery.unverified,
        activeHolds: recovery.activeHolds,
        evidence: store.evidence().length,
        derived: store.derivedObjects().length,
        publication: this.#publicationCounts(store),
      };
    } catch {
      return base;
    }
  }
}
