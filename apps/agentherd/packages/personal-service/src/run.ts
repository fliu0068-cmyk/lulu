import { Actions, type PendingImpact } from "./actions.ts";
import { ArtifactStore } from "./artifacts.ts";
import { type ConversationOptions, createConversation } from "./conversation.ts";
import { Delivery } from "./delivery.ts";
import { DeviceApi } from "./device-api.ts";
import { documentEvidence, installEvidenceCutoff } from "./evidence.ts";
import { HistoryImport, type ImportSnapshot } from "./import.ts";
import { messageId } from "./import-types.ts";
import { type Batch, Inbox, matches } from "./inbox.ts";
import { validLabel } from "./interest-evidence.ts";
import { recordMemoryHolds } from "./interest-holds.ts";
import { type Change, hasStoredInterests } from "./interests.ts";
import { type MailOptions, PersonalMail } from "./mail.ts";
import {
  composeCapabilities,
  type ManagedCapabilities,
  mailSupported,
} from "./managed-capabilities.ts";
import { type MemoryOptions, OwnerMemory } from "./memory.ts";
import type { ImportedMemoryOrigin, MemoryDirective, MemoryQuery } from "./memory-facts.ts";
import {
  concurrentEdit,
  draftOnly,
  publishSave,
  type SaveRequest,
  saveFromTurn,
} from "./original-commands.ts";
import { linkOriginal } from "./originals.ts";
import { OwnerPickups, type PickupRequest } from "./pickup.ts";
import { type InterestDirective, Proactive, type ProactiveOptions } from "./proactive.ts";
import { isProfileControl, profileNotice } from "./profile-commands.ts";
import {
  claimProjectCancellation,
  isProjectCommand,
  type ProjectRoute,
  projectCommand,
  projectUnavailable,
} from "./project-device.ts";
import {
  checkReminderProfile,
  type ReminderOptions,
  Reminders,
  validateReminderOptions,
} from "./reminders.ts";
import { PersonalStore, type StoreOptions } from "./store.ts";
import { Timeline } from "./timeline.ts";
import type { Conversation, Message } from "./types.ts";

export type Turn = Parameters<Conversation>[0];
export type Interpretation = {
  /** This decision concerns pending effects, not whether to answer the conversation. */
  pending: "stop" | "unrelated" | "uncertain";
  save?: SaveRequest;
  pickup?: PickupRequest;
  interests?: readonly InterestDirective[];
  memory?: readonly MemoryDirective[];
  recall?: Omit<MemoryQuery, "through">;
  noResearch?: boolean;
};
export interface PersonalOptions extends StoreOptions {
  capabilities?: ManagedCapabilities;
  /** Only authenticated device submissions can start a read-only turn during recovery. */
  managedReadOnly?: boolean;
  conversation?: Conversation;
  /** Optional, owner-bound capability. The default entry has no mailbox or sender. */
  mail?: MailOptions;
  project?: ProjectRoute;
  proactive?: ProactiveOptions;
  memory?: MemoryOptions;
  /** Standalone appointments are exclusive. Managed composition requires a pinned selection. */
  reminders?: ReminderOptions;
  model?: Pick<ConversationOptions, "model" | "streamFn">;
  interpret?: (turn: Turn) => Promise<Interpretation>;
  modelTimeoutMs?: number;
}

export class PersonalService {
  readonly store: PersonalStore;
  readonly capabilities?: ManagedCapabilities;
  readonly timeline: Timeline;
  readonly actions: Actions;
  readonly inbox: Inbox;
  readonly delivery: Delivery;
  readonly devices: DeviceApi;
  readonly artifacts: ArtifactStore;
  readonly archive: HistoryImport;
  readonly mail?: PersonalMail;
  readonly proactive?: Proactive;
  readonly memory?: OwnerMemory;
  readonly reminders?: Reminders;
  readonly pickups: OwnerPickups;
  private readonly answer?: Conversation;
  private readonly options: PersonalOptions;
  private jobs = new Map<string, Promise<void>>();
  private running = new Map<string, AbortController>();
  private readonly projectLifetime = new AbortController();
  private projectBlockedThrough = 0;
  private readonly projectCancellations = new Set<Promise<boolean>>();
  private requested = new Set<string>();
  private readonly desktop = new Map<string, number>();
  private closed = false;

  constructor(options: PersonalOptions) {
    options = composeCapabilities(options);
    if (!mailSupported && options.mail !== undefined) throw Error("Mail is disabled in this build");
    const selection = options.capabilities;
    this.capabilities = selection;
    const managed = options.managedReadOnly === true;
    if (
      managed &&
      (!options.model ||
        options.conversation ||
        options.interpret ||
        options.mail ||
        options.project ||
        options.proactive ||
        options.memory ||
        options.reminders !== undefined)
    )
      throw Error("managed service requires a read-only model");
    if (options.reminders !== undefined) {
      if (
        (options.managedReadOnly !== undefined && options.managedReadOnly !== false) ||
        (!selection &&
          (options.interpret ||
            options.mail ||
            options.project ||
            options.proactive ||
            options.memory))
      )
        throw Error("incompatible reminder capabilities");
      validateReminderOptions(options.reminders);
    }
    this.options = options;
    this.store = new PersonalStore({
      ...options,
      replyZone: options.reminders?.zone ?? options.proactive?.zone ?? options.replyZone,
      checkProfile(db, existing) {
        options.checkProfile?.(db, existing);
        if (existing && selection) {
          const expected = selection.account;
          const row = db
            .prepare("SELECT owner,bot,sender,generation FROM personal_bindings LIMIT 1")
            .get();
          if (
            !row ||
            row.owner !== expected.owner ||
            row.sender !== expected.sender ||
            row.bot !== expected.bot ||
            row.generation !== expected.generation ||
            db.prepare("SELECT 1 FROM personal_owners WHERE owner!=?").get(expected.owner)
          )
            throw Error("incompatible capability profile");
        } else if (existing && options.reminders) checkReminderProfile(db, options.reminders.owner);
      },
    });
    this.timeline = new Timeline(
      this.store,
      (rows, current) => this.memory?.visible(rows, current) ?? rows,
    );
    this.actions = new Actions(this.store);
    this.inbox = new Inbox(
      this.store,
      this.timeline,
      this.actions,
      managed || !!options.reminders || !!selection || !!options.project,
      !!selection,
    );
    this.artifacts = new ArtifactStore(this.store.db);
    this.archive = new HistoryImport(this.store.db);
    installEvidenceCutoff(this.store);
    try {
      this.store.write(() => {
        for (const owner of this.archive.retireLegacyWithdrawals()) this.withdrawHistory(owner);
      });
    } catch (error) {
      this.store.close();
      throw error;
    }
    // A gap can open and drain before the scheduler even starts a turn. Remember
    // the last input at the barrier. Reopening the store also strips pending authority.
    if (options.project)
      this.store.subscribe((owner) => {
        if (owner !== options.project?.owner) return;
        const binding = this.inbox.binding(owner);
        if (binding?.recovering || binding?.blocked)
          this.projectBlockedThrough = this.store.head(owner).latest;
      });
    if (options.reminders) {
      try {
        this.reminders = new Reminders(
          this.store,
          this.timeline,
          options.reminders,
          selection?.current,
        );
      } catch (error) {
        this.store.close();
        throw error;
      }
    }
    if (options.proactive) {
      try {
        this.proactive = new Proactive(
          this.store,
          this.timeline,
          options.proactive,
          selection?.account,
        );
      } catch (error) {
        this.store.close();
        throw error;
      }
    }
    // Retain the prompt suppression rules even when background extraction is disabled.
    if (
      options.memory ||
      this.store.db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='personal_memory_markers'",
        )
        .get()
    ) {
      try {
        this.memory = new OwnerMemory(
          this.store,
          this.timeline,
          {
            ...options.memory,
            available: options.memory?.available ?? options.proactive?.available,
          },
          this.proactive?.interests,
        );
      } catch (error) {
        this.proactive?.close();
        this.store.close();
        throw error;
      }
    }
    this.delivery = new Delivery(this.store, this.timeline, this.proactive, this.reminders);
    this.pickups = new OwnerPickups(this);
    if (mailSupported && options.mail) this.mail = new PersonalMail(this, options.mail);
    this.devices = new DeviceApi(
      this.store,
      this.timeline,
      this.inbox,
      this.artifacts,
      (owner, seq) => {
        if (managed || (selection && this.inbox.binding(owner)?.recovering)) {
          this.supersedeDesktop(owner);
          this.desktop.set(owner, seq);
        }
        this.schedule(owner);
      },
      (device, active) =>
        this.proactive?.research.presence.device(device.ownerId, device.deviceId, active),
    );
    this.answer =
      options.conversation ??
      (options.model &&
        createConversation({
          ...options.model,
          replyStatus: ({ owner, through }) => this.store.replyWindow.reader(owner, through),
          lookup: ({ owner, through, query }) => {
            const rows = this.timeline.search(owner, query, through);
            return this.timeline.visible(rows);
          },
          lookupArtifacts: (request) => documentEvidence(this.store, this.artifacts, request),
        }));
  }

  /** A cold recovery rehearsal cannot share a worker with a configured provider. */
  get offlineImportTarget() {
    return !(
      this.answer ||
      this.options.interpret ||
      this.capabilities ||
      this.mail ||
      this.proactive ||
      this.memory ||
      this.reminders
    );
  }

  /** Trusted, offline import entry. No sender, device credential or action is passed in. */
  importHistory(
    owner: string,
    snapshot: ImportSnapshot,
    memoryOrigins: readonly ImportedMemoryOrigin[] = [],
  ) {
    return this.store.write(() => {
      this.store.ensure(owner);
      const result = this.archive.run(owner, snapshot);
      const history = this.archive.history(owner);
      for (const item of history) {
        if (this.timeline.get(owner, item.id)) continue;
        this.timeline.append(owner, {
          ...item,
          eventKey: `archive:${item.id}`,
          source: "history",
          kind: "chat",
          replyTo: undefined,
        });
      }
      // Source times may be out of order. Bind a reference only after both versions exist.
      const link =
        this.store.db.prepare(`UPDATE personal_messages SET replyTo=? WHERE owner=? AND id=?
        AND source='history' AND kind!='deleted' AND replyTo IS NOT ?`);
      for (const item of history)
        link.run(item.replyTo ?? null, owner, item.id, item.replyTo ?? null);
      for (const { message, original } of this.archive.references(owner))
        linkOriginal(this.store, owner, message, original);
      this.withdrawHistory(owner);
      // Only a trusted mapping from this verified import can establish identity.
      // Historical rows themselves remain non-actionable, including on re-import.
      if (this.memory && memoryOrigins.length && snapshot.verifiedOwner === owner) {
        const imported = new Set(
          snapshot.rows
            .filter((row) => row.type === "message" && row.role === "owner" && !row.deleted)
            .map((row) => messageId(owner, snapshot.profile, row.id, row.version)),
        );
        for (const { id, version, origin } of memoryOrigins) {
          const copy = messageId(owner, snapshot.profile, id, version);
          if (!imported.has(copy) || origin.owner !== owner) continue;
          const archived = this.timeline.get(owner, copy);
          const original = this.timeline.get(owner, origin.id);
          if (
            archived?.source === "history" &&
            archived.role === "owner" &&
            archived.kind !== "deleted" &&
            archived.version === version &&
            original &&
            archived.at === original.at &&
            archived.text === original.text
          )
            this.memory.link(owner, { kind: "import", id: copy }, origin);
        }
      }
      return result;
    });
  }
  private withdrawHistory(owner: string) {
    const unlink = this.store.db.prepare(`UPDATE personal_messages SET replyTo=NULL
      WHERE owner=? AND source='history' AND kind!='deleted' AND replyTo=?`);
    for (const id of this.archive.removed(owner)) {
      const source = this.timeline.get(owner, id);
      if (!source || source.kind === "deleted") continue;
      if (source.source !== "history") throw Error("Archive projection identity mismatch");
      unlink.run(owner, id);
      this.timeline.append(owner, {
        eventKey: `archive-removed:${id}`,
        source: "history",
        role: source.role,
        kind: "deleted",
        text: "",
        replyTo: id,
      });
    }
  }

  private supersedeDesktop(owner: string) {
    const seq = this.desktop.get(owner);
    if (seq === undefined) return;
    this.desktop.delete(owner);
    this.running.get(owner)?.abort();
    this.inbox.holdInterrupted(owner, seq, true);
  }

  private cancelProject(input: Message, late = false) {
    const route = this.options.project;
    if (!route || input.seq <= this.projectBlockedThrough) return false;
    const work = claimProjectCancellation(this, route, input, this.projectLifetime.signal, late);
    if (!work) return false;
    this.projectCancellations.add(work);
    const done = () => this.projectCancellations.delete(work);
    void work.then(done, done);
    return true;
  }

  receive(batch: Batch) {
    const recovering = this.inbox.binding(batch.owner)?.recovering;
    const added = this.inbox.receive(batch);
    if (!recovering && this.options.project?.owner === batch.owner)
      for (const message of added) this.cancelProject(message, true);
    const latest = this.store.head(batch.owner).latest;
    const newTurn = added.some((message) => message.seq === latest);
    if (this.desktop.has(batch.owner)) {
      // An empty poll or a late history row must not interrupt a newer desktop request.
      if (!newTurn) return added;
      this.supersedeDesktop(batch.owner);
    }
    if (
      !this.inbox.binding(batch.owner)?.recovering &&
      (newTurn || (recovering && this.inbox.pending(batch.owner).length))
    )
      this.schedule(batch.owner);
    if (
      recovering &&
      !this.inbox.binding(batch.owner)?.recovering &&
      !newTurn &&
      !this.inbox.pending(batch.owner).length
    )
      this.memory?.schedule(batch.owner);
    return added;
  }
  schedule(owner: string) {
    if (this.closed) return;
    this.requested.add(owner);
    this.running.get(owner)?.abort();
    if (this.jobs.has(owner)) return;
    const work = Promise.resolve()
      .then(async () => {
        while (!this.closed && this.requested.delete(owner)) await this.process(owner);
      })
      .finally(() => {
        this.jobs.delete(owner);
        if (!this.closed && this.requested.has(owner)) this.schedule(owner);
      });
    this.jobs.set(owner, work);
    // A caller can await idle() for its own diagnostics. Never leak raw provider errors to logs.
    void work.catch(() => {});
  }
  async idle(owner: string) {
    const controls = this.options.project?.owner === owner ? this.projectCancellations : undefined;
    while (this.jobs.has(owner) || controls?.size)
      await Promise.all([this.jobs.get(owner), ...(controls ?? [])]);
  }
  /** Resolve interrupted read-only turns after the recovery barrier. Never replay actions. */
  resume(owner: string) {
    if (!this.inbox.binding(owner)?.recovering) {
      if (!this.inbox.pending(owner).length) this.memory?.schedule(owner);
      this.schedule(owner);
    }
    return this.idle(owner);
  }

  private async process(owner: string) {
    const seq = this.desktop.get(owner);
    try {
      await this.processTurn(owner, seq);
    } finally {
      if (this.desktop.get(owner) === seq) this.desktop.delete(owner);
    }
  }

  /** A rejected replay must not undo a sibling stop or the enclosing fact hold. */
  private narrowDuringHold(input: Turn["input"], restrictions: readonly InterestDirective[]) {
    const { proactive, store } = this;
    if (!proactive || !Array.isArray(restrictions) || restrictions.length > 12)
      return { receipt: "", rejected: [undefined] };
    const receipts: string[] = [];
    const rejected: (InterestDirective | undefined)[] = [];
    const apply = (directive: InterestDirective) => {
      store.db.exec("SAVEPOINT held_interest");
      try {
        const receipt = proactive.apply(input, [directive], true);
        store.db.exec("RELEASE held_interest");
        if (receipt) receipts.push(receipt);
        return true;
      } catch (error) {
        store.db.exec("ROLLBACK TO held_interest; RELEASE held_interest");
        // A database failure invalidates the writer transaction, not just this control.
        if (error instanceof Error && "code" in error) throw error;
        return false;
      }
    };
    // A topic accepts one change per original sequence. A weaker request in that
    // same message must not consume the sequence before its independently verified stop.
    const stops = (d: InterestDirective) =>
      Number(
        d?.op === "change" &&
          Array.isArray(d.changes) &&
          d.changes.length <= 12 &&
          d.changes.some((c: Change) => c?.kind === "stop"),
      );
    for (const d of [...restrictions].sort((a, b) => stops(b) - stops(a))) {
      if (d?.op === "why") continue;
      if (
        d?.op !== "change" ||
        !validLabel(d.topic) ||
        !Array.isArray(d.changes) ||
        !d.changes.length ||
        d.changes.length > 12
      ) {
        rejected.push(d);
        continue;
      }
      const changes = d.changes.filter((c: Change) => c?.kind !== "resume" && c?.kind !== "forget");
      const deferred = d.changes.filter(
        (c: Change) => c?.kind === "resume" || c?.kind === "forget",
      );
      if (deferred.length) rejected.push({ ...d, changes: deferred });
      if (!changes.length || apply({ ...d, changes })) continue;
      // A valid stop can stand alone even if a sibling change has invalid parameters.
      const stopped =
        changes.length > 1 &&
        changes.some((c: Change) => c?.kind === "stop") &&
        apply({ ...d, changes: [{ kind: "stop" }] });
      const rest = stopped ? changes.filter((c: Change) => c?.kind !== "stop") : changes;
      if (rest.length) rejected.push({ ...d, changes: rest });
    }
    return { receipt: receipts.join("\n"), rejected };
  }

  private holdMemory(
    input: Turn["input"],
    edits: readonly MemoryDirective[],
    restrictions: readonly InterestDirective[] | undefined,
    reviewed: boolean,
  ) {
    return this.store.write(() => {
      if (!this.memory?.hold(input, edits)) return false;
      const { owner, seq, id } = input;
      let receipt = "";
      let rejected: (InterestDirective | undefined)[] = [];
      if (
        reviewed &&
        restrictions !== undefined &&
        (!Array.isArray(restrictions) || restrictions.length)
      ) {
        // Validate the restriction on the admitted row before closing it to all actions.
        // The transaction publishes only the final held state and the narrowed topic.
        this.inbox.resolve(owner, seq, "unrelated");
        const result = this.narrowDuringHold(input, restrictions);
        receipt = result.receipt;
        rejected = result.rejected;
        this.actions.assess(owner, seq, "uncertain");
      } else this.inbox.resolve(owner, seq, "uncertain");
      if (reviewed) recordMemoryHolds(this.store.db, input, rejected);
      const unresolved = rejected.length > 0;
      this.store.db
        .prepare(`UPDATE personal_inbox SET status='held',actionable=0,reason=CASE
          WHEN ? THEN 'interest unresolved'
          WHEN reason='interest restriction' THEN 'memory unresolved with interest restriction'
          WHEN ? THEN 'memory unresolved' ELSE 'meaning unresolved' END
        WHERE owner=? AND seq=? AND status IN ('held','resolved')`)
        .run(Number(unresolved), Number(reviewed), owner, seq);
      this.timeline.publish(
        owner,
        `memory-pause:${id}`,
        [
          receipt,
          "这项记忆已暂停使用。请重新说明要更正或忘记的内容。",
          unresolved ? "另有关注变更未执行，请回复原消息或这条提示，说明要变更的关注和操作。" : "",
        ]
          .filter(Boolean)
          .join("\n"),
        "status",
        id,
      );
      return true;
    });
  }

  private async processTurn(owner: string, submitted?: number) {
    const binding = this.inbox.binding(owner);
    const selected = this.capabilities;
    if (
      selected &&
      (!selected.current() || !matches(binding, selected.account) || binding?.blocked)
    )
      return;
    if (binding?.recovering && submitted === undefined) return;
    const rows = this.inbox.pending(owner);
    const pending = rows.filter((r) => r.status === "pending" || r.status === "processing");
    if (!pending.length) return;
    // Claim every exact cancellation before any model work. Keep the original
    // batch size so handling a cancellation never promotes a neighbouring run.
    const controls = new Set<number>();
    if (this.options.project?.owner === owner) {
      for (const row of pending) {
        const message = this.timeline.at(owner, row.seq);
        if (message && this.cancelProject(message)) controls.add(row.seq);
      }
    }
    const last = pending[pending.length - 1];
    const unreviewed = (row: (typeof pending)[number]) =>
      row.reason === "recovered" &&
      (!this.options.interpret || !this.proactive) &&
      hasStoredInterests(this.store, owner);
    const input = this.timeline.at(owner, last.seq);
    if (!input || input.kind === "deleted" || this.store.head(owner).latest !== input.seq) return;
    const isolated =
      submitted === input.seq &&
      input.source === "desktop" &&
      last.status === "pending" &&
      last.actionable === 1 &&
      !last.reason;
    if (binding?.recovering && !isolated) return;
    if (this.options.managedReadOnly === true && input.source === "desktop" && !isolated)
      return this.inbox.holdInterrupted(owner, input.seq);
    const controller = new AbortController();
    let interrupted = false;
    let reminderReviewed = false;
    let unwatch: (() => void) | undefined;
    this.running.set(owner, controller);
    const timer = setTimeout(() => controller.abort(), this.options.modelTimeoutMs ?? 60_000);
    const fixed = this.timeline.recent(owner, input.seq);
    const reference = input.replyTo ? this.timeline.get(owner, input.replyTo) : undefined;
    const turn: Turn = {
      input,
      history: this.timeline.visible(fixed, input.seq),
      reference,
      signal: controller.signal,
    };
    const active = () =>
      !this.closed &&
      (!selected ||
        (selected.current() && !!matches(this.inbox.binding(owner), selected.account))) &&
      this.store.head(owner).latest === input.seq &&
      this.store.head(owner).stopped < input.seq &&
      (isolated
        ? this.inbox.binding(owner)?.generation === binding?.generation
        : !this.inbox.binding(owner)?.recovering) &&
      this.timeline.get(owner, input.id)?.kind !== "deleted" &&
      (!reference || this.timeline.get(owner, reference.id)?.kind !== "deleted");
    this.store.db
      .prepare(
        "UPDATE personal_inbox SET status='processing' WHERE owner=? AND seq=? AND status='pending'",
      )
      .run(owner, input.seq);
    try {
      if (isolated) {
        // No interpreter, action or permission to classify earlier messages. A successful
        // answer is never a mandate, even after the transport becomes available again.
        this.store.write(() => {
          this.store.db
            .prepare("UPDATE personal_inbox SET actionable=0 WHERE owner=? AND seq=?")
            .run(owner, input.seq);
          this.actions.assess(owner, input.seq, "uncertain");
        });
        if (!this.answer) throw Error("model unavailable");
        const project = isProjectCommand(input.text);
        const output = project
          ? projectUnavailable
          : await abortable(this.answer(turn), controller.signal);
        if (!active() || controller.signal.aborted || !output.trim()) throw Error("interrupted");
        this.store.write(() => {
          this.inbox.resolve(owner, input.seq, "unrelated");
          this.timeline.publish(
            owner,
            `reply:${input.id}`,
            output,
            project ? "status" : "chat",
            input.id,
          );
        });
        return;
      }
      let peer: ReturnType<typeof concurrentEdit>;
      // Classify earlier messages individually, including those outside the prompt window.
      // They may narrow an existing mandate, but only the latest turn can start new work.
      for (const row of pending.slice(0, -1)) {
        if (controls.has(row.seq)) continue;
        const prior = this.timeline.at(owner, row.seq);
        if (!prior || !active() || controller.signal.aborted) return;
        const earlier: Turn = {
          input: prior,
          history: this.timeline.context(owner, row.seq, row.seq),
          reference: prior.replyTo ? this.timeline.get(owner, prior.replyTo) : undefined,
          signal: controller.signal,
        };
        const open = this.actions
          .list(owner)
          .some((a) => a.state === "ready" || a.state === "submitting");
        let meaning: Interpretation["pending"] =
          open && !this.reminders ? "uncertain" : "unrelated";
        let restrictions: readonly InterestDirective[] | undefined;
        let edits: readonly MemoryDirective[] | undefined;
        let localControl = false;
        if (this.options.interpret) {
          const result = await abortable(this.options.interpret(earlier), controller.signal);
          // Only the adjacent private edit can share the latest save. Keep its
          // plan tentative until the final mail and file decisions both allow it.
          if (result && row === pending.at(-2) && row.actionable && last.actionable)
            peer = concurrentEdit(this, earlier, result, turn);
          localControl = isProfileControl(result);
          restrictions = result?.interests;
          edits = result?.memory;
          meaning =
            result?.pending === "stop"
              ? "stop"
              : result?.pending === "unrelated"
                ? "unrelated"
                : "uncertain";
        }
        if (!active() || controller.signal.aborted) return;
        if (meaning === "unrelated" && unreviewed(row)) meaning = "uncertain";
        const appointment =
          this.reminders && meaning === "unrelated" && !localControl
            ? await abortable(this.reminders.decide(prior, controller.signal), controller.signal)
            : undefined;
        if (!active() || controller.signal.aborted) return;
        const heldAppointment =
          appointment && appointment.op !== "unrelated" && appointment.op !== "cancel";
        this.store.write(() => {
          const editable = meaning === "unrelated" && row.actionable && this.options.memory;
          if (
            edits?.length &&
            meaning !== "stop" &&
            !editable &&
            this.holdMemory(prior, edits, restrictions, meaning === "unrelated")
          )
            return;
          const applied =
            editable && edits?.length && this.memory?.applyEarlier(prior, input.seq, edits);
          this.inbox.resolve(owner, row.seq, meaning);
          if (appointment && !heldAppointment) this.reminders?.apply(prior, appointment, true);
          if (
            meaning === "unrelated" &&
            restrictions !== undefined &&
            (!Array.isArray(restrictions) || restrictions.length)
          ) {
            if (!this.proactive) throw Error("attention unavailable");
            const receipt = this.proactive.apply(prior, restrictions, true);
            if (receipt)
              this.timeline.publish(owner, `interest:${prior.id}`, receipt, "status", prior.id);
          }
          // A superseded appointment cannot create work. Preserve any independently
          // verified restriction and keep the appointment on hold in this same commit.
          if (heldAppointment) {
            this.inbox.holdResolved(owner, row.seq);
            meaning = "uncertain";
          }
          this.store.db
            .prepare(`UPDATE personal_inbox SET actionable=0,reason=COALESCE(reason,?)
              WHERE owner=? AND seq=?`)
            .run(applied ? "memory restriction" : null, owner, row.seq);
          if (meaning === "uncertain")
            this.timeline.publish(
              owner,
              `paused:${prior.id}`,
              "前一条消息尚未判断，相关操作已暂停。",
              "status",
              prior.id,
            );
        });
      }
      if (controls.has(input.seq)) return;
      if (isProjectCommand(input.text)) {
        await projectCommand(
          this,
          this.options.project,
          input,
          !!last.actionable &&
            !last.reason &&
            pending.length === 1 &&
            input.seq > this.projectBlockedThrough,
          active,
          controller.signal,
          this.projectLifetime.signal,
        );
        return;
      }
      // Earlier edits may now hide inputs that were visible when the batch arrived.
      if (this.memory && pending.length > 1) turn.history = this.timeline.visible(fixed, input.seq);
      let ordinary = false;
      let impact: PendingImpact | undefined;
      if (mailSupported && this.mail && last.actionable) {
        const result = await this.mail.handle(owner, input.id, controller.signal);
        if (result.state !== "conversation") {
          if (
            result.state === "held" &&
            active() &&
            this.inbox.pending(owner).some((r) => r.seq === input.seq && r.status === "processing")
          )
            throw Error("No complete mail decision");
          return;
        }
        if (!active() || controller.signal.aborted) return;
        ordinary = true;
        impact = result.impact;
      }
      const hasEffects = this.actions
        .list(owner)
        .some((a) => a.state === "ready" || a.state === "submitting");
      const decision: Interpretation = this.options.interpret
        ? await abortable(this.options.interpret(turn), controller.signal)
        : { pending: hasEffects && !ordinary ? ("uncertain" as const) : ("unrelated" as const) };
      if (!active() || controller.signal.aborted) return;
      if (decision.pending === "stop") {
        this.store.write(() => {
          this.inbox.resolve(owner, input.seq, "stop");
          this.timeline.publish(
            owner,
            `stop:${input.id}`,
            "已停止尚未提交的操作。",
            "status",
            input.id,
          );
        });
        return;
      }
      const previousImpact =
        typeof impact === "object"
          ? impact
          : decision.pending === "uncertain"
            ? "uncertain"
            : (impact ?? (this.options.interpret ? "unrelated" : undefined));
      if (
        decision.memory?.length &&
        (!this.memory ||
          !this.options.memory ||
          !last.actionable ||
          decision.pending !== "unrelated" ||
          decision.pickup)
      ) {
        if (
          this.holdMemory(
            input,
            decision.memory,
            decision.interests,
            decision.pending === "unrelated" && !unreviewed(last),
          )
        )
          return;
        throw Error("unavailable memory change");
      }
      if (unreviewed(last)) throw Error("unreviewed interest restriction");
      // A complete local command has its own authoritative receipt. A chat or
      // appointment outage must not keep an owner from withdrawing a fact.
      if (isProfileControl(decision)) {
        this.store.write(() => {
          const recovered =
            !last.actionable &&
            last.reason === "recovered" &&
            decision.interests?.length === 1 &&
            decision.interests[0].op === "change" &&
            decision.interests[0].changes.length > 0 &&
            decision.interests[0].changes.every((change) =>
              ["stop", "pause", "quiet", "exclude"].includes(change.kind),
            );
          if (
            !active() ||
            controller.signal.aborted ||
            (!last.actionable && !recovered) ||
            !selected?.current()
          )
            throw Error("inactive profile command");
          const notice = profileNotice(decision);
          this.inbox.resolve(owner, input.seq, "unrelated");
          this.reminders?.reviewed(input);
          const note =
            notice ??
            (decision.memory
              ? this.memory?.apply(owner, input.id, decision.memory)
              : decision.interests && this.proactive?.apply(input, decision.interests, recovered));
          if (!note) throw Error("unverified profile command");
          const receipt = this.timeline.publish(
            owner,
            `reply:${input.id}`,
            note,
            "status",
            input.id,
          );
          this.memory?.omitFromContext(receipt);
        });
        return;
      }
      // Only a settled foreground decision can release a second domain. A global
      // stop above wins without spending another model call on an appointment.
      if (this.reminders) {
        if (this.options.interpret && decision.pending !== "unrelated")
          throw Error("unresolved owner instruction");
        const appointment = await abortable(
          this.reminders.decide(input, controller.signal),
          controller.signal,
        );
        if (!active() || controller.signal.aborted) return;
        if (appointment.op !== "unrelated") {
          this.store.write(() => {
            this.inbox.resolve(owner, input.seq, "unrelated");
            if (appointment.op === "cancel") this.reminders?.apply(input, appointment, true);
            if (decision.memory?.length && this.memory)
              this.memory.apply(owner, input.id, decision.memory);
            // A recovered, single-purpose move can pause its exact target. Only
            // a subsequent live command may create the replacement occurrence.
            const pauseMove =
              appointment.op === "reschedule" &&
              last.reason === "recovered" &&
              input.source === "weixin" &&
              decision.pending === "unrelated" &&
              !hasEffects &&
              !decision.memory?.length &&
              !decision.interests?.length;
            const hold =
              !!decision.pickup ||
              !!decision.save ||
              appointment.op === "uncertain" ||
              (!last.actionable && appointment.op !== "cancel" && !pauseMove);
            if (decision.interests !== undefined) {
              if (!this.proactive) throw Error("attention unavailable");
              const note = this.proactive.apply(
                input,
                decision.interests,
                hold || !last.actionable,
              );
              if (note)
                this.timeline.publish(owner, `interest:${input.id}`, note, "status", input.id);
            }
            if (hold) {
              this.inbox.holdResolved(owner, input.seq);
              this.timeline.publish(
                owner,
                `paused:${input.id}`,
                "这条消息还有未判断的操作，已暂停。",
                "status",
                input.id,
              );
              return;
            }
            if (appointment.op !== "cancel")
              this.reminders?.apply(input, appointment, !last.actionable);
          });
          return;
        }
      }
      // The reminder interpreter has already settled this turn. A separate chat
      // outage must not turn that judgment into a hold or release other work.
      if (
        this.reminders &&
        !this.options.interpret &&
        binding &&
        this.options.reminders?.owner === owner &&
        decision.pending === "unrelated" &&
        !hasEffects
      ) {
        reminderReviewed = this.store.write(() => {
          const current = this.inbox.binding(owner);
          if (
            !active() ||
            controller.signal.aborted ||
            !matches(current, binding) ||
            current?.blocked ||
            !this.inbox
              .pending(owner)
              .some((row) => row.seq === input.seq && row.status === "processing")
          )
            return false;
          this.inbox.resolve(owner, input.seq, "unrelated");
          this.reminders?.reviewed(input);
          return true;
        });
        if (!reminderReviewed || !active() || controller.signal.aborted) return;
      }
      if (this.memory && decision.recall && last.actionable && decision.pending === "unrelated") {
        turn.memory = this.memory.preview(input, decision.recall, decision.memory);
      }
      if (decision.pending === "unrelated" && decision.save?.mode) {
        if (
          !last.actionable ||
          decision.pickup ||
          decision.interests?.length ||
          decision.memory?.length
        )
          throw Error("Conflicting save request");
        const saving = decision.save;
        // The response is a transaction receipt. Model output cannot attest to a write.
        this.store.write(() => {
          let saved: import("./artifacts.ts").ArtifactVersion | undefined;
          try {
            saved = publishSave(this, turn, saving, peer);
          } catch {
            // A failed save cannot authorize a later submission. Keep the draft intact.
          }
          if (hasEffects)
            this.actions.assess(
              owner,
              input.seq,
              !saved || input.text.includes("先别投") ? "uncertain" : previousImpact,
            );
          if (!saved)
            this.store.db
              .prepare("UPDATE personal_inbox SET actionable=0 WHERE owner=? AND seq=?")
              .run(owner, input.seq);
          this.inbox.resolve(owner, input.seq, "unrelated");
          this.reminders?.reviewed(input);
          const note = saved
            ? `已${saved.conflict ? "保留冲突副本" : saving.mode === "edit" ? "更新" : "另存"}《${saved.title}》第 ${saved.version} 版，${saved.length} 字节。可在“我的原件”中另存。`
            : "未保存。请引用一份可用的文稿，确认标题和基础版本。原稿已保留。";
          const reply = this.timeline.publish(
            owner,
            `save-result:${input.id}`,
            note,
            "status",
            input.id,
          );
          if (saved) linkOriginal(this.store, owner, reply.id, saved);
        });
        return;
      }
      if (decision.pending === "unrelated" && "pickup" in decision && decision.pickup) {
        const pickup = decision.pickup;
        if (!last.actionable || decision.save) throw Error("Conflicting original request");
        this.store.write(() => {
          if (ordinary && hasEffects) {
            const note = this.actions.assess(owner, input.seq, previousImpact);
            if (note) this.timeline.publish(owner, `prior:${input.id}`, note, "status", input.id);
          }
          this.inbox.resolve(owner, input.seq, "unrelated");
          if (decision.interests?.length) {
            if (!this.proactive) throw Error("attention unavailable");
            const receipt = this.proactive.apply(
              input,
              decision.interests,
              false,
              decision.noResearch,
            );
            if (receipt)
              this.timeline.publish(owner, `interest:${input.id}`, receipt, "status", input.id);
          }
          this.pickups.prepare(input, pickup);
          this.reminders?.reviewed(input);
        });
        return;
      }
      if (
        (decision.pending !== "unrelated" && !(ordinary && decision.pending === "uncertain")) ||
        !this.answer
      )
        throw Error("cannot safely interpret");
      // Remember even a brief gap. An empty poll may reopen the barrier before a
      // submitted answer settles, but it cannot guarantee that work was unpaid.
      if (binding)
        unwatch = this.store.subscribe((changed) => {
          if (changed !== owner || interrupted || this.closed) return;
          const current = this.inbox.binding(owner);
          if (!current?.recovering && !current?.blocked) return;
          interrupted = true;
          controller.abort();
        });
      const output = await abortable(this.answer(turn), controller.signal);
      unwatch?.();
      unwatch = undefined;
      if (!active() || controller.signal.aborted) return;
      if (!output?.trim()) throw Error("empty answer");
      this.store.write(() => {
        if (!active()) return;
        let receipt = "";
        if (decision.noResearch && draftOnly(input) && hasEffects) {
          this.actions.assess(owner, input.seq, "uncertain");
        } else if (ordinary && hasEffects) {
          const note = this.actions.assess(owner, input.seq, previousImpact);
          if (note) receipt = `\n${note}`;
        }
        let saved: import("./artifacts.ts").ArtifactVersion | undefined;
        if (decision.pending === "unrelated" && "save" in decision && decision.save) {
          if (!last.actionable) throw Error("Inactive save");
          const version = saveFromTurn(this, turn, decision.save);
          saved = version;
          receipt += `\n已另存《${version.title}》第 ${version.version} 版。`;
        }
        // A batch may contain an amended request. Respond once, to the complete ordered batch.
        if (!reminderReviewed) {
          this.inbox.resolve(owner, input.seq, "unrelated");
          this.reminders?.reviewed(input);
        }
        if (decision.memory?.length && this.memory) {
          const note = this.memory.apply(owner, input.id, decision.memory);
          if (note) receipt += `\n${note}`;
        }
        if (
          decision.interests !== undefined &&
          (!Array.isArray(decision.interests) || decision.interests.length)
        ) {
          if (
            !this.proactive ||
            decision.pending !== "unrelated" ||
            (!last.actionable && last.reason !== "recovered")
          )
            throw Error("unavailable interest control");
          const note = this.proactive.apply(
            input,
            decision.interests,
            !last.actionable,
            decision.noResearch,
          );
          if (note) receipt += `\n${note}`;
        }
        const reply = this.timeline.publish(
          owner,
          `reply:${input.id}`,
          output + receipt,
          "chat",
          input.id,
        );
        if (
          turn.memory?.length ||
          decision.memory?.length ||
          decision.interests?.some((d) => d.op === "why")
        )
          this.memory?.omitFromContext(reply);
        if (saved) linkOriginal(this.store, owner, reply.id, saved);
        if (
          last.actionable &&
          decision.pending === "unrelated" &&
          !decision.noResearch &&
          !decision.memory?.length &&
          !decision.interests?.length &&
          !decision.save
        )
          this.memory?.enqueue(input);
      });
      if (last.actionable && decision.pending === "unrelated" && !decision.noResearch) {
        if (this.options.memory?.extract) this.memory?.schedule(owner);
        else if (!decision.memory?.length && !decision.interests?.length)
          this.proactive?.observe(input);
      }
      // A normal turn can release earlier, unsent work only after a distinct judgment
      // about that work. Do not infer permission from a successful chat response.
      if (
        mailSupported &&
        this.mail &&
        hasEffects &&
        previousImpact === "unrelated" &&
        last.actionable
      ) {
        for (const step of this.actions.list(owner)) {
          if (!active() || controller.signal.aborted || this.actions.pauseReason(owner)) break;
          if (
            (step.step === "mail:body" || step.step === "mail:attachment") &&
            step.state === "ready"
          )
            await this.mail.submit(owner, step.source);
        }
      }
    } catch {
      if (!interrupted && active())
        this.store.write(() => {
          if (reminderReviewed) {
            this.timeline.publish(
              owner,
              `chat-failed:${input.id}`,
              "这次聊天回复未能完成。请稍后重新提问。",
              "status",
              input.id,
            );
            return;
          }
          this.inbox.resolve(owner, input.seq, "uncertain");
          this.timeline.publish(
            owner,
            `paused:${input.id}`,
            "暂时无法判断这条消息，相关操作已暂停。可以继续说明，或直接说“停止”。",
            "status",
            input.id,
          );
        });
    } finally {
      unwatch?.();
      clearTimeout(timer);
      if (this.running.get(owner) === controller) this.running.delete(owner);
      // Commit the hold before the scheduler can process a drain for this owner.
      if (interrupted && !this.closed) this.inbox.holdInterrupted(owner, input.seq);
    }
  }

  /** A binding-scoped read. Expired legacy pickup instructions never get replayed. */
  original(
    account: Pick<Batch, "owner" | "sender" | "bot" | "generation">,
    artifactId: string,
    version: number,
  ) {
    const b = this.inbox.binding(account.owner);
    if (
      !b ||
      b.bot !== account.bot ||
      b.sender !== account.sender ||
      b.generation !== account.generation ||
      b.blocked
    )
      throw Error("inactive binding");
    return this.artifacts.read(account.owner, artifactId, version);
  }

  /** Stop model work first. A channel can still finish its last receipt on the writer. */
  quiesce() {
    if (this.closed) return;
    this.closed = true;
    this.projectLifetime.abort();
    this.actions.quiesce();
    this.proactive?.close();
    this.reminders?.close();
    this.memory?.close();
    for (const controller of this.running.values()) controller.abort();
  }

  close() {
    this.quiesce();
    this.store.close();
  }
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(Error("cancelled"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

export { createProviderStream } from "./conversation.ts";
// This offline entry does not construct a service or open its writer.
export {
  type CapacityInputs,
  type HistoryInventory,
  inventoryHistory,
  reconcileHistory,
} from "./data-inventory.ts";
export { deviceHandler, pairDevice, personalClient } from "./device-transport.ts";
export { personalHttps } from "./https.ts";
export type { Change, Classifier, Evidence, JobFilters, Topic } from "./interests.ts";
export type {
  MailAccount,
  MailContact,
  MailDecision,
  MailEnvelope,
  MailFinal,
  MailIntent,
  MailOccurrence,
  MailOptions,
  MailResult,
  MailTrace,
  MailTurn,
  WeeklyRule,
} from "./mail.ts";
// The sender-free build provides an empty module and omits this adapter from its API.
export * from "./mail-model.ts";
export {
  type MemoryExtraction,
  type MemoryExtractor,
  type MemoryOptions,
  OwnerMemory,
} from "./memory.ts";
export type {
  ImportedMemoryOrigin,
  MemoryCopy,
  MemoryDirective,
  MemoryOrigin,
  MemoryProposal,
  MemoryQuery,
  MemorySlot,
} from "./memory-facts.ts";
export { createMemoryExtractor } from "./memory-model.ts";
export { interpretOriginals } from "./original-commands.ts";
export type { InterestDirective, ProactiveOptions } from "./proactive.ts";
export type { ProjectFrame, ProjectRoute } from "./project-device.ts";
export type { ReminderDecision, ReminderOptions } from "./reminders.ts";
export type { Continuation, Original, ResearchProvider } from "./research.ts";

// Optional public research contracts. No provider starts on import.

export {
  type AnonymousNetwork,
  type AnonymousResearchOptions,
  anonymousPublicResearch,
} from "./anonymous-research.ts";
export type {
  DiscoveryPolicy,
  ExpressionView,
  OpeningDecision,
  OpeningView,
  Opportunity,
  OpportunityView,
  VerificationView,
} from "./discovery-policy.ts";
export type { PublicQuestion } from "./interest-evidence.ts";
export type { PublicFact, PublicOriginal, SourceEvidence } from "./public-evidence.ts";
export type {
  PublicResearchProvider,
  ResearchDecision,
  ResearchReport,
  ResearchView,
} from "./public-research.ts";
