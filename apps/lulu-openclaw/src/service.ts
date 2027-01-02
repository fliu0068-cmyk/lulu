import { createHash } from "node:crypto";
import { mkdirSync, lstatSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OpenClawPluginApi, PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import {
  ControlBook, Initiative, type LayerStore, type Opening, type OpeningBook, type OpeningCompareResult,
  type OpeningProposal, type Receipt, type ReflectionRecomputeReport, type ResearchBook,
  type ResearchCycleResult, type Turn, ReflectionBook, runReflectionRecompute,
  type ResearchBookOptions, type RegistrationRecord, type DelegationDecisionRecord,
  type ResearchRegistrationPlan, type OpeningExternalSyncResult, type OpeningExternalSyncState,
  type ResearchSplitInput, type ResearchMergeInput, type ResearchReviseInput,
  type ResearchEvolutionResult, type ResearchQuestionRecord, type ResearchResumeOptions,
  type OwnResearchCycle, type OwnResearchCycleResult, type OwnResearchPort, type OwnResearchQuestion,
} from "../core/index.ts";
import {
  layer10BudgetLimits, layer10Policy, main, sessionKey, ownerSource, weixinMessageId,
  type Config, type Layer10Capability, type Layer10Effective, type TurnContext,
} from "./config.ts";
import { configureBudget, ensureBudget } from "../core/budget/index.ts";
import { clearExpression, rememberDirection, separateFeedback } from "./expression.ts";
import { type Anchor, type Model, decide, identity, observationPrompt, parseObservation, personaContext, verify } from "./model.ts";
import { Layer10Observer, type Layer10Options } from "./observation/index.ts";
import type { ObservationCatalog } from "./observation/protocol.ts";
import { deniedToolResult, hostToolGuidance, type Layer10ToolResult } from "./observation/tools.ts";
import { guardedRead, type research } from "./research.ts";
import { reminderGuidance } from "./reminder.ts";
import {
  CapabilityBoard, type CapabilityReadiness, type ReadinessCheck, type ReadinessFacts,
} from "./readiness.ts";
import {
  appendIncrement, cleanupStatus, requestAppliedForgetCleanup, requestForget, runCleanup, runExpiryCleanup,
  type CleanupRunOutcome, type CleanupStatus, type ForgetResult,
} from "./migration/index.ts";
import {
  ownerQuery, redactedDiagnostics, type OwnerQueryResult, type RedactedDiagnostics,
  channelStatusQuery, notificationDedupeQuery, type ChannelStatusSnapshot, type NotificationDedupe,
  registerFailure, recoverFailure, claimFailureNotice, confirmFailureNotice, releaseFailureNotice,
  type FailureHandoff, type DeadlineRisk, type FailureNoticeState, type FailureRecord,
  type NoticeClaimResult, type RegisterFailureResult, type FailureUrgency,
} from "./status/index.ts";
import type {
  PublicationDeliveryRecord, PublicationPreDeliveryDecision, PublicationPreDeliveryInput,
} from "./publication/index.ts";

type Runtime = OpenClawPluginApi["runtime"];
type System = Runtime["system"];
type Generation = NonNullable<Awaited<ReturnType<System["captureSessionGeneration"]>>>;
type ReadSession = Runtime["agent"]["session"]["getSessionEntryAsync"];
type Session = Awaited<ReturnType<ReadSession>>;
type Job = Parameters<PluginServiceSchedulerV1["schedule"]>[0];
type Admission = { turn: Turn; sessionId: string; source: "pet" | "weixin"; observing: boolean };
type HookInput = { currentUserMessage?: string; currentUserMessageId?: string };
type ReplyMetadata = {
  quotedMessageId?: unknown; quotedSenderId?: unknown;
  explicitAttemptId?: unknown; explicitMessageId?: unknown;
};
// The fixed Tencent bridge may expose a quoted/replied message through one of
// these host fields; absent or differently named fields stay unmapped.
type Message = ReplyMetadata & {
  messageId?: string; senderId?: string; sessionKey?: string;
  replyToId?: unknown; replyToMessageId?: unknown; replyToSenderId?: unknown;
};
type Candidate = {
  at: number; text: string; senderId: string; channel: string; accountId?: string; marker?: string;
  reply?: ReplyMetadata;
};

function replyOf(...sources: readonly (ReplyMetadata & { replyToId?: unknown; replyToMessageId?: unknown; replyToSenderId?: unknown } | undefined)[]): ReplyMetadata | undefined {
  for (const source of sources) {
    if (!source) continue;
    const quoted = source.quotedMessageId ?? source.replyToId ?? source.replyToMessageId;
    const sender = source.quotedSenderId ?? source.replyToSenderId;
    const reply: ReplyMetadata = {};
    if (quoted !== undefined) reply.quotedMessageId = quoted;
    if (sender !== undefined) reply.quotedSenderId = sender;
    if (source.explicitAttemptId !== undefined) reply.explicitAttemptId = source.explicitAttemptId;
    if (source.explicitMessageId !== undefined) reply.explicitMessageId = source.explicitMessageId;
    if (Object.keys(reply).length > 0) return reply;
  }
  return undefined;
}

export interface Port {
  directory: string;
  log: (event: string) => void;
  signal: AbortSignal;
  schedule: (job: Job) => void;
  now: () => number;
  capture: System["captureSessionGeneration"];
  session: ReadSession;
  post: System["postSessionNotice"];
  model: Model;
  research?: ReturnType<typeof research>;
  recheck?: typeof guardedRead;
}

/** W08 scheduler shape the host service needs. The production ResearchBook
 * also exposes the registration plan it was built with so the service can
 * consume W03 registration todos once on startup. */
export interface SourceOrderingExperienceHost {
  /** Declare the explicitly configured low-risk experience once. */
  declare?(): void;
  /** After each real W08 cycle, record the observed decision/trial/control. */
  afterCycle?(): void;
  /** Revoke the recommendation permanently. */
  rollback?(reason: string): { outcome: "applied" | "invalid"; reason: string | null; revision: number };
}

export type ResearchSchedulerLike = Pick<ResearchBook, "cycle" | "abort" | "sessionReset"> & {
  processRegistrations?: ResearchBook["processRegistrations"];
  registrationPlan?: NonNullable<ResearchBookOptions["registrationPlan"]>;
  /** E step-3 own-question lifecycle port (optional for injected schedulers). */
  registerQuestion?: ResearchBook["registerQuestion"];
  question?: ResearchBook["question"];
  claims?: ResearchBook["claims"];
  evidence?: ResearchBook["evidence"];
  /** Explicitly configured test/host source-ordering experience driver. */
  experienceHost?: SourceOrderingExperienceHost;
  /** W08 question-evolution host path (optional so old injected schedulers
   *  keep working unchanged). */
  questions?: ResearchBook["questions"];
  splitQuestion?: ResearchBook["splitQuestion"];
  mergeQuestions?: ResearchBook["mergeQuestions"];
  pauseQuestion?: ResearchBook["pauseQuestion"];
  resumeQuestion?: ResearchBook["resumeQuestion"];
  finishQuestion?: ResearchBook["finishQuestion"];
  reviseQuestion?: ResearchBook["reviseQuestion"];
  evolution?: ResearchBook["evolution"];
};

export type OpeningSchedulerLike = Pick<OpeningBook, "cycle" | "abort" | "sessionReset">
  & Partial<Pick<OpeningBook,
    "proposals" | "attempts" | "refreshExternalSync" | "externalSyncState" | "externalSyncStates">>;

export interface ServiceResearchOptions {
  /**
   * Explicitly constructed layer-10 research scheduler (W08). The host owns
   * its W01 store, W03 grants, W04 budget, W05 compute and W07 source ports.
   */
  scheduler?: ResearchSchedulerLike;
  /**
   * W13: production assembly factory. The service owns the shared W01 store;
   * the host builds W08 with W03/W06/W09 ports and the W07 source adapter.
   * Used only when `scheduler` is absent.
   */
  create?: (env: {
    readonly store: LayerStore;
    readonly now: () => number;
    readonly model: Model;
    readonly controls: ControlBook;
    readonly signal: AbortSignal;
    readonly log: (event: string) => void;
  }) => ResearchSchedulerLike;
  /** Optional research wake period; defaults to 30 minutes. */
  intervalMinutes?: number;
}

export interface ServiceOwnResearchOptions {
  /** True only when an explicitly approved autonomous catalog is configured.
   *  When false/absent the ordinary research cycle runs unchanged. */
  available?: () => boolean;
  create: (env: {
    readonly store: LayerStore;
    readonly now: () => number;
    readonly controls: ControlBook;
    readonly research: OwnResearchPort;
  }) => { run(signal?: AbortSignal): Promise<OwnResearchCycleResult> };
}

export interface ServiceOpeningsOptions {
  /**
   * Explicitly constructed layer-10 opening competition (W10). It never
   * publishes: each wake returns at most one disposable proposal for W11 and
   * must be wired to a publisher separately.
   */
  scheduler: OpeningSchedulerLike;
  /** Optional opening wake period; defaults to 30 minutes. */
  intervalMinutes?: number;
}

/**
 * W11 publication scheduler. The concrete `PublicationBook` implements this
 * shape; the service only hands it a verified W10 proposal and schedules
 * reconciliation of unknown attempts.
 */
export interface PublicationScheduler {
  publish(
    proposal: OpeningProposal, input?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly outcome: string; readonly reason?: string | null }>;
  reconcile?(signal?: AbortSignal): Promise<unknown>;
  /** Resolve trusted inbound reply metadata to the exact original opening. */
  resolveReference?(input: ReplyMetadata & {
    readonly source?: "pet" | "weixin";
    readonly senderId?: string; readonly channel?: string; readonly accountId?: string;
  }): { readonly tier: string; readonly attributable: boolean; readonly attemptId: string | null };
  /** W11 cancellation/withdrawal for one exact attempt or content event. */
  withdraw?(input: {
    readonly attemptId?: string;
    readonly contentEventId?: string;
    readonly reason?: "withdrawn" | "expired" | "skip_once";
    readonly at?: number;
  }): {
    readonly outcome: string; readonly reason?: string | null;
    readonly cancelled?: number; readonly invitationsWithdrawn?: number;
    readonly referencesRevoked?: number; readonly attempts?: readonly string[];
  };
  attempts?(): unknown[];
  /** W11 pre-delivery gate for a host queue with a real pre-channel hook. */
  reviewBeforeDelivery?(attemptId: string, input?: PublicationPreDeliveryInput): Promise<PublicationPreDeliveryDecision>;
  claimPreDelivery?(attemptId: string, input?: PublicationPreDeliveryInput): Promise<PublicationPreDeliveryDecision>;
  releaseDeliveryClaim?(attemptId: string, claimId: string, reason?: string): PublicationPreDeliveryDecision;
  finishDeliveryClaim?(attemptId: string, claimId: string): PublicationPreDeliveryDecision;
  /** Guard-routed recovery for an attempt that was never handed to the host. */
  recoverHandoff?(attemptId: string, input?: { readonly signal?: AbortSignal }):
    Promise<{ readonly outcome: string; readonly reason?: string | null }>;
  /** Revalidate still-unhanded external attempts left by a previous process. */
  recoverPendingHandoffs?(signal?: AbortSignal):
    Promise<{ readonly attempted: number; readonly handed: number; readonly blocked: number }>;
  deliveryRecord?(attemptId: string): PublicationDeliveryRecord | null;
  deliveryRecords?(): PublicationDeliveryRecord[];
  abort?(): void;
}

export interface ServicePublicationOptions {
  /**
   * Explicit opt-in W11 factory. It receives the shared W01 store owned by the
   * layer-10 observer so W10 proposals, W11 E claims and receipts use one
   * single-writer connection. When the factory is absent the preview and W10
   * paths are unchanged.
   */
  create: (env: {
    readonly store: LayerStore;
    readonly now: () => number;
    readonly model: Model;
    readonly controls: ControlBook;
    readonly signal: AbortSignal;
    readonly log: (event: string) => void;
  }) => {
    readonly openings: Pick<OpeningBook, "cycle" | "abort" | "sessionReset">
      & Partial<Pick<OpeningBook,
        "recordInvitationResponse" | "recordInvitationEvidence" | "attempts" | "proposals" | "withdrawInvitation">>;
    readonly publisher: PublicationScheduler;
  };
  /** Optional scheduled unknown-attempt reconciliation period; defaults to 30 minutes. */
  intervalMinutes?: number;
}

export interface ServiceOptions {
  /**
   * Explicit opt-in for the layer-10 joint observation capability. When it is
   * omitted the preview `Initiative`/`Ledger` path is unchanged and no
   * layer-10 store is opened.
   */
  layer10?: Layer10Options;
  /**
   * Explicit opt-in for layer-10 research scheduling. Research is scheduled
   * independently from opening: `proactive`, quiet hours, busy state and the
   * opening allowance never gate an authorized research round. When omitted
   * the preview behavior is unchanged.
   */
  research?: ServiceResearchOptions;
  /**
   * E step 3: own-question lifecycle inside the same research background wake.
   * It never creates W03 grants and its catalog comes only from explicitly
   * approved host configuration; absent/disabled it is a no-op.
   */
  ownResearch?: ServiceOwnResearchOptions;
  /**
   * Explicit opt-in for layer-10 opening competition. It is independent from
   * preview `review()` and from research scheduling. When omitted the preview
   * behavior is unchanged.
   */
  openings?: ServiceOpeningsOptions;
  /**
   * Explicit opt-in for W11 publication. It supplies both the W10 opening
   * scheduler and the W11 publisher over the shared layer-10 store.
   */
  publication?: ServicePublicationOptions;
  /**
   * W13: period of the W01 pending_task consumer for W09 reflection recompute.
   * Defaults to 30 minutes. It only drains W09-owned `recompute` tasks and
   * never claims cleanup/foreign tasks.
   */
  recomputeIntervalMinutes?: number;
  /** Optional W05 compute runtime health (stable enums/numbers only). */
  computeHealth?: () => unknown;
}

function fingerprint(values: unknown[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function privateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) {
    throw Error("Lulu requires a private state directory");
  }
  return path;
}

function sessionDatabase(dir: string, c: Config, id: string) {
  const path = privateDirectory(join(dir, "lulu"));
  // A new binding or /reset cannot inherit an older authority to speak.
  return join(path, fingerprint([c.ownerId, c.deviceId, c.weixin?.channel, c.weixin?.accountId,
    c.weixin?.senderId, sessionKey, id]) + ".db");
}

function same(g: Generation, row: Session) {
  return row && row.sessionId === g.sessionId && (row.lifecycleRevision ?? null) === g.lifecycleRevision
    && !row.incognito && !row.archivedAt && !row.parentSessionKey && !row.spawnedBy;
}

export function approvedRoute(c: Config, row: Session) {
  const w = c.weixin;
  const d = row?.delivery;
  return !!(c.deliver && w && d?.kind === "external"
    && d.context.channel === w.channel && d.context.accountId === w.accountId
    && d.context.to === w.senderId && d.context.threadId == null
    && d.route.channel === w.channel && d.route.accountId === w.accountId
    && d.route.target?.to === w.senderId && !d.route.thread && d.origin.chatType === "direct");
}

// One instance per plugin service generation. No foreground hook waits for a model,
// a network operation or a background turn. No plugin hook answers the owner.
export class Service {
  readonly #c: Config;
  readonly #port: Port;
  readonly #active = new Map<string, Admission>();
  readonly #received = new Map<string, { digest: string; recorded: boolean }>();
  readonly #staged = new Map<string, Candidate>();
  readonly #unmatched = new Set<string>();
  #inbox?: string;
  #inboxError = false;
  #review?: AbortController;
  #researchRun?: AbortController;
  #openingsRun?: AbortController;
  #publicationRun?: AbortController;
  readonly #research?: ResearchSchedulerLike;
  readonly #ownResearch?: { run(signal?: AbortSignal): Promise<OwnResearchCycleResult> };
  readonly #ownResearchAvailable?: () => boolean;
  #ownResearchCycles?: { calls: number };
  readonly #experience?: SourceOrderingExperienceHost;
  readonly #openings?: OpeningSchedulerLike;
  readonly #publication?: PublicationScheduler;
  readonly #prompts = new Set<string>();
  #state?: { id: string; core: Initiative };
  readonly #layer10?: Layer10Observer;
  readonly #effective: Layer10Effective;
  readonly #formal: boolean;
  readonly #capabilities: Readonly<Record<Layer10Capability, boolean>>;
  readonly #readinessBoard = new CapabilityBoard();
  #cleanup?: CleanupStatus;
  #cleanupFailed = false;
  #recomputing = false;
  #maintaining = false;
  #withdrawing = false;
  readonly #recomputeInterval: number;
  readonly #computeHealth?: () => unknown;
  #latest?: string;
  #hold = false;
  #closed = false;
  #backupJournalFile?: string;

  constructor(c: Config, port: Port, options: ServiceOptions = {}) {
    this.#c = c;
    this.#port = port;
    this.#effective = layer10Policy(c);
    this.#formal = this.#effective.enabled;
    this.#capabilities = this.#effective.capabilities;
    this.#recomputeInterval = options.recomputeIntervalMinutes ?? 30;
    this.#computeHealth = options.computeHealth;
    this.#backupJournalFile = options.layer10?.journalFile;
    if (options.layer10) {
      this.#layer10 = new Layer10Observer(c, {
        directory: port.directory, now: port.now, signal: port.signal, log: port.log,
        schedule: (job) => port.schedule(job), model: port.model,
      }, {
        ...options.layer10,
        // W13: formal switches. The `learning` capability is independent from
        // joint observation; when it is off the B transaction must not ingest
        // W06 learning. A test-injected catalog is never overridden.
        ...(this.#formal ? { learning: this.#capabilities.learning } : {}),
        // W02 C01/C02: only the formal configuration supplies the public
        // research allowance/opening switch. Injected E1 tests keep the
        // explicit allow-by-default behavior unless they pass their own.
        ...(this.#formal && options.layer10.delegationAllowed === undefined ? {
          delegationAllowed: (purpose: "research" | "opening") => purpose === "research"
            ? this.#capabilities.research && this.#effective.query.publicScope.length > 0
            : this.#capabilities.opening,
        } : {}),
        ...(this.#formal && options.layer10.catalog === undefined
          ? { catalog: () => this.#controlCatalog() } : {}),
        // W03 C02/C06: formal ambiguity handling. Only material ambiguity (an
        // actual managed grant/subscription/registration would change) or a
        // natural re-mention of an existing pending question may be asked;
        // closing turns suppress it. W03 still enforces at-most-once.
        ...(this.#formal && options.layer10.ambiguity === undefined
          ? { ambiguity: (context) => this.#ambiguity(context) } : {}),
        // W03 → W10/W11 cancellation: after an observation batch has applied
        // controls, withdraw proposals/invitations whose target/purpose is no
        // longer authorized (stop/forget/revoke/expiry). Handed-off attempts
        // are reconciled, never re-sent; this is a no-op when opening/
        // publication is not wired.
        onApplied: () => { this.#enforceWithdrawals(); },
        // W03 → W12: an inbound forget that committed its immediate refusal
        // starts the restartable forget run right away. The run's cleanup is
        // idempotent; if this callback is lost to a crash, startup
        // maintenance still clears invalid W01/W06/W09 rows.
        onForget: (forgets) => { this.#forgetAppliedControls(forgets); },
        // Durable write-ahead safety journal: a journal failure aborts the W03
        // commit, and a crash after commit cannot lose the deletion record.
        ...(this.#backupJournalFile ? {
          beforeForgetCommit: (forget) => {
            appendIncrement(this.#backupJournalFile!, "deletion", {
              targetId: forget.target, purpose: forget.purpose, targets: forget.forgetTargets,
              wholeTargetControl: true, evidenceRoots: forget.revokedRootIds,
              reason: "owner_control_forget",
            }, this.#port.now());
          },
        } : {}),
      });
      if (this.#formal) this.#startLayer10(port);
    }
    if (options.research) {
      let scheduler = options.research.scheduler;
      if (!scheduler && options.research.create) {
        const handle = this.#layer10?.storeHandle();
        if (!handle) port.log("research-store-unavailable");
        else {
          try {
            scheduler = options.research.create({
              store: handle.store, now: port.now, model: port.model,
              controls: new ControlBook(handle.store, { now: port.now }),
              signal: port.signal, log: port.log,
            });
          } catch {
            port.log("research-unavailable");
          }
        }
      }
      if (scheduler) {
        this.#research = scheduler;
        // E step 3: the explicitly configured source-ordering experience
        // driver (attached by the host only under its approved test profile).
        const experienceHost = scheduler.experienceHost;
        if (experienceHost) {
          this.#experience = experienceHost;
          try {
            experienceHost.declare?.();
          } catch {
            port.log("source-ordering-experience-unavailable");
          }
        }
        // E step 3: own-question lifecycle in the same wake. The host passes
        // this factory only when the research capability is on; its catalog is
        // null unless an explicitly approved catalog is configured.
        const ownHandle = this.#layer10?.storeHandle();
        if (options.ownResearch && ownHandle) {
          if (scheduler.registerQuestion && scheduler.question && scheduler.claims && scheduler.evidence) {
            try {
              const cycles = { calls: 0 };
              const researchPort: OwnResearchPort = {
                registerQuestion: (input) => scheduler.registerQuestion!(input),
                cycle: async (signal) => {
                  cycles.calls += 1;
                  return await scheduler.cycle(signal) as unknown as OwnResearchCycle;
                },
                question: (questionId) => scheduler.question!(questionId) as unknown as OwnResearchQuestion | undefined,
                claims: (questionId) =>
                  scheduler.claims!(questionId) as unknown as ReturnType<OwnResearchPort["claims"]>,
                evidence: (questionId, filter) =>
                  scheduler.evidence!(questionId, filter) as unknown as ReturnType<OwnResearchPort["evidence"]>,
              };
              this.#ownResearchCycles = cycles;
              this.#ownResearch = options.ownResearch.create({
                store: ownHandle.store, now: port.now,
                controls: new ControlBook(ownHandle.store, { now: port.now }),
                research: researchPort,
              });
              this.#ownResearchAvailable = options.ownResearch.available;
            } catch {
              port.log("own-research-unavailable");
            }
          }
        }
        // W08: consume any registration todo that survived a restart before
        // the first scheduled research wake. cycle() consumes later ones after
        // its own startup recovery.
        this.#consumeRegistrations(port);
        const period = (options.research.intervalMinutes ?? 30) * 60_000;
        // Research is scheduled even when preview openings are disabled.
        port.schedule({ id: "lulu-research", delayMs: period, everyMs: period, run: () => this.research() });
        // W08: startup question-evolution review (authorization loss closes
        // the question; no background renewal or new handoff).
        this.#evolveResearch(port);
      }
    }
    if (options.openings) {
      this.#openings = options.openings.scheduler;
      const period = (options.openings.intervalMinutes ?? 30) * 60_000;
      // W10 competition is scheduled independently; it only produces
      // disposable proposals and never publishes by itself.
      port.schedule({ id: "lulu-openings", delayMs: period, everyMs: period, run: () => this.openings() });
    }
    if (options.publication) {
      const handle = this.#layer10?.storeHandle();
      if (this.#openings) {
        port.log("publication-openings-conflict");
      } else if (!handle) {
        port.log("publication-store-unavailable");
      } else {
        try {
          const built = options.publication.create({
            store: handle.store, now: port.now, model: port.model,
            controls: new ControlBook(handle.store, { now: port.now }),
            signal: port.signal, log: port.log,
          });
          this.#openings = built.openings;
          this.#publication = built.publisher;
          const resolver = built.publisher.resolveReference;
          if (resolver) {
            this.#layer10?.setReference((input) => {
              if (!input.replyTo) return;
              const resolved = resolver({
                ...input.replyTo, source: input.source,
                ...(input.senderId !== undefined ? { senderId: input.senderId } : {}),
                ...(input.channel !== undefined ? { channel: input.channel } : {}),
                ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
              });
              // W10: an exact, host-verified reference to a recorded opening is
              // an attributed owner response. Record one W01 root from this
              // inbound event and let W10 recompute invitation/cooldown state.
              // Unmapped/short replies stay unattributed and never change it.
              if (resolved && resolved.tier === "exact" && resolved.attemptId) {
                this.#invitationReply(built.openings, resolved.attemptId, input.eventId);
              }
            });
          }
          const period = (options.publication.intervalMinutes ?? 30) * 60_000;
          port.schedule({ id: "lulu-openings", delayMs: period, everyMs: period, run: () => this.openings() });
          if (built.publisher.reconcile) {
            port.schedule({ id: "lulu-publication", delayMs: period, everyMs: period, run: () => this.publication() });
          }
        } catch {
          port.log("publication-unavailable");
        }
      }
    }
    if (c.proactive) {
      if (c.weixin) {
        try {
          const root = privateDirectory(join(port.directory, "lulu"));
          const scope = fingerprint([c.ownerId, sessionKey, c.weixin.channel, c.weixin.accountId, c.weixin.senderId]);
          this.#inbox = privateDirectory(join(root, scope + ".inbound"));
          for (const marker of readdirSync(this.#inbox)) this.#unmatched.add(marker);
          if (this.#unmatched.size) port.log("weixin-input-unresolved");
        } catch {
          this.#inboxError = true;
          port.log("weixin-inbox-unavailable");
        }
      }
      const period = (c.intervalMinutes ?? 30) * 60_000;
      port.schedule({ id: "lulu-review", delayMs: period, everyMs: period, run: () => this.review() });
    }
  }

  #current() {
    if (this.#closed || this.#port.signal.aborted) throw Error("Lulu service stopped");
  }

  // The observation capability owns the per-turn layer-10 admission. The
  // observer may still exist to own the store for opening/publication; when
  // the formal config has observation off its turn hooks are not called.
  #obs(): Layer10Observer | undefined {
    if (!this.#layer10) return undefined;
    if (this.#formal && !this.#capabilities.observation) return undefined;
    if (!this.#executionReady("observation")) return undefined;
    return this.#layer10;
  }

  /** Optional capabilities must not execute while their readiness is blocked.
   * A host-evaluated board state and the live local store/cleanup/migration
   * facts are both authoritative; an unfinished store never runs work. */
  #executionReady(capability: Layer10Capability): boolean {
    if (!this.#formal) return true;
    if (!this.#capabilities[capability]) return false;
    const board = this.#readinessBoard.status().find((item) => item.capability === capability);
    if (board && board.state !== "ready" && board.state !== "degraded") return false;
    const facts = this.layer10Facts();
    if (!facts.store?.ok || !facts.cleanup?.ok || !facts.migration?.ok) return false;
    if (capability === "learning" && !this.#capabilities.observation) return false;
    return true;
  }

  // Formal layer-10 startup: configure the W04 budget from parsed config and
  // run expiry/revocation cleanup before any capability is reported ready.
  // Tests that inject `options.layer10` without a formal config keep the
  // preview behavior and do not run this maintenance.
  #startLayer10(port: Port) {
    const handle = this.#layer10?.storeHandle();
    if (!handle) return;
    const effective = this.#effective;
    try {
      handle.store.transaction((tx) => {
        ensureBudget(tx, { timeZone: effective.timeZone ?? handle.store.state().timeZone });
        configureBudget(tx, {
          limits: layer10BudgetLimits(effective),
          timeZone: effective.timeZone ?? handle.store.state().timeZone,
        });
      });
    } catch {
      port.log("layer10-budget-unavailable");
    }
    // Contract 2.1 cleanup order: block invalid content → W09 reconcile →
    // W12 cleanup/expiry. W12's forget worker (`runCleanup`) now performs the
    // first two phases itself; the W09 driver runs after the block and before
    // the expiry pass so old derived rows still exist while reconciling.
    this.#maintain(port);
    const period = Math.max(1, this.#recomputeInterval) * 60_000;
    port.schedule({
      id: "lulu-recompute", delayMs: period, everyMs: period,
      run: () => { this.recompute(); },
    });
    port.schedule({
      id: "lulu-cleanup", delayMs: period, everyMs: period,
      run: () => { this.#maintain(port); },
    });
  }

  #retention() {
    const effective = this.#effective;
    return {
      interestExcerptDays: effective.retention.interestExcerptDays,
      researchDays: effective.retention.researchExcerptDays,
      draftDays: effective.retention.draftDays,
      suggestionDays: effective.retention.suggestionDays,
      feedbackDays: effective.retention.feedbackDays,
    };
  }

  /**
   * Startup and periodic maintenance in the contract order:
   *   1. W12 forget/cleanup runs (block_invalid → W09 reconcile → cleanup)
   *   2. W09 reflection recompute after invalid content is blocked
   *   3. W12 expiry cleanup
   *   4. W09 drain of any tasks the expiry pass left behind
   * All steps are idempotent and never auto-retry blocked work. Note: W12's
   * `runExpiryCleanup` currently performs only phase 3 internally (reported
   * as an out-of-lock W12 gap); the explicit W09 pass here keeps the previous
   * recompute-before-expiry guarantee until W12 adds its own prelude.
   */
  #maintain(port: Port) {
    if (this.#maintaining) return;
    const handle = this.#layer10?.storeHandle();
    if (!handle) return;
    this.#maintaining = true;
    try {
      const retention = this.#retention();
      try {
        runCleanup(handle.store, { now: port.now, retention });
      } catch {
        this.#cleanupFailed = true;
        port.log("layer10-cleanup-unavailable");
      }
      this.#runReflectionRecompute(port);
      try {
        runExpiryCleanup(handle.store, { now: port.now, retention });
        this.#cleanup = cleanupStatus(handle.store);
      } catch {
        this.#cleanupFailed = true;
        port.log("layer10-cleanup-unavailable");
      }
      this.#runReflectionRecompute(port);
    } finally {
      this.#maintaining = false;
    }
  }

  /** W08 registration consumption for a scheduler that exposes its plan. */
  #consumeRegistrations(port: Port): void {
    const scheduler = this.#research;
    if (!scheduler?.processRegistrations || !scheduler.registrationPlan) return;
    try {
      const results = scheduler.processRegistrations({
        holder: "lulu-host", plan: scheduler.registrationPlan,
      });
      for (const entry of results) {
        if (entry.outcome === "denied" && (entry.reason === "already_registered" || entry.reason === "not_due")) {
          continue;
        }
        port.log("registration-" + entry.outcome);
      }
    } catch {
      port.log("registration-unavailable");
    }
  }

  /**
   * W01 pending_task consumer for W09 reflection recompute. Idempotent: a
   * second run with no new tasks is a no-op, a blocked task is never retried
   * automatically, and non-reflection/cleanup tasks stay untouched.
   */
  recompute(): ReflectionRecomputeReport | undefined {
    const port = this.#port;
    if (!this.#formal || this.#closed || this.#recomputing) return undefined;
    const handle = this.#layer10?.storeHandle();
    if (!handle) return undefined;
    this.#recomputing = true;
    try {
      const report = runReflectionRecompute(new ReflectionBook(handle.store, { now: port.now }));
      if (!report.noop) {
        port.log("reflection-recompute:" + report.done + "/" + report.blocked);
      }
      return report;
    } catch {
      port.log("reflection-recompute-unavailable");
      return undefined;
    } finally {
      this.#recomputing = false;
    }
  }

  #runReflectionRecompute(port: Port) {
    const handle = this.#layer10?.storeHandle();
    if (!handle) return;
    try {
      const report = runReflectionRecompute(new ReflectionBook(handle.store, { now: port.now }));
      if (!report.noop) port.log("reflection-recompute:" + report.done + "/" + report.blocked);
    } catch {
      port.log("reflection-recompute-unavailable");
    }
  }

  /** W05 managed compute health (or undefined when no runtime is attached). */
  computeHealth(): unknown {
    return this.#computeHealth?.();
  }

  // W13: program-issued observation catalog derived from the W03 watch /
  // followup subscriptions that already exist for this scope. No owner text
  // is included; labels come from what the owner previously verified.
  #controlCatalog(): ObservationCatalog {
    const handle = this.#layer10?.storeHandle();
    if (!handle) return { targets: [], globalTargets: [], newSlots: [], questions: [] };
    let subscriptions: ReturnType<ControlBook["subscriptions"]> = [];
    let questions: ReturnType<ControlBook["questions"]> = [];
    let aliases: ReturnType<ControlBook["aliases"]> = [];
    try {
      const book = new ControlBook(handle.store, { now: this.#port.now });
      subscriptions = book.subscriptions();
      questions = book.questions();
      aliases = book.aliases();
    } catch {
      return { targets: [], globalTargets: [], newSlots: [], questions: [] };
    }
    const targets: { id: string; label?: string }[] = [];
    const seen = new Set<string>();
    for (const item of subscriptions) {
      // Stopped subscriptions remain retained and must stay addressable so the
      // owner can forget them or explicitly resume a timed stop; authorization
      // and restriction evaluation remains W03's job.
      if ((item.state !== "active" && item.state !== "stopped") || item.targetId === "*" || seen.has(item.targetId)) continue;
      seen.add(item.targetId);
      targets.push({ id: item.targetId, ...(item.label ? { label: item.label } : {}) });
      if (targets.length >= 64) break;
    }
    // Never advertise slots that the persisted W03 slot mapping already uses.
    const usedSlots = new Set(aliases
      .filter((alias) => alias.kind === "slot" && alias.state === "active")
      .map((alias) => alias.fromTarget));
    const newSlots: string[] = [];
    for (let index = 1; newSlots.length < 8; index += 1) {
      const slot = "slot:" + index;
      if (!usedSlots.has(slot)) newSlots.push(slot);
    }
    return {
      targets,
      globalTargets: ["*"],
      newSlots,
      // Only the current asked questions are offered. The id/version pair is
      // opaque; no question text or owner quote is included.
      questions: questions.filter((question) => question.state === "asked").slice(0, 16).map((question) => ({
        id: question.id, version: question.questionVersion, options: ["yes", "no"] as const,
      })),
    };
  }

  // W03 ambiguity policy for the formal host. W03 owns the question, its
  // unique version and the scoped hold; this only decides whether asking is
  // useful now (material impact / natural re-mention / closing).
  #ambiguity(context: {
    incidentId: string; eventId: string; target: string; purpose: string; reason: string; text?: string;
  }) {
    const handle = this.#layer10?.storeHandle();
    if (!handle) return undefined;
    try {
      const book = new ControlBook(handle.store, { now: this.#port.now });
      const open = book.questions().filter((question) => question.targetId === context.target
        && question.purpose === context.purpose && (question.state === "asked" || question.state === "pending"));
      const pendingReminder = open.some((question) => question.state === "pending");
      const alreadyAsked = open.some((question) => question.state === "asked");
      let material = false;
      if (context.target === "*") {
        material = book.grants().some((grant) => grant.state === "active")
          || book.subscriptions().some((subscription) => subscription.state === "active");
      } else {
        const trace = book.traceTarget(context.target);
        const matches = (purpose: string) => purpose === context.purpose || purpose === "all";
        material = trace.grants.some((grant) => grant.state === "active" && matches(grant.purpose))
          || trace.subscriptions.some((entry) => entry.state === "active" && matches(entry.purpose))
          || trace.registrations.some((entry) => entry.purpose === context.purpose)
          || trace.decisions.some((entry) => entry.purpose === context.purpose);
      }
      const text = context.text ?? "";
      const closing = text.length > 0 && text.length <= 80
        && /(?:算了|不用了|先这样|回头再说|没事了|不弄了|结束吧|晚安|再见|拜拜|就这样吧|先不(?:用|必|要)?了?)/u.test(text);
      return {
        question: {
          action: "close" as const, yesMeaning: "apply" as const, noMeaning: "keep" as const, questionVersion: 1,
        },
        closing,
        materialImpact: material,
        naturalReminder: pendingReminder && !alreadyAsked,
      };
    } catch {
      return undefined;
    }
  }

  // W13: W10 invitation response. The W11 resolver proved the owner's reply
  // points at this exact attempt; a W01 evidence root keeps the later response
  // revocable together with that owner input.
  #invitationReply(
    openings: Pick<OpeningBook, "cycle" | "abort" | "sessionReset">
      & Partial<Pick<OpeningBook, "recordInvitationResponse" | "recordInvitationEvidence" | "attempts">>,
    attemptId: string, eventId: string,
  ) {
    if (!openings.recordInvitationResponse && !openings.recordInvitationEvidence) return;
    const handle = this.#layer10?.storeHandle();
    if (!handle) return;
    try {
      const event = handle.store.inboundEvents().find((item) => item.id === eventId);
      if (!event) return;
      const at = this.#port.now();
      const rootId = handle.store.transaction((tx) => {
        const recorded = tx.recordContribution({
          rootType: "inbound", rootId: event.id, rootVersion: String(event.revision),
          purpose: "observation.reply", subjectId: "owner", factId: "invitation-reply:" + attemptId,
          signal: "reference_exact", occurredAt: at,
        });
        return recorded.evidence?.id;
      });
      if (!rootId) return;
      // W10 reliable evidence: an exact, host-verified W11 reference is a
      // reliable `attributed_reply` observation (rootId = the W01 evidence
      // root). Visibility/window evidence is never synthesized here.
      let evidenceApplied = false;
      if (openings.recordInvitationEvidence && openings.attempts) {
        try {
          const attempt = openings.attempts().find((item) => item.attemptId === attemptId);
          if (attempt) {
            const evidence = openings.recordInvitationEvidence({
              evidenceId: "w11-exact-reference:" + attemptId + ":" + eventId,
              attemptId, proposalId: attempt.proposalId, source: "attributed_reply", trust: "reliable",
              observedAt: at, evidenceRef: "w01:" + rootId, rootId, attributed: true, at,
            });
            if (evidence.outcome === "applied") {
              evidenceApplied = true;
              this.#port.log("invitation-evidence-applied");
            }
          }
        } catch {
          this.#port.log("invitation-evidence-unavailable");
        }
      }
      // Keep the legacy response write for compatibility/idempotence; after
      // applied evidence it is a no-op duplicate of the same root/status.
      if (openings.recordInvitationResponse) {
        const outcome = openings.recordInvitationResponse({
          attemptId, status: "replied", rootId, attributed: true, at,
        });
        if (outcome.outcome === "applied") this.#port.log("invitation-replied");
      } else if (evidenceApplied) {
        this.#port.log("invitation-replied");
      }
    } catch {
      this.#port.log("invitation-reply-unavailable");
    }
  }

  // The channel has authenticated a direct message, but OpenClaw has not yet
  // selected a concrete session generation. Persist no body. A replay can
  // consume only this exact input once the core has its own durable barrier.
  #stageWeixin(id: string | undefined, content: string) {
    if (!this.#inbox || this.#inboxError) return;
    const marker = fingerprint([id, content]);
    if (this.#unmatched.has(marker)) return marker;
    try {
      if (this.#unmatched.size >= 64) {
        this.#inboxError = true;
        if (!this.#unmatched.has("overflow")) {
          writeFileSync(join(this.#inbox, "overflow"), "", { flag: "wx", mode: 0o600, flush: true });
        }
        this.#port.log("weixin-inbox-overflow");
        return;
      }
      writeFileSync(join(this.#inbox, marker), "", { flag: "wx", mode: 0o600, flush: true });
      this.#unmatched.add(marker);
      return marker;
    } catch {
      this.#inboxError = true;
      this.#port.log("weixin-inbox-unavailable");
    }
  }

  #handoff(candidate: Candidate | undefined) {
    if (!candidate?.marker || !this.#inbox || !this.#unmatched.has(candidate.marker)) return;
    try {
      unlinkSync(join(this.#inbox, candidate.marker));
      this.#unmatched.delete(candidate.marker);
    } catch {
      this.#inboxError = true;
      this.#port.log("weixin-inbox-unavailable");
    }
  }

  #waiting() {
    const now = this.#port.now();
    for (const [key, item] of this.#staged) if (now - item.at > 120_000) this.#staged.delete(key);
    return this.#hold || this.#inboxError || this.#unmatched.size > 0 || this.#active.size > 0 || this.#staged.size > 0;
  }

  #open(id: string) {
    this.#current();
    if (this.#state?.id === id) return this.#state.core;
    if (this.#state) this.#resetPreview();
    const port = this.#port;
    const file = sessionDatabase(port.directory, this.#c, id);
    this.#hold = !!lstatSync(file + ".hold", { throwIfNoEntry: false });
    if (this.#hold) port.log("observation-held-until-session-reset");
    const core = new Initiative({ owner: this.#c.ownerId, sessionKey, now: port.now,
      file, policy: this.#c.policy });
    this.#state = { id, core };
    return core;
  }

  // An authenticated input with no usable evidence might be a revocation.
  // Never invent an owner turn. Persist only a marker scoped to this binding
  // and session; a new message or a service restart cannot lift it.
  #suspend(id: string) {
    if (!this.#c.proactive) return;
    this.#hold = true;
    try {
      const marker = sessionDatabase(this.#port.directory, this.#c, id) + ".hold";
      if (!lstatSync(marker, { throwIfNoEntry: false })) {
        writeFileSync(marker, "", { flag: "wx", mode: 0o600, flush: true });
      }
    } catch {
      this.#port.log("hold-persistence-unavailable");
    }
  }

  #resetPreview() {
    this.#review?.abort();
    this.#latest = undefined;
    this.#active.clear();
    this.#staged.clear();
    this.#state?.core.close();
    this.#state = undefined;
    this.#hold = false;
  }

  reset() {
    this.#resetPreview();
    this.#layer10?.resetSession();
    // A reset aborts in-flight research; the W03 reset has revoked old grants,
    // so the next wake re-authorizes and invalidates old derived evidence.
    this.#researchRun?.abort();
    this.#research?.sessionReset();
    this.#openingsRun?.abort();
    this.#openings?.sessionReset();
    this.#publicationRun?.abort();
    this.#publication?.abort?.();
  }

  close() {
    this.#closed = true;
    this.#resetPreview();
    this.#layer10?.shutdown();
    this.#researchRun?.abort();
    this.#research?.abort();
    this.#openingsRun?.abort();
    this.#openings?.abort();
    this.#publicationRun?.abort();
    this.#publication?.abort?.();
  }

  /**
   * Explicit opt-in research wake. It does not wait for chat attention, owner
   * idleness, quiet hours or the opening allowance; each round re-checks its
   * W03/W06 permission and reserves W04 budget before any source or model call.
   */
  async research(): Promise<ResearchCycleResult | undefined> {
    const port = this.#port;
    if (!this.#executionReady("research")) return;
    const scheduler = this.#research;
    if (!scheduler || this.#closed || this.#researchRun || port.signal.aborted) return;
    const controller = new AbortController();
    this.#researchRun = controller;
    try {
      const signal = AbortSignal.any([port.signal, controller.signal]);
      let result: ResearchCycleResult;
      if (this.#ownResearch) {
        // E step 3: always run the own-question lifecycle so a removed catalog
        // withdraws previously managed ideas; the ordinary scheduler still runs
        // when the own cycle did not consume the wake.
        const available = this.#ownResearchAvailable?.() ?? false;
        const cycles = this.#ownResearchCycles;
        if (cycles) cycles.calls = 0;
        const own = await this.#ownResearch.run(signal);
        if (own.wake !== "idle") port.log("own-research-" + own.wake);
        if (own.ideasCreated > 0 || own.questionsRegistered > 0 || own.evidenceUpdates > 0 || own.revoked > 0) {
          port.log("own-research:ideas=" + own.ideasCreated + ":questions=" + own.questionsRegistered
            + ":evidence=" + own.evidenceUpdates + ":revoked=" + own.revoked);
        }
        if (available && cycles && cycles.calls > 0) {
          result = {
            wake: own.wake === "processed" ? "processed" : own.wake === "cancelled" ? "cancelled" : "idle",
            steps: [],
            reasons: own.steps.map((step) =>
              step.kind + ":" + step.outcome + (step.reason ? ":" + step.reason : "")),
          };
        } else {
          result = await scheduler.cycle(signal);
          if (result.wake !== "idle") port.log("research-" + result.wake);
        }
      } else {
        result = await scheduler.cycle(signal);
        if (result.wake !== "idle") port.log("research-" + result.wake);
      }
      // W08 review path: an authority loss closes the question before late
      // results can be handed off. Ordinary rounds never auto-renew a term.
      this.#evolveResearch(port);
      try {
        this.#experience?.afterCycle?.();
      } catch {
        port.log("source-ordering-experience-unavailable");
      }
      return result;
    } catch {
      port.log("research-unavailable");
      return;
    } finally {
      if (this.#researchRun === controller) this.#researchRun = undefined;
    }
  }

  /** Explicit host rollback of the first low-risk source-ordering experience.
   *  Permanent: W09 replay marks prevent a later trial from resurrecting it. */
  rollbackSourceOrderingExperience(reason = "owner_request"): { outcome: "applied" | "invalid"; reason: string | null; revision: number } | undefined {
    if (this.#closed) return undefined;
    return this.#experience?.rollback?.(reason);
  }

  /**
   * W08 question-evolution review through the real research scheduler. The
   * only automatic action is finishing a question whose W03 grant was
   * revoked/expired or restricted: that blocks old to-dos and late results
   * without creating or renewing any authorization. Split/merge/revise/resume
   * remain explicit host calls (see the methods below) and are never inferred
   * from a background cycle.
   */
  #evolveResearch(port: Port): number {
    const scheduler = this.#research;
    if (!scheduler?.questions || !scheduler.finishQuestion) return 0;
    const handle = this.#layer10?.storeHandle();
    if (!handle) return 0;
    let finished = 0;
    try {
      const book = new ControlBook(handle.store, { now: port.now });
      const questions = scheduler.questions();
      for (const question of questions) {
        if (question.status !== "open" && question.status !== "waiting") continue;
        const target = question.grantTarget;
        if (!target || target === "*") continue;
        let lost: string | null = null;
        try {
          const decision = book.evaluate({ target, purpose: "research" });
          if (!decision.allowed) {
            const reason = decision.reason ?? "";
            if (reason === "grant_expired" || reason === "grant_revoked" || reason === "grant_missing"
              || reason === "identity_mismatch" || reason.startsWith("restricted:")) lost = reason;
          }
        } catch {
          continue;
        }
        if (lost === null) continue;
        try {
          const result = scheduler.finishQuestion(question.questionId, { reason: "host:" + lost });
          if (result.outcome === "applied") {
            finished += 1;
            port.log("research-evolution-finish:" + lost);
          }
        } catch {
          // The next startup/cycle retries the idempotent finish.
        }
      }
    } catch {
      port.log("research-evolution-unavailable");
    }
    return finished;
  }

  /** Explicit host entries for W08 question evolution. Every result is
   *  re-authorized by W08 against the current W03 grant and budget. */
  splitResearchQuestion(questionId: string, input: ResearchSplitInput): ResearchEvolutionResult | undefined {
    return this.#research?.splitQuestion?.(questionId, input);
  }

  mergeResearchQuestions(primaryQuestionId: string, input: ResearchMergeInput): ResearchEvolutionResult | undefined {
    return this.#research?.mergeQuestions?.(primaryQuestionId, input);
  }

  pauseResearchQuestion(questionId: string, reason: string): boolean | undefined {
    return this.#research?.pauseQuestion?.(questionId, reason);
  }

  resumeResearchQuestion(questionId: string, options: ResearchResumeOptions = {}) {
    return this.#research?.resumeQuestion?.(questionId, options);
  }

  finishResearchQuestion(questionId: string, input: { reason?: string; now?: number } = {}): ResearchEvolutionResult | undefined {
    return this.#research?.finishQuestion?.(questionId, input);
  }

  reviseResearchQuestion(questionId: string, input: ResearchReviseInput): ResearchEvolutionResult | undefined {
    return this.#research?.reviseQuestion?.(questionId, input);
  }

  researchQuestions(): ResearchQuestionRecord[] {
    return this.#research?.questions?.() ?? [];
  }

  /**
   * Explicit opt-in opening competition wake (W10). It never publishes; the
   * returned proposal is disposable and must be verified/claimed by W11.
   */
  async openings(): Promise<OpeningCompareResult | undefined> {
    const port = this.#port;
    if (!this.#executionReady("opening")) return;
    const scheduler = this.#openings;
    if (!scheduler || this.#closed || this.#openingsRun || port.signal.aborted) return;
    // Recovery order before any re-evaluation: expiry/cleanup and stop/revoke
    // withdrawal first. Rebind/route/expiry/mute are also checked from the
    // fresh host policy snapshot by W10/W11.
    this.#recoverBeforeChannel();
    const controller = new AbortController();
    this.#openingsRun = controller;
    try {
      const result = await scheduler.cycle(AbortSignal.any([port.signal, controller.signal]));
      if (["say", "defer", "skip", "blocked", "silent"].includes(result.outcome)) {
        port.log("openings-" + result.outcome + (result.reason ? ":" + result.reason : ""));
      }
      // If a host policy provider is installed, record the W10 decisions-08/09
      // state for the selected proposal even when W11 later blocks. No
      // external delivery is requested by this read-only evaluation.
      if (result.outcome === "say" && result.proposal && scheduler.refreshExternalSync) {
        try {
          const external = await scheduler.refreshExternalSync({
            proposalId: result.proposal.proposalId,
            signal: AbortSignal.any([port.signal, controller.signal]),
          });
          port.log("openings-external-" + external.decision
            + (external.reason ? ":" + external.reason : ""));
        } catch {
          port.log("openings-external-unavailable");
        }
      }
      if (result.outcome === "say" && result.proposal && this.#publication) {
        try {
          // Last-moment withdrawal/expiry before the irreversible host call.
          this.#enforceWithdrawals();
          const published = await this.#publication.publish(result.proposal, {
            signal: AbortSignal.any([port.signal, controller.signal]),
          });
          port.log("publication-" + published.outcome);
        } catch {
          port.log("publication-unavailable");
        }
      }
      return result;
    } catch {
      port.log("openings-unavailable");
      return;
    } finally {
      if (this.#openingsRun === controller) this.#openingsRun = undefined;
    }
  }

  /**
   * Explicit opt-in W11 reconciliation wake. It asks trusted host probes for
   * the exact original attempt; it never calls the host publication port.
   */
  async publication(): Promise<void> {
    const port = this.#port;
    if (!this.#executionReady("opening")) return;
    const publisher = this.#publication;
    if (!publisher?.reconcile || this.#closed || this.#publicationRun || port.signal.aborted) return;
    this.#recoverBeforeChannel();
    const controller = new AbortController();
    this.#publicationRun = controller;
    try {
      const signal = AbortSignal.any([port.signal, controller.signal]);
      if (publisher.recoverPendingHandoffs) {
        try {
          const recovered = await publisher.recoverPendingHandoffs(signal);
          if (recovered.attempted > 0) {
            port.log("publication-handoff-recovery:" + recovered.handed + ":" + recovered.blocked);
          }
        } catch {
          port.log("publication-handoff-recovery-unavailable");
        }
      }
      await publisher.reconcile(signal);
    } catch {
      port.log("publication-reconcile-unavailable");
    } finally {
      if (this.#publicationRun === controller) this.#publicationRun = undefined;
    }
  }

  /**
   * W03 → W10/W11 cancellation. For every still-live proposal/attempt whose
   * target and purpose are no longer authorized (stop/forget/revoke/expiry),
   * ask W11 to withdraw it. W11 cancels only pre-handoff attempts and never
   * re-sends; handed-off attempts keep their reconciliation evidence. Holds
   * (temporary ambiguity/pending verification) are not withdrawals.
   */
  #recoverBeforeChannel(): void {
    // W12 expiry/cleanup first, then W03 stop/revoke withdrawal. Both are
    // idempotent and run before W10/W11 re-evaluate a candidate or attempt.
    this.#maintain(this.#port);
    this.#enforceWithdrawals();
  }

  #enforceWithdrawals(): number {
    if (this.#withdrawing || this.#closed) return 0;
    const publisher = this.#publication;
    const openings = this.#openings;
    if (!publisher?.withdraw || !openings?.proposals || !openings?.attempts) return 0;
    const handle = this.#layer10?.storeHandle();
    if (!handle) return 0;
    this.#withdrawing = true;
    try {
      const controls = new ControlBook(handle.store, { now: this.#port.now });
      const proposals = openings.proposals();
      const byId = new Map(proposals.map((proposal) => [proposal.proposalId, proposal]));
      const unauthorized = (target: string, purpose: string): boolean => {
        if (!target || target === "*") return false;
        try {
          const decision = controls.evaluate({ target, purpose });
          if (decision.allowed) return false;
          const reason = decision.reason ?? "";
          return reason.startsWith("restricted:") || reason === "grant_expired"
            || reason === "grant_revoked" || reason === "grant_missing" || reason === "identity_mismatch";
        } catch {
          return false;
        }
      };
      const affected = new Set<string>();
      for (const proposal of proposals) {
        if (proposal.state !== "proposed") continue;
        if (unauthorized(proposal.target, proposal.purpose)) affected.add(proposal.contentEventId);
      }
      for (const attempt of openings.attempts()) {
        const proposal = byId.get(attempt.proposalId);
        if (!proposal) continue;
        if (unauthorized(proposal.target, proposal.purpose)) affected.add(attempt.contentEventId);
      }
      let withdrawn = 0;
      for (const contentEventId of affected) {
        try {
          const result = publisher.withdraw({ contentEventId, reason: "withdrawn" });
          if (result.outcome === "applied") withdrawn += 1;
        } catch {
          // The next wake retries the idempotent withdrawal.
        }
      }
      if (withdrawn > 0) this.#port.log("publication-withdrawn:" + withdrawn);
      return withdrawn;
    } catch {
      return 0;
    } finally {
      this.#withdrawing = false;
    }
  }

  /**
   * W11 C11 cancellation/withdrawal entry. A host or an E2 harness may cancel
   * one exact attempt or content event; handed-off attempts are never
   * re-sent, and no automatic retry is created.
   */
  withdrawInvitation(input: {
    attemptId?: string; contentEventId?: string; reason?: "withdrawn" | "expired" | "skip_once";
  }) {
    const publisher = this.#publication;
    if (!publisher?.withdraw) {
      return { outcome: "unavailable", reason: "withdraw_unavailable", cancelled: 0, invitationsWithdrawn: 0, referencesRevoked: 0 };
    }
    try {
      const result = publisher.withdraw({ ...input, at: this.#port.now() });
      if (result.outcome === "applied") this.#port.log("publication-withdrawn-by-host");
      return result;
    } catch {
      return { outcome: "unavailable", reason: "withdraw_failed", cancelled: 0, invitationsWithdrawn: 0, referencesRevoked: 0 };
    }
  }

  // ---- W11 pre-delivery gate (host queue hook) -----------------------------
  //
  // The locked OpenClaw postSessionNotice queue has no pre-channel callback,
  // so product WeChat delivery stays closed. These entries expose the
  // revalidated claim for a host/fake queue that does have one. They never
  // call the channel and never retry an unknown handoff.
  #preDeliveryUnavailable(attemptId: string): PublicationPreDeliveryDecision {
    return {
      outcome: "invalid", reason: "pre_delivery_unavailable", attemptId, checks: { gate: "unavailable" },
      claimId: null, requiredCall: null, externalDecision: null, externalReason: null,
    };
  }

  async reviewBeforeDelivery(
    attemptId: string, input: PublicationPreDeliveryInput = {},
  ): Promise<PublicationPreDeliveryDecision> {
    const publisher = this.#publication;
    if (!publisher?.reviewBeforeDelivery) return this.#preDeliveryUnavailable(attemptId);
    try {
      return await publisher.reviewBeforeDelivery(attemptId, input);
    } catch {
      return { ...this.#preDeliveryUnavailable(attemptId), reason: "pre_delivery_review_failed" };
    }
  }

  async claimPreDelivery(
    attemptId: string, input: PublicationPreDeliveryInput = {},
  ): Promise<PublicationPreDeliveryDecision> {
    const publisher = this.#publication;
    if (!publisher?.claimPreDelivery) return this.#preDeliveryUnavailable(attemptId);
    try {
      return await publisher.claimPreDelivery(attemptId, input);
    } catch {
      return { ...this.#preDeliveryUnavailable(attemptId), reason: "pre_delivery_claim_failed" };
    }
  }

  releaseDeliveryClaim(attemptId: string, claimId: string, reason = "before_call_abandoned"): PublicationPreDeliveryDecision {
    const publisher = this.#publication;
    if (!publisher?.releaseDeliveryClaim) return this.#preDeliveryUnavailable(attemptId);
    try {
      return publisher.releaseDeliveryClaim(attemptId, claimId, reason);
    } catch {
      return { ...this.#preDeliveryUnavailable(attemptId), reason: "pre_delivery_release_failed" };
    }
  }

  finishDeliveryClaim(attemptId: string, claimId: string): PublicationPreDeliveryDecision {
    const publisher = this.#publication;
    if (!publisher?.finishDeliveryClaim) return this.#preDeliveryUnavailable(attemptId);
    try {
      return publisher.finishDeliveryClaim(attemptId, claimId);
    } catch {
      return { ...this.#preDeliveryUnavailable(attemptId), reason: "pre_delivery_finish_failed" };
    }
  }

  deliveryRecord(attemptId: string): PublicationDeliveryRecord | null {
    try {
      return this.#publication?.deliveryRecord?.(attemptId) ?? null;
    } catch {
      return null;
    }
  }

  deliveryRecords(): PublicationDeliveryRecord[] {
    try {
      return this.#publication?.deliveryRecords?.() ?? [];
    } catch {
      return [];
    }
  }

  // ---- W12 failure state / notice gate (host entry) ------------------------

  /** Record a failure through the host Service. Ordinary failures stay in
   *  natural chat; urgent ones may be claimed once on an already-authorized
   *  available entry. Never opens a channel by itself. */
  registerFailure(input: {
    failureKey: string; failureVersion: string; reason: string; nextCondition?: string | null;
    explicitDeadline?: number | null; highImpact?: boolean; deadlineRisk?: DeadlineRisk;
    externalHandoff?: FailureHandoff; authorizedEntryAvailable?: boolean;
  }): RegisterFailureResult | undefined {
    const handle = this.#layer10?.storeHandle();
    if (!handle || this.#closed) return undefined;
    try {
      return registerFailure({ store: handle.store, now: this.#port.now(), ...input });
    } catch {
      return undefined;
    }
  }

  recoverFailure(failureKey: string, failureVersion: string): FailureRecord | null {
    const handle = this.#layer10?.storeHandle();
    if (!handle || this.#closed) return null;
    try {
      return recoverFailure(handle.store, failureKey, failureVersion, this.#port.now()).failure;
    } catch {
      return null;
    }
  }

  /** Claim at most one urgent notice. `available` and `authorized` are host
   *  facts: unknown/absent entry authority yields owner-visible status only. */
  claimFailureNotice(input: {
    failureKey: string; failureVersion: string;
    entry: { available: boolean; authorized: boolean; endpoint?: string };
  }): NoticeClaimResult | undefined {
    const handle = this.#layer10?.storeHandle();
    if (!handle || this.#closed) return undefined;
    try {
      return claimFailureNotice(handle.store, input.failureKey, input.failureVersion, input.entry, this.#port.now());
    } catch {
      return undefined;
    }
  }

  confirmFailureNotice(failureKey: string, failureVersion: string, endpoint: string) {
    const handle = this.#layer10?.storeHandle();
    if (!handle || this.#closed) return undefined;
    try {
      return confirmFailureNotice(handle.store, failureKey, failureVersion, endpoint, this.#port.now());
    } catch {
      return undefined;
    }
  }

  releaseFailureNotice(failureKey: string, failureVersion: string) {
    const handle = this.#layer10?.storeHandle();
    if (!handle || this.#closed) return undefined;
    try {
      return releaseFailureNotice(handle.store, failureKey, failureVersion, this.#port.now());
    } catch {
      return undefined;
    }
  }

  /** W03 observation forget → W12 run: targets are already scoped and
   *  immediately refused in the commit transaction; this records the durable
   *  run and drives the ordered cleanup. */
  #forgetAppliedControls(forgets: readonly { target: string; purpose: string; revokedRootIds?: readonly string[]; forgetTargets?: readonly string[] }[]) {
    const handle = this.#layer10?.storeHandle();
    if (!handle || !this.#formal || this.#closed || forgets.length === 0) return;
    try {
      for (const forget of forgets) {
        // W03 already applied the target/purpose-scoped refusal inside the
        // observation commit. Re-running requestForget here would evaluate the
        // final batch state again and erase a later delegation in the same
        // batch; start the durable W12 run from the captured revoked roots
        // and let its generic steps remove only rows already invalid.
        requestAppliedForgetCleanup({
          store: handle.store, now: this.#port.now(), targetId: forget.target, purpose: forget.purpose,
          targets: forget.forgetTargets ?? [forget.target], wholeTargetControl: true,
          ...(forget.revokedRootIds?.length ? { evidenceRoots: forget.revokedRootIds } : {}),
          reason: "owner_control_forget",
        });
      }
      // W11 withdrawal needs the withdrawn W10 proposal row to map an existing
      // attempt to its target/purpose. Cleanup physically deletes that row, so
      // ask the publisher to withdraw claimed attempts first; onApplied later
      // repeats the idempotent check for non-forget controls.
      this.#enforceWithdrawals();
      this.#maintain(this.#port);
    } catch {
      this.#port.log("layer10-forget-unavailable");
    }
  }

  /**
   * W12 C12 forget entry. Selectors are the same bounded ids W12 owns; a
   * target-only call resolves the target's W06/W01/W09/W08/W10 rows by
   * scope. The block→reconcile→cleanup maintenance runs immediately.
   */
  forget(input: {
    targetId?: string; purpose?: string; evidenceRoots?: readonly string[]; experienceIds?: readonly string[];
    attemptIds?: readonly string[]; contentKeys?: readonly string[]; reason?: string;
  } = {}): ForgetResult | undefined {
    const handle = this.#layer10?.storeHandle();
    if (!handle || !this.#formal || this.#closed) return undefined;
    try {
      const result = requestForget({
        store: handle.store, now: this.#port.now(), ...input,
        ...(this.#backupJournalFile ? { journalFile: this.#backupJournalFile } : {}),
      });
      this.#enforceWithdrawals();
      this.#maintain(this.#port);
      return result;
    } catch {
      this.#port.log("layer10-forget-unavailable");
      return undefined;
    }
  }

  /** Test/diagnostic view of the opt-in layer-10 path. Never exposes owner text. */
  layer10State() {
    return this.#layer10?.snapshot();
  }

  /** Facts derived from the live layer-10 store for per-capability readiness. */
  layer10Facts(): Pick<ReadinessFacts, "store" | "cleanup" | "migration"> {
    const handle = this.#layer10?.storeHandle();
    const cleanup = this.#cleanup?.state ?? "disabled";
    let migration: ReadinessCheck & { state?: "none" | "ok" | "pending" | "failed" } = { ok: true, state: "ok" };
    if (handle) {
      try {
        const names = new Set((handle.store.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[])
          .map((row) => row.name));
        if (names.has("w12_migration")) {
          const phases = (handle.store.db.prepare("SELECT phase FROM w12_migration").all() as { phase: string }[]).map((row) => row.phase);
          if (phases.some((phase) => !["verified", "rolled_back", "forward_fix"].includes(phase))) {
            migration = { ok: false, state: "pending", reason: "migration_incomplete" };
          }
        }
      } catch {
        migration = { ok: false, state: "failed", reason: "migration_incomplete" };
      }
    }
    return {
      store: handle ? { ok: true } : { ok: false, reason: "store_unavailable" },
      cleanup: this.#cleanupFailed
        ? { ok: false, state: "partial", reason: "cleanup_incomplete" }
        : {
          ok: cleanup !== "clearing" && cleanup !== "partial",
          state: cleanup,
          ...(cleanup === "clearing" || cleanup === "partial" ? { reason: "cleanup_incomplete" } : {}),
        },
      migration,
    };
  }

  /** Evaluate per-capability readiness with the host-supplied facts. */
  capabilityReadiness(facts: Omit<ReadinessFacts, "now">): CapabilityReadiness[] {
    return this.#readinessBoard.evaluate(this.#c, {
      ...this.layer10Facts(), ...facts, now: this.#port.now(),
    });
  }

  capabilityStatus(): CapabilityReadiness[] {
    return this.#readinessBoard.status();
  }

  cleanup(): CleanupStatus | undefined {
    return this.#cleanup;
  }

  /**
   * W12 read-only channel readiness/failure/delivery view and notification
   * de-duplication. Every statement is a SELECT; this never enables WeChat,
   * claims a notice, reconciles or sends anything.
   */
  channelStatus(): ChannelStatusSnapshot | null {
    const handle = this.#layer10?.storeHandle();
    if (!handle) return null;
    try {
      return channelStatusQuery(handle.store, { now: this.#port.now() });
    } catch {
      return null;
    }
  }

  notificationDedupe(): NotificationDedupe | null {
    const handle = this.#layer10?.storeHandle();
    if (!handle) return null;
    try {
      return notificationDedupeQuery(handle.store);
    } catch {
      return null;
    }
  }

  /** Owner-only, read-only status view. Nothing is returned unless the host
   * authenticated the current owner and binding for this exact store. */
  ownerStatus(input: {
    ownerVerified: boolean;
    scopeRef?: string;
    bindingEpoch?: string;
    currentBindingEpoch?: string;
  }): OwnerQueryResult & { channel: ChannelStatusSnapshot | null; notifications: NotificationDedupe | null } {
    const handle = this.#layer10?.storeHandle();
    if (!handle) {
      return { outcome: "denied", reason: "store_unavailable", view: null, channel: null, notifications: null };
    }
    const base = ownerQuery({
      store: handle.store, now: this.#port.now(), ownerVerified: input.ownerVerified,
      ...(input.scopeRef !== undefined ? { scopeRef: input.scopeRef } : {}),
      ...(input.bindingEpoch !== undefined ? { bindingEpoch: input.bindingEpoch } : {}),
      ...(input.currentBindingEpoch !== undefined ? { currentBindingEpoch: input.currentBindingEpoch } : {}),
      capabilities: this.#readinessBoard.status(),
    });
    // The W12 channel read-out is owner-visible only after the same owner and
    // binding checks; a denied query gets no channel facts.
    if (base.outcome !== "applied") return { ...base, channel: null, notifications: null };
    return { ...base, channel: this.channelStatus(), notifications: this.notificationDedupe() };
  }

  /**
   * W02 C01: restricted foreground delegation tool. It never waits for the
   * observation batch, research, compute or network and never writes outside
   * the observer's local SQLite transaction.
   */
  requestDelegation(runId: string, sessionId: string, args: unknown): Layer10ToolResult {
    if (!this.allowed(runId, sessionId)) return deniedToolResult("not_authorized_current_turn");
    const observer = this.#obs();
    if (!observer) return deniedToolResult("layer10_unavailable", "unavailable");
    return observer.requestDelegation(runId, sessionId, args);
  }

  /** W02 C01: restricted foreground clarification answer (same checks as W03). */
  answerClarification(runId: string, sessionId: string, args: unknown): Layer10ToolResult {
    if (!this.allowed(runId, sessionId)) return deniedToolResult("not_authorized_current_turn");
    const observer = this.#obs();
    if (!observer) return deniedToolResult("layer10_unavailable", "unavailable");
    return observer.answerClarification(runId, sessionId, args);
  }

  /**
   * W02 C12: read-only owner status/query for the current verified turn. It
   * accepts only an optional opaque target id and never changes state.
   */
  ownerStatusForTurn(runId: string, sessionId: string, args: unknown): unknown {
    const denied = { outcome: "denied", reason: "not_authorized_current_turn", view: null };
    if (!this.allowed(runId, sessionId)) return denied;
    const observer = this.#obs();
    if (!observer || !observer.isForegroundTurn(runId, sessionId)) return denied;
    const handle = this.#layer10?.storeHandle();
    if (!handle) return { outcome: "denied", reason: "store_unavailable", view: null };
    let target: string | undefined;
    if (args !== undefined && args !== null) {
      if (typeof args !== "object" || Array.isArray(args)) {
        return { outcome: "denied", reason: "args_not_object", view: null };
      }
      const keys = Object.keys(args as Record<string, unknown>);
      if (keys.some((key) => key !== "target")) {
        return { outcome: "denied", reason: "unknown_field", view: null };
      }
      const raw = (args as { target?: unknown }).target;
      if (raw !== undefined) {
        if (typeof raw !== "string" || raw.length === 0 || raw.length > 200 || raw.trim() !== raw) {
          return { outcome: "denied", reason: "invalid_target", view: null };
        }
        target = raw;
      }
    }
    const status = this.ownerStatus({
      ownerVerified: true, scopeRef: handle.scopeRef, bindingEpoch: handle.bindingEpoch,
      currentBindingEpoch: handle.bindingEpoch,
    });
    if (status.outcome !== "applied" || !status.view) return status;
    if (target === undefined) return status;
    try {
      const book = new ControlBook(handle.store, { now: this.#port.now });
      const trace = book.traceTarget(target);
      const known = trace.grants.length > 0 || trace.subscriptions.length > 0 || trace.decisions.length > 0
        || trace.registrations.length > 0 || trace.holds.some((hold) => hold.targetId === target)
        || status.view.grants.some((item) => item.target === target)
        || status.view.holds.some((item) => item.target === target)
        || status.view.restrictions.some((item) => item.target === target);
      if (!known) {
        return {
          outcome: "applied", reason: null, target, known: false, view: null,
          channel: status.channel, notifications: status.notifications,
        };
      }
      const purposes = [...new Set([
        ...trace.grants.map((item) => item.purpose),
        ...trace.subscriptions.map((item) => item.purpose),
        ...trace.decisions.map((item) => item.purpose),
        ...trace.registrations.map((item) => item.purpose),
      ])];
      const states = purposes.map((purpose) => {
        const decision = book.evaluate({ target, purpose });
        const registration = purpose === "research" ? book.registrationForTarget(target) : null;
        return {
          purpose, allowed: decision.allowed, reason: decision.reason, nextCondition: decision.nextCondition,
          grant: trace.grants.filter((grant) => grant.purpose === purpose).map((grant) => ({
            state: grant.state, version: grant.version, expiresAt: grant.expiresAt,
            termKind: grant.termKind, termSource: grant.termSource, nextReviewAt: grant.nextReviewAt,
          })),
          registration: registration ? {
            state: registration.state, questionId: registration.questionId, attempts: registration.attempts,
            nextDue: registration.nextDue, reason: registration.reason,
          } : null,
        };
      });
      return {
        outcome: "applied", reason: null, target, known: true, view: status.view,
        trace, states, channel: status.channel, notifications: status.notifications,
      };
    } catch {
      return { outcome: "denied", reason: "status_unavailable", view: null };
    }
  }

  /** Redacted diagnostics: ids/enums/counts only, never content or paths. */
  diagnostics(): (RedactedDiagnostics & { readonly channel: Record<string, unknown> | null }) | undefined {
    const handle = this.#layer10?.storeHandle();
    if (!handle) return undefined;
    const base = redactedDiagnostics(handle.store, this.#readinessBoard.status());
    let channel: Record<string, unknown> | null = null;
    try {
      const status = channelStatusQuery(handle.store, { now: this.#port.now() });
      const notifications = notificationDedupeQuery(handle.store);
      const readiness = status.readiness;
      const decision = status.lastDecision;
      channel = {
        readOnly: true,
        readiness: readiness ? {
          observedAt: readiness.observedAt, fresh: readiness.fresh,
          permission: readiness.permission, capability: readiness.capability,
          eligibility: readiness.eligibility, availability: readiness.availability,
          listener: readiness.listener, inbound: readiness.inbound, outbound: readiness.outbound,
          muted: readiness.muted, petState: readiness.petState,
          petObservedAt: readiness.petObservedAt, petFresh: readiness.petFresh,
        } : null,
        lastDecision: decision ? {
          decision: decision.decision, reason: decision.reason,
          source: decision.source, recovery: decision.recovery,
        } : null,
        decisionCount: status.decisions.length,
        failureCount: status.failures.length,
        urgentPending: notifications.urgentPending,
        notificationGroups: notifications.groups.length,
        deliveryCount: status.deliveries.length,
      };
    } catch {
      channel = null;
    }
    return { ...base, channel };
  }

  allowed = (runId: string, sessionId: string) => {
    const admission = this.#active.get(runId);
    return !this.#closed && !this.#port.signal.aborted
      && admission?.sessionId === sessionId && this.#port.now() - admission.turn.at < 30 * 60_000;
  };

  reminderTurn(runId: string, sessionId: string) {
    const a = this.#active.get(runId);
    if (!a || !this.allowed(runId, sessionId)) return;
    return { id: a.turn.id, text: a.turn.text, at: a.turn.at, source: a.source };
  }

  // Embedded OpenClaw runs omit currentUserMessage. before_dispatch carries
  // the raw input, but no device authority. Join by exact id, never prompt text.
  stage(event: Message & { content: string; channel?: string; isGroup?: boolean },
    ctx: Message & { channelId?: string; accountId?: string; conversationId?: string }) {
    const { messageId: id, senderId, channelId: channel, accountId } = ctx;
    if (this.#closed || !senderId || !channel || ctx.sessionKey !== sessionKey
      || event.sessionKey !== sessionKey || event.senderId !== senderId || event.messageId !== id
      || event.channel !== channel || event.isGroup) return;
    const w = this.#c.weixin;
    const weixin = w && w.channel === channel && w.accountId === accountId && w.senderId === senderId
      && ctx.conversationId === senderId && event.isGroup === false;
    if (!weixin && !(this.#c.deviceId && channel === "webchat")) return;
    this.#review?.abort();
    const marker = weixin ? this.#stageWeixin(id, event.content) : undefined;
    if (!id || !event.content?.trim() || Buffer.byteLength(event.content) > 128 * 1024) return;
    // The webchat dispatch carries no verified device identity. Its draft
    // invalidation happens only after ownerSource() accepts the paired device
    // in prepare()/registerInbound(). The trusted Weixin channel marker may
    // still invalidate before admission; no staged body is persisted.
    if (weixin) this.#obs()?.stage({ source: "weixin", messageId: id, text: event.content });
    const at = this.#port.now();
    for (const [key, item] of this.#staged) if (at - item.at > 120_000) this.#staged.delete(key);
    if (this.#staged.size >= 64) this.#staged.delete(this.#staged.keys().next().value!);
    const key = fingerprint([channel, accountId, id]);
    const previous = this.#staged.get(key);
    const conflict = previous && (previous.text !== event.content || previous.senderId !== senderId
      || previous.channel !== channel || previous.accountId !== accountId);
    const reply = replyOf(event, ctx);
    this.#staged.set(key, {
      at, text: conflict ? "" : event.content, senderId, channel, accountId, marker,
      ...(reply !== undefined ? { reply } : {}),
    });
  }

  prepare(event: HookInput, ctx: TurnContext) {
    const source = ownerSource(this.#c, ctx);
    if (!source || !ctx.sessionId || !ctx.runId || this.#closed || this.#port.signal.aborted) {
      if (ctx.runId) this.#active.delete(ctx.runId);
      return;
    }
    const prompt = { appendSystemContext: [this.#c.persona ?? identity, reminderGuidance,
      "用 session_status 核对正在使用的模型。搜索、设备、提醒和记忆均按实际工具结果回答。"
        + "没有权限、连接失败和未返回结果要分开说明。搜索工具返回错误时，应说明检索未完成，不能推断没有资料。"
        + "只有工具明确报告超时时才说超时。零条结果只表示本次没有可解析的结果。",
      this.#c.proactive ? "关注和撤回在答复后核对，不能提前声称已生效。" : "主动关注和开场已关闭。",
    ].join("\n") };
    if (this.#obs()) {
      prompt.appendSystemContext += "\n回答完成后由后台联合核对本人输入；未核实前不要声称关注、停推或遗忘已经生效。\n"
        + hostToolGuidance;
    }
    try {
      const active = this.#active.get(ctx.runId);
      // Tencent assigns a separate run UUID for reply progress. Only its
      // authenticated channel context links the run to the original message.
      const id = source === "weixin" ? weixinMessageId(ctx) : event.currentUserMessageId ?? ctx.runId;
      const stagedKey = fingerprint([ctx.channel ?? ctx.messageProvider, ctx.accountId, id]);
      const candidate = this.#staged.get(stagedKey);
      this.#staged.delete(stagedKey);
      const matched = candidate && candidate.channel === (ctx.channel ?? ctx.messageProvider)
        && candidate.accountId === ctx.accountId && candidate.senderId === ctx.senderId
        && this.#port.now() - candidate.at <= 120_000;
      const text = source === "pet" && event.currentUserMessageId && event.currentUserMessage
        ? event.currentUserMessage : matched ? candidate.text : active?.turn.text;
      const replyTo = candidate?.reply ?? replyOf(event as ReplyMetadata, ctx as ReplyMetadata);
      if (!id || !text?.trim() || Buffer.byteLength(text) > 128 * 1024) {
        if (!id || !text?.trim()) {
          this.#obs()?.admit({
            source, sessionId: ctx.sessionId, runId: ctx.runId, messageId: id, text,
            ...(replyTo !== undefined ? { replyTo } : {}),
            ...(ctx.senderId !== undefined ? { senderId: ctx.senderId } : {}),
            ...(ctx.channel !== undefined ? { channel: ctx.channel } : {}),
            ...(ctx.accountId !== undefined ? { accountId: ctx.accountId } : {}),
          });
        } else {
          this.#obs()?.protectGap("owner_input_too_large", { sessionId: ctx.sessionId, runId: ctx.runId });
        }
        this.#suspend(ctx.sessionId);
        this.#port.log("missing-owner-admission");
        return prompt;
      }
      // The W01 A boundary performs dedupe, assigns input_seq, records pending
      // protection and invalidates open drafts in one transaction. Only after
      // it succeeds does the host hand off its own staged marker.
      this.#obs()?.admit({
        source, sessionId: ctx.sessionId, runId: ctx.runId, messageId: id, text,
        ...(replyTo !== undefined ? { replyTo } : {}),
        ...(ctx.senderId !== undefined ? { senderId: ctx.senderId } : {}),
        ...(ctx.channel !== undefined ? { channel: ctx.channel } : {}),
        ...(ctx.accountId !== undefined ? { accountId: ctx.accountId } : {}),
      });
      const key = fingerprint([source, id]);
      if (active && (active.turn.id !== key || active.turn.text !== text || active.sessionId !== ctx.sessionId)) {
        this.#active.delete(ctx.runId);
        this.#obs()?.protectGap("ambiguous_owner_admission", { sessionId: ctx.sessionId, runId: ctx.runId });
        this.#suspend(ctx.sessionId);
        this.#port.log("ambiguous-owner-admission");
        return prompt;
      }
      if (!active && this.#state && this.#state.id !== ctx.sessionId) this.#resetPreview();
      if (this.#active.size >= 64 && !active) {
        this.#obs()?.protectGap("admission_overflow", { sessionId: ctx.sessionId, runId: ctx.runId });
        this.#suspend(ctx.sessionId);
        this.#port.log("admission-overflow");
        return prompt;
      }
      // Tool authority comes from this authenticated input. An unavailable
      // optional observation store must not disable foreground operations.
      const receiptId = fingerprint([ctx.sessionId, source, id]);
      const prior = this.#received.get(receiptId);
      const digest = fingerprint([text]);
      if (!active && prior) {
        if (prior.digest !== digest) this.#suspend(ctx.sessionId);
        else if (matched && prior.recorded) this.#handoff(candidate);
        this.#port.log("owner-admission-duplicate");
        return prompt;
      }
      const turn: Turn = active?.turn ?? { id: key, text, at: this.#port.now(), source: "owner",
        owner: this.#c.ownerId, sessionKey };
      const admission = active ?? { sessionId: ctx.sessionId, source, turn, observing: false };
      const receipt = prior ?? { digest, recorded: false };
      if (!prior && this.#received.size >= 4096) this.#received.delete(this.#received.keys().next().value!);
      this.#received.set(receiptId, receipt);
      this.#active.set(ctx.runId, admission);
      if (!this.#c.proactive || (active && !active.observing)) return prompt;
      const core = this.#open(ctx.sessionId);
      if (this.#hold || this.#inboxError || core.pending() > (active ? 1 : 0)
        || this.#unmatched.size > (candidate?.marker ? 1 : 0)) {
        prompt.appendSystemContext += "\n先前的消息尚未核对，主动开场暂停。普通对话和显式提醒可继续。";
      }
      if (!active) {
        // S7 F6 / W13: layer-10 observation is the single writer for this
        // turn. Preview `apply` is never scheduled while #obs() is active, so
        // a preview Ledger `turns` pending row here would have no consumer and
        // would permanently block preview openings after a rollback. Do not
        // write it. Historical preview rows (pending/stops/marks) are never
        // touched: a pre-existing pending still blocks preview until it is
        // explicitly reconciled (not deleted by this change).
        if (this.#obs()) {
          if (matched) this.#handoff(candidate);
          return { ...prompt, prependContext: personaContext(core.persona(), core.lastOpening()) };
        }
        const result = core.observe(turn);
        receipt.recorded = result === "pending" || result === "duplicate";
        if (receipt.recorded && matched) this.#handoff(candidate);
        if (result !== "pending") {
          this.#active.delete(ctx.runId);
          if (result !== "duplicate") this.#suspend(ctx.sessionId);
          this.#port.log("owner-admission-" + result);
          return prompt;
        }
        admission.observing = true;
        this.#latest = turn.id;
      } else if (matched) {
        this.#handoff(candidate);
      }
      return { ...prompt, prependContext: personaContext(core.persona(), core.lastOpening()) };
    } catch {
      this.#suspend(ctx.sessionId);
      this.#port.log("observation-unavailable");
      prompt.appendSystemContext += "\n主动关注暂不可用，不能确认已关注或已忘记。";
      return prompt;
    }
  }

  finish(event: { runId?: string; success: boolean; messages: unknown[] }, ctx: TurnContext & { completedTurn?: Anchor }) {
    const runId = ctx.runId ?? event.runId;
    if (!runId) return;
    const admission = this.#active.get(runId);
    this.#active.delete(runId);
    const layerRun = this.#obs()?.currentRun(runId);
    // Layer-10 owns the per-turn observation while it is enabled. The preview
    // classifier is not scheduled, so a turn produces at most one observation.
    const previewWanted = !!admission?.observing && this.#c.proactive && !this.#closed && !this.#obs();
    if (!previewWanted && !layerRun) return;
    const sessionId = admission?.sessionId ?? layerRun?.sessionId;
    const source = admission?.source ?? layerRun?.source;
    const through = ctx.completedTurn;
    // A completed SDK run can still end with a provider-error message.
    // It did not produce an answer and cannot authorize more model work.
    const last = event.messages.at(-1);
    const baseComplete = !!sessionId && !!source && event.success && !!last && typeof last === "object"
      && "role" in last && last.role === "assistant" && "stopReason" in last && last.stopReason === "stop"
      && !("errorMessage" in last && last.errorMessage)
      && ownerSource(this.#c, { ...ctx, runId }) === source
      && (!event.runId || event.runId === runId)
      && (!layerRun || source !== "weixin" || weixinMessageId(ctx) === layerRun.messageId);
    const complete = baseComplete && !!through?.entryId && through.sessionId === sessionId;
    // A locked host may omit the completed-turn transcript anchor after an
    // explicit reminder/system-event turn. The host still reports a successful
    // run ending in an assistant stop for the same authenticated owner turn,
    // same run/session and same W02 layer run. Accept only that narrow
    // anchorless shape, never a partial/error/tainted turn or a mismatched
    // anchor, and re-check the live session generation before completion.
    const anchorless = !complete && baseComplete && through === undefined && !!layerRun
      && layerRun.source === source
      && ctx.sessionId === layerRun.sessionId
      && (!admission || admission.sessionId === layerRun.sessionId)
      && (ctx as { turnTainted?: unknown }).turnTainted !== true;
    if (anchorless) {
      this.#completeAnchorless(runId, sessionId!);
      return;
    }
    if (!complete) {
      this.#port.log("owner-turn-incomplete");
      this.#obs()?.incomplete(runId);
      return;
    }
    if (layerRun) this.#obs()?.complete(runId, { sessionId: sessionId!, entryId: through!.entryId });
    if (!previewWanted || !admission?.observing || !this.#c.proactive || this.#closed) return;
    const { turn } = admission;
    if (this.#prompts.has(turn.id)) return;
    if (source === "weixin" && turn.id !== fingerprint([source, weixinMessageId(ctx)])) {
      this.#port.log("owner-turn-source-changed");
      return;
    }
    this.#prompts.add(turn.id);
    try {
      this.#port.schedule({ id: "lulu-observe:" + turn.id, delayMs: 0, run: async () => {
        try {
          await this.#observe(turn, through);
        } catch {
          this.#port.log("observation-held");
        } finally {
          this.#prompts.delete(turn.id);
        }
      } });
    } catch {
      this.#prompts.delete(turn.id);
      this.#port.log("observation-not-scheduled");
    }
  }

  /**
   * Narrow fallback for the locked host's reminder-turn anchor omission.
   * `baseComplete` already verified event success, final assistant stop,
   * owner provenance and run/session identity, and the caller verified this is
   * a live layer-10 run with a matching admission/session and an untainted
   * turn. Re-check the live generation/session before recording completion;
   * the derived anchor is explicitly run-scoped, never a fabricated
   * transcript entry id.
   */
  #completeAnchorless(runId: string, sessionId: string): void {
    try {
      this.#port.schedule({
        id: "lulu-complete-owner:" + runId, delayMs: 0,
        run: async () => {
          try {
            if (this.#closed || this.#port.signal.aborted) return;
            const current = this.#obs()?.currentRun(runId);
            if (!current || current.sessionId !== sessionId) {
              this.#port.log("owner-turn-anchor-rejected");
              this.#obs()?.incomplete(runId);
              return;
            }
            const g = await this.#port.capture(main);
            const row = await this.#port.session({ ...main, readConsistency: "latest" });
            if (!g || !row || g.sessionId !== sessionId || row.sessionId !== sessionId || !same(g, row)) {
              this.#port.log("owner-turn-anchor-rejected");
              this.#obs()?.incomplete(runId);
              return;
            }
            this.#obs()?.complete(runId, { sessionId, entryId: "run:" + runId });
            this.#port.log("owner-turn-anchor-fallback");
          } catch {
            this.#port.log("owner-turn-anchor-unavailable");
            this.#obs()?.incomplete(runId);
          }
        },
      });
    } catch {
      this.#port.log("owner-turn-anchor-unavailable");
      this.#obs()?.incomplete(runId);
    }
  }

  async #observe(turn: Turn, through: Anchor) {
    const port = this.#port;
    const current = this.#state;
    if (!current || current.id !== through.sessionId) return;
    const g = await port.capture(main);
    if (!g || g.sessionId !== through.sessionId || !same(g, await port.session({ ...main, readConsistency: "latest" }))) return;
    this.#current();
    if (this.#state !== current) return;
    const topics = current.core.list().slice(-32).map((i) => i.topic);
    const parsed = parseObservation(await port.model(observationPrompt(turn, topics), port.signal));
    this.#current();
    if (this.#state !== current || !same(g, await port.session({ ...main, readConsistency: "latest" }))) return;
    this.#current();
    if (this.#state !== current) return;
    const { changes, voice } = separateFeedback(turn, parsed.changes, parsed.feedback);
    const core = current.core;
    const status = core.apply(turn, changes);
    if (status !== "applied" && status !== "duplicate") port.log("observation-" + status);
    if (status !== "applied" && status !== "queued") return;
    try {
      if (changes.some((change) => ["stop", "forget", "pause", "correct"].includes(change.action))) {
        core.setPersona(clearExpression(core.persona()));
      } else if (voice && status === "applied" && !this.#hold && this.#latest === turn.id && !core.pending()) {
        core.setPersona(voice);
      }
    } catch {
      port.log("expression-unavailable");
    }
  }

  async #available(g: Generation, signal: AbortSignal) {
    this.#current();
    signal.throwIfAborted();
    const row = await this.#port.session({ ...main, readConsistency: "latest" });
    this.#current();
    signal.throwIfAborted();
    if (!same(g, row) || !row || this.#state?.id !== g.sessionId || this.#waiting()
      || row.abortedLastRun || (row.status && row.status !== "done") || row.initializationPending
      || !Number.isSafeInteger(row.updatedAt) || this.#port.now() - row.updatedAt < (this.#c.policy?.idleMs ?? 600_000)
      || (row.snoozedUntil ?? 0) > this.#port.now()) return;
    return row;
  }

  async #publish(g: Generation, opening: Opening, signal: AbortSignal): Promise<Receipt> {
    const row = await this.#available(g, signal);
    if (!row || this.#waiting() || opening.sessionKey !== sessionKey || opening.owner !== this.#c.ownerId) return "rejected";
    const deliver = approvedRoute(this.#c, row);
    signal.throwIfAborted();
    const receipt = await this.#port.post({
      generation: g, idempotencyKey: "lulu:" + opening.id,
      notice: { type: "lulu-opening", text: opening.text, data: { id: opening.id, kind: opening.kind } },
      ...(deliver ? { deliver: {} } : {}),
    });
    if (receipt.status === "skipped") return "rejected";
    if (receipt.status === "failed") {
      this.#port.log("publication-uncertain-" + receipt.stage);
      return "unknown";
    }
    // Accepted refers to the transcript. An SDK send is not a phone receipt.
    this.#port.log(deliver && receipt.delivered ? "channel-submitted" : "transcript-only");
    return "accepted";
  }

  async review() {
    const port = this.#port;
    if (!this.#c.proactive || this.#closed || this.#review || this.#waiting()) return;
    const controller = new AbortController();
    this.#review = controller;
    try {
      const g = await port.capture(main);
      this.#current();
      if (!g || controller.signal.aborted || this.#waiting() || (this.#state && this.#state.id !== g.sessionId)) return;
      const core = this.#open(g.sessionId);
      if (this.#hold) return;
      const ask: Model = async (prompt, signal) => {
        if (!await this.#available(g, signal)) throw Error("Lulu generation changed");
        return port.model(prompt, signal);
      };
      let direction: string | undefined;
      let openingId: string | undefined;
      const result = await core.cycle({
        attention: async (signal) => (await this.#available(g, signal)) ? "idle" : "unknown",
        research: port.research,
        recheck: port.recheck ? (original, signal) => port.recheck!(original.url, signal) : undefined,
        decide: (view, signal) => decide(ask, this.#c.persona ?? identity, view, signal),
        verify: (view, text, signal) => verify(ask, view, text, signal, (label) => { direction = label; }),
        publish: (opening, signal) => {
          openingId = opening.id;
          return this.#publish(g, opening, signal);
        },
      }, AbortSignal.any([port.signal, controller.signal]));
      // A proposal, changed source or uncertain send is never a memory.
      if (result === "accepted" && direction && openingId && !this.#waiting()
        && !this.#closed && !port.signal.aborted && this.#state?.core === core) {
        try {
          if (!core.pending() && core.lastOpening()?.id === openingId) {
            core.setPersona({ interests: rememberDirection(core.persona(), direction) });
          }
        } catch {
          port.log("expression-unavailable");
        }
      }
      if (result !== "idle") port.log("review-" + result);
      return result;
    } catch {
      port.log("review-unavailable");
    } finally {
      this.#review = undefined;
    }
  }
}
