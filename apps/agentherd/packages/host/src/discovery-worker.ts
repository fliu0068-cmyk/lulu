import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Completer, Store, StoredLetter } from "@agentherd/core";
import type {
  DiscoveryChange,
  DiscoveryCheck,
  DiscoveryItem,
  DiscoveryTrigger,
  DiscoveryView,
} from "./api.ts";
import {
  admissions,
  shareStudy,
  studyOriginal,
  studySource,
  studyTopic,
  studyVersion,
} from "./discovery-academic.ts";
import { eventSource, ownerClues, publicSources, type Source } from "./discovery-context.ts";
import { DiscoveryConversation, type DiscoverySend } from "./discovery-conversation.ts";
import type { JobDemo } from "./discovery-job-demo.ts";
import { opportunitySources } from "./discovery-opportunities.ts";
import { planDiscovery } from "./discovery-planner.ts";
import { assessDiscovery } from "./discovery-policy.ts";
import type { ReadOriginal } from "./discovery-source.ts";
import { DiscoveryStore } from "./discovery-store.ts";

export function deadlinePassed(item: DiscoveryItem, now: number): boolean {
  const deadline =
    item.academic?.deadline ??
    (item.opportunity?.kind === "job" ? item.opportunity.deadline : undefined);
  return !!deadline && Date.parse(deadline) <= now;
}

function localDay(now: Date) {
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
const INTERVAL = 6 * 60 * 60_000;
const TIMEOUT = 60_000;
const JOB_IDLE = 10 * 60_000;
const JOB_WINDOW = 30 * 60_000;

interface Options {
  db: Store;
  identity: string;
  live: () => boolean;
  overBudget: () => boolean;
  quiet: () => boolean;
  complete: Completer;
  read: ReadOriginal;
  changed: () => void;
  show?: (line: import("./api.ts").PetLine) => void;
  send?: DiscoverySend;
  busy?: () => boolean;
  digestHour?: () => number;
  latest?: () => string | undefined;
  jobDemo?: JobDemo;
}

interface Run {
  controller: AbortController;
  trigger: DiscoveryTrigger;
  letter?: StoredLetter;
  study?: string;
  source?: Source;
  rechecking?: string;
  canInvite?: () => boolean;
}

export const offlineDiscovery = (): DiscoveryView => ({
  session: "",
  enabled: false,
  running: false,
  paused: [],
  items: [],
});

/** No Herder queue, channel, task executor or registry of write tools. */
export class DiscoveryWorker {
  private readonly opts: Options;
  private readonly session = randomUUID();
  private readonly journal: DiscoveryStore;
  private timer?: NodeJS.Timeout;
  private active?: Run;
  private pending?: StoredLetter;
  // One short-lived chance in this demo session. Never persist or replay it.
  private waitingJob?: {
    item: DiscoveryItem;
    invitation: string;
    current: () => boolean;
    until: number;
  };
  // Bounded by the profile limit. Keep one pending check per shared record.
  private readonly pendingStudies = new Set<string>();
  private stopped = false;
  private digest?: AbortController;
  readonly conversation: DiscoveryConversation;

  constructor(opts: Options) {
    this.opts = opts;
    this.journal = new DiscoveryStore(opts.db, opts.identity);
    this.conversation = new DiscoveryConversation(this.journal, {
      live: () => this.live(),
      quiet: opts.quiet,
      busy: () => opts.busy?.() ?? false,
      send: opts.send,
      demoTurn:
        opts.jobDemo && !opts.send && opts.show
          ? () => opts.db.herderTurns(1)[0]?.id ?? 0
          : undefined,
      changed: opts.changed,
      show: (line) => opts.show?.(line),
      latest: () => [opts.db.herderTurns(1)[0]?.at ?? "", opts.latest?.() ?? ""].sort().at(-1),
      safe: (text) =>
        text.length <= 320 &&
        opts.db.memory.redact(text) === text &&
        !/[\p{Cc}\p{Cf}]|https?:|@|\/Users\/|\/home\/|-----BEGIN|«redacted»|1[3-9]\d{9}/iu.test(
          text,
        ),
      valid: (item, delivering) => this.valid(item, delivering),
      act: (item, action, correction) => {
        if (action === "stop")
          this.change(this.session, { kind: "pause", topic: item.topic, paused: true });
        else {
          this.journal.save({
            items: this.journal.state.items.map((i) =>
              i === item ? { ...i, resolved: true, correction } : i,
            ),
          });
        }
      },
    });
    this.schedule();
  }

  private live(): boolean {
    return !this.stopped && this.opts.live();
  }

  view(): DiscoveryView {
    if (!this.live()) return offlineDiscovery();
    const source = this.active?.source;
    const { posts: _posts, sequence: _sequence, digestDay: _day, ...visible } = this.journal.state;
    const view: DiscoveryView = structuredClone({
      ...visible,
      paired: !!this.opts.send,
      reviewingDigest: !!this.digest,
      session: this.session,
      running: !!this.active,
      current: source && { topic: source.topic, source: source.source },
    });
    for (const item of view.items) {
      if (item.status === "verified" && deadlinePassed(item, Date.now())) {
        item.status = "expired";
        item.decision = "noted";
        item.reason = "原文中的时间已过，请以更新的通知为准。";
      }
    }
    if (view.enabled && view.items.length) {
      // Show the still-current evidence locally. Never copy the conversation into the journal.
      const clues = ownerClues(this.opts.db, this.journal.since, Date.now());
      for (const item of view.items) {
        for (const ref of item.basis) {
          const clue = clues.find((c) => c.ref === ref.ref && c.at === ref.at);
          if (clue) ref.excerpt = clue.text.slice(0, 120);
          const study = view.studies?.find((s) => studyTopic(s.id) === item.topic);
          if (study && ref.ref === `relation:${study.id}`) ref.excerpt = study.relation;
          if (study?.notice && ref.ref === `notice:${studyVersion(study)}`)
            ref.excerpt = study.notice.text.slice(0, 120);
        }
      }
    }
    return view;
  }

  private context() {
    return createHash("sha256")
      .update(JSON.stringify(ownerClues(this.opts.db, this.journal.since, Date.now())))
      .digest("hex");
  }

  private sourceFor(item: DiscoveryItem): Source | undefined {
    const letterId = item.eligibility?.letterId;
    if (letterId !== undefined) {
      const letter = this.opts.db.mailbox.letter(letterId);
      const source = letter && eventSource(this.opts.db, letter, this.journal.since);
      return source?.topic === item.topic && source.url === item.url ? source : undefined;
    }
    if (item.topic.startsWith("study:")) {
      const study = this.journal.state.studies?.find((s) => studyTopic(s.id) === item.topic);
      return study && studyVersion(study) === item.version ? studySource(study) : undefined;
    }
    return [...publicSources, ...opportunitySources, ...admissions].find(
      (s) => s.topic === item.topic && s.source === item.source,
    );
  }

  private valid(item: DiscoveryItem, delivering: boolean) {
    return (
      this.live() &&
      this.journal.state.enabled &&
      this.journal.item(item.id) === item &&
      item.status === "verified" &&
      item.decision !== "noted" &&
      !item.resolved &&
      !this.journal.paused(item.topic) &&
      !deadlinePassed(item, Date.now()) &&
      !!this.sourceFor(item) &&
      (!delivering ||
        (!!item.eligibility &&
          item.eligibility.until > Date.now() &&
          item.eligibility.context === this.context()))
    );
  }
  private cancelDigest() {
    this.digest?.abort();
    this.digest = undefined;
  }
  private reviewDigest(manual: boolean) {
    const state = this.journal.state;
    if (
      !this.live() ||
      this.digest ||
      this.active ||
      !state.enabled ||
      state.conversation !== true ||
      this.opts.quiet() ||
      this.opts.busy?.()
    )
      return;
    const now = new Date(),
      day = localDay(now);
    if (!manual && (state.digestDay === day || now.getHours() < (this.opts.digestHour?.() ?? 8)))
      return;
    const pending = state.items
      .filter(
        (i) =>
          i.decision === "digest" &&
          !i.messageId &&
          (manual || (i.eligibility?.day ?? day) < day) &&
          this.valid(i, true),
      )
      .slice(0, 4);
    if (!pending.length) return;
    const controller = new AbortController();
    this.digest = controller;
    this.opts.changed();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT)]);
    const review = async () => {
      const checked: DiscoveryItem[] = [];
      for (const item of pending) {
        if (signal.aborted || !this.live()) return;
        if (!this.valid(item, true)) continue;
        const source = this.sourceFor(item);
        if (!source) continue;
        const original =
          source.kind === "study"
            ? studyOriginal(this.journal.state.studies?.find((s) => s.id === source.resource))
            : await this.opts
                .read({ ...source, saved: { id: item.id, url: item.url } }, signal)
                .catch(() => "unavailable" as const);
        if (signal.aborted || !this.live()) return;
        if (!this.valid(item, true)) continue;
        if (
          typeof original === "object" &&
          !original.expired &&
          original.id === item.id &&
          original.version === item.version &&
          original.url === item.url
        )
          checked.push(item);
        else {
          const expired =
            original === "expired" ||
            (typeof original === "object" && original.id === item.id && original.expired);
          this.journal.save({
            items: this.journal.state.items.map((i) =>
              i === item
                ? { ...i, status: expired ? "expired" : "unavailable", decision: "noted" }
                : i,
            ),
          });
        }
      }
      if (signal.aborted || !this.live()) return;
      const published = this.conversation.publish(checked, "digest");
      // A check or incoming approval can displace a pending digest. Retry
      // at the next idle tick unless a post actually committed.
      if (published && !manual) this.journal.save({ digestDay: day });
    };
    void review()
      .catch(() => {})
      .finally(() => {
        if (this.digest === controller) {
          this.digest = undefined;
          this.opts.changed();
        }
      });
  }

  private schedule() {
    clearInterval(this.timer);
    if (!this.journal.state.enabled || this.stopped) return;
    const tick = () => {
      try {
        const next = Date.parse(this.journal.state.nextAt ?? "");
        if (!(next > Date.now())) this.start("due");
        else {
          this.offerIdleJob();
          this.reviewDigest(false);
        }
      } catch {
        this.stop();
        this.opts.changed();
      }
    };
    this.timer = setInterval(tick, 60_000);
    this.timer.unref();
    queueMicrotask(tick);
  }

  private cancel() {
    const previous = this.active;
    this.active = undefined;
    previous?.controller.abort();
  }

  stop() {
    this.stopped = true;
    this.waitingJob = undefined;
    this.cancelDigest();
    this.pending = undefined;
    this.pendingStudies.clear();
    clearInterval(this.timer);
    this.cancel();
  }

  change(session: string, action: DiscoveryChange): DiscoveryView {
    if (!this.live() || session !== this.session) throw Error("请刷新当前档案。");
    const { state } = this.journal;
    switch (action.kind) {
      case "conversation":
      case "weixin": {
        if (
          !state.enabled ||
          typeof action.enabled !== "boolean" ||
          (action.kind === "weixin" && (!this.opts.send || state.conversation !== true))
        )
          throw Error("请先确认当前档案和提醒方式。");
        this.conversation.invalidate();
        if (action.kind === "conversation") {
          this.waitingJob = undefined;
          this.cancelDigest();
          this.journal.save({ conversation: action.enabled, weixin: false });
        } else this.journal.save({ weixin: action.enabled });
        break;
      }
      case "digest":
        this.waitingJob = undefined;
        this.reviewDigest(true);
        return this.view();
      case "enable": {
        if (typeof action.enabled !== "boolean") throw Error("开关无效。");
        if (action.enabled === state.enabled) break;
        this.conversation.invalidate();
        this.journal.save({
          enabled: action.enabled,
          conversation: false,
          weixin: false,
          nextAt: action.enabled ? new Date(Date.now() + INTERVAL).toISOString() : undefined,
        });
        if (!action.enabled) {
          this.waitingJob = undefined;
          this.cancelDigest();
          this.pending = undefined;
          this.pendingStudies.clear();
          this.cancel();
        }
        this.schedule();
        break;
      }
      case "shareStudy": {
        if (!state.enabled) throw Error("请先开启主动发现。");
        const studies = state.studies ?? [];
        const record = shareStudy(this.opts.db, studies, action);
        const previous = studies.find((s) => s.id === record.id);
        const topic = studyTopic(record.id);
        const changed = previous?.revision !== record.revision;
        const refresh = changed && action.entry.kind !== "forward";
        this.journal.save({
          studies: [record, ...studies.filter((s) => s.id !== record.id)],
          items: state.items.map((item) => {
            if (!refresh || item.topic !== topic) return item;
            // Invalidate controls from both the old result and the interim view.
            const history = {
              ...item,
              version: randomUUID(),
              messageId: null,
              delivery: undefined,
            };
            if (record.receipt) return { ...history, resolved: true, decision: "noted" as const };
            return {
              ...history,
              status: "unavailable" as const,
              decision: "noted" as const,
              resolved: action.entry.kind === "notice" ? false : item.resolved,
            };
          }),
        });
        if (!refresh) break;
        if (this.active?.study === record.id || this.active?.source?.topic === topic) this.cancel();
        if (record.receipt) this.pendingStudies.delete(record.id);
        if (!record.receipt && !this.journal.paused(topic)) {
          if (this.active) this.pendingStudies.add(record.id);
          else this.start("study", undefined, record.id);
        }
        if (!this.active) this.drain();
        break;
      }
      case "removeStudy": {
        const record = state.studies?.find((s) => s.id === action.id);
        if (!record || record.revision !== action.revision) throw Error("资料已经更新，请刷新。");
        const topic = studyTopic(record.id);
        this.pendingStudies.delete(record.id);
        // A manual planner might still be using this record's short excerpt.
        const cancel =
          this.active &&
          (this.active.study === record.id ||
            this.active.source?.topic === topic ||
            !this.active.source);
        this.journal.save({
          studies: state.studies?.filter((s) => s.id !== record.id),
          posts: state.posts?.filter((p) => !p.refs.some((ref) => ref.id === topic)),
          paused: state.paused.filter((p) => p.topic !== topic),
          items: state.items.filter((item) => item.topic !== topic),
          last:
            state.last?.source ===
            (record.category === "advisor" ? "导师通知 · " : "课业 · ") + record.title
              ? undefined
              : state.last,
        });
        if (cancel) {
          this.cancel();
          this.drain();
        }
        break;
      }
      case "check":
        this.start("manual");
        return this.view();
      case "pause": {
        const { topic, paused } = action;
        const source =
          this.active?.source?.topic === topic
            ? this.active.source
            : state.items.find((i) => i.topic === topic);
        if (typeof paused !== "boolean" || (paused && !source)) throw Error("请刷新来源。");
        if (paused && this.waitingJob?.item.topic === topic) this.waitingJob = undefined;
        const next = state.paused.filter((p) => p.topic !== topic);
        if (paused && source) next.push({ topic, source: source.source });
        this.journal.save({ paused: next });
        if (paused && this.active?.source?.topic === topic) {
          this.cancel();
          this.drain();
        }
        break;
      }
      case "resolve": {
        const item = this.journal.item(action.id);
        if (!item || item.version !== action.version || typeof action.resolved !== "boolean")
          throw Error("请刷新事项。");
        if (
          !action.resolved &&
          state.studies?.some((s) => studyTopic(s.id) === item.topic && s.receipt)
        )
          throw Error("已确认回执，请在有新要求时补充通知。");
        this.journal.save({
          items: state.items.map((i) =>
            i === item
              ? {
                  ...i,
                  resolved: action.resolved,
                  correction: action.resolved ? i.correction : undefined,
                }
              : i,
          ),
        });
        break;
      }
      default:
        throw Error("未知操作。");
    }
    this.opts.changed();
    return this.view();
  }

  /** Mailbox calls this only for newly kept records, never the initial baseline.
   * Coalesce a burst to the newest eligible letter and leave delivery alone. */
  letters(fresh: readonly StoredLetter[]) {
    if (!this.journal.state.enabled || !this.live()) return;
    for (const letter of fresh) {
      const source = eventSource(this.opts.db, letter, this.journal.since);
      if (!source || this.journal.paused(source.topic)) continue;
      if (this.active) {
        if (letter.id !== this.active.letter?.id) this.pending = letter;
      } else this.start("mailbox", letter);
      return;
    }
  }

  private start(trigger: DiscoveryTrigger, letter?: StoredLetter, study?: string) {
    if (!this.journal.state.enabled || this.active || !this.live()) return;
    this.waitingJob = undefined;
    this.cancelDigest();
    if (trigger === "due")
      this.journal.save({ nextAt: new Date(Date.now() + INTERVAL).toISOString() });
    const run: Run = { controller: new AbortController(), trigger, letter, study };
    if (trigger === "due" && this.opts.jobDemo && this.opts.db.herderTurns(1)[0]?.role === "herder")
      run.canInvite = this.conversation.invitationWindow();
    this.active = run;
    this.opts.changed();
    const timer = setTimeout(() => {
      if (this.active !== run) return;
      run.controller.abort();
      this.finish(run, "timeout");
    }, TIMEOUT);
    timer.unref();
    run.controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    void this.check(run)
      .catch(() => {
        if (this.active === run) this.finish(run, this.opts.overBudget() ? "budget" : "model");
      })
      .finally(() => clearTimeout(timer));
  }

  private finish(
    run: Run,
    outcome: DiscoveryCheck["outcome"],
    item?: DiscoveryItem,
    invitation?: string,
  ) {
    if (this.active !== run) return;
    this.active = undefined;
    if (!this.live() || !this.journal.state.enabled) return;
    const source = run.source;
    // A failed reassessment cannot refresh the old claim. Keep the last
    // verified excerpt and time as history, without its recommendation.
    if (!item && run.rechecking && outcome !== "stale") {
      const previous = this.journal.item(run.rechecking);
      if (previous && !previous.resolved)
        item = { ...previous, status: "unavailable", decision: "noted" };
    }
    this.journal.finish(
      {
        trigger: run.trigger,
        at: new Date().toISOString(),
        outcome,
        source: source?.source,
        url: item?.url ?? source?.url,
      },
      item,
    );
    try {
      if (item && item.decision === "now" && outcome === "verified")
        this.conversation.publish([item]);
      else if (item && invitation && outcome === "verified" && run.canInvite) {
        this.waitingJob = {
          item,
          invitation,
          current: run.canInvite,
          until: Date.now() + JOB_WINDOW,
        };
        this.offerIdleJob();
      }
    } finally {
      this.opts.changed();
      this.drain();
    }
  }

  /** The scheduler can verify an opening during a chat. Only a completed
   * exchange may wait for silence. A new turn, a busy signal or lost
   * consent retires the opportunity instead of postponing it again. */
  private offerIdleJob() {
    const job = this.waitingJob;
    if (!job) return;
    this.waitingJob = undefined;
    const now = Date.now();
    if (
      now >= job.until ||
      !job.current() ||
      !this.conversation.active() ||
      this.opts.busy?.() ||
      this.opts.quiet() ||
      !this.valid(job.item, true) ||
      job.item.messageId
    )
      return;
    const draft = this.opts.jobDemo?.draft?.();
    const last = Math.max(
      Date.parse(this.opts.db.herderTurns(1)[0]?.at ?? ""),
      Date.parse(this.opts.latest?.() ?? "") || 0,
      Date.parse(this.journal.state.posts?.at(-1)?.at ?? "") || 0,
      draft?.at ?? 0,
    );
    if (draft?.active || !(now - last >= JOB_IDLE)) {
      this.waitingJob = job;
      return;
    }
    try {
      this.conversation.publish([job.item], { invitation: job.invitation });
    } catch {
      // A failed optional post must not stop the timer. The journal alone
      // decides whether the item still belongs in a digest. Never retry it.
      this.opts.changed();
    }
  }

  private drain() {
    for (const id of this.pendingStudies) {
      this.pendingStudies.delete(id);
      this.start("study", undefined, id);
      return;
    }
    const pending = this.pending;
    this.pending = undefined;
    if (pending) this.letters([pending]);
  }

  private async check(run: Run) {
    const { db, complete, overBudget } = this.opts;
    const { signal } = run.controller;
    const { since } = this.journal;
    // Mailbox IDs are delivered once. A status change can only be noticed
    // later by going back to the still-authorized original.
    const sources: Source[] =
      run.letter || run.study ? [] : publicSources.filter((s) => !this.journal.paused(s.topic));
    for (const letter of run.study ? [] : run.letter ? [run.letter] : db.mailbox.letters(40)) {
      const source = eventSource(db, letter, since);
      if (!source || this.journal.paused(source.topic)) continue;
      if (this.journal.state.items.some((i) => i.url === source.url && i.resolved)) continue;
      sources.push(source);
      if (sources.length >= 16) break;
    }
    if (!run.letter && !run.study)
      sources.push(
        ...[...opportunitySources, ...admissions].filter((s) => !this.journal.paused(s.topic)),
      );
    if (!run.letter)
      for (const study of this.journal.state.studies ?? []) {
        if (run.study && study.id !== run.study) continue;
        const source = studySource(study);
        if (
          source &&
          !this.journal.paused(source.topic) &&
          !this.journal.item(source.topic)?.resolved
        )
          sources.push(source);
      }
    const latestOwner = () => db.herderTurns(48).findLast((t) => t.role === "owner")?.id;
    const ownerAtStart = latestOwner();
    const clues = ownerClues(db, since, Date.now());
    if (!sources.length) return this.finish(run, "empty");
    const ask: Completer = async (system, data, signal) => {
      signal.throwIfAborted();
      if (overBudget()) throw Error("budget");
      const raw = await complete(system, data, signal);
      signal.throwIfAborted();
      if (db.memory.redact(raw) !== raw) throw Error("redacted");
      return raw;
    };
    const plan = await planDiscovery(ask, clues, sources, Date.now(), signal);
    if (!plan) return this.finish(run, "empty");
    const { source } = plan;
    const study = () => this.journal.state.studies?.find((s) => s.id === source.resource);
    const authorized = () => {
      if (source.kind === "study") {
        const shared = study();
        return (
          !!shared && studyVersion(shared) === source.revision && !!shared.notice && !shared.receipt
        );
      }
      if (source.letterId === undefined) return true;
      const letter = db.mailbox.letter(source.letterId);
      return !!letter && JSON.stringify(eventSource(db, letter, since)) === JSON.stringify(source);
    };
    const current = () =>
      this.active === run &&
      this.live() &&
      this.journal.state.enabled &&
      Date.now() < plan.validUntil &&
      !this.journal.paused(source.topic) &&
      latestOwner() === ownerAtStart &&
      authorized() &&
      JSON.stringify(ownerClues(db, since, Date.now())) === JSON.stringify(clues);
    if (!current()) return this.finish(run, "stale");
    run.source = source;
    this.opts.changed();
    const skip = new Set(this.journal.state.items.filter((i) => i.resolved).map((i) => i.id));
    const original =
      source.kind === "study"
        ? studyOriginal(study())
        : await (source.kind
            ? this.opts.read(source, signal, skip, (id) => {
                // A failed detail read (including a timeout) invalidates just this record.
                run.rechecking = this.journal.item(id)?.id;
              })
            : this.opts.read(source, signal)
          ).catch(() => "unavailable" as const);
    if (!current()) return this.finish(run, "stale");
    if (original === "empty") return this.finish(run, "empty");
    if (typeof original === "string") {
      // A missing "latest" endpoint cannot prove a particular release was withdrawn.
      const previous = source.url
        ? this.journal.state.items.find((i) => i.url === source.url && !i.resolved)
        : undefined;
      return this.finish(
        run,
        original,
        previous && { ...previous, status: original, decision: "noted" },
      );
    }
    const prior = this.journal.item(original.id);
    if (prior?.resolved) return this.finish(run, "stale");
    const checkedAt = new Date().toISOString();
    const basis = plan.basis.map(({ ref, at, role }) => ({ ref, at, role }));
    const contextVersion =
      original.opportunity || original.academic
        ? createHash("sha256").update(JSON.stringify(clues)).digest("hex")
        : undefined;
    if (
      prior?.version === original.version &&
      prior.contextVersion === contextVersion &&
      prior.question === plan.question &&
      isDeepStrictEqual(prior.basis, basis) &&
      !deadlinePassed(prior, Date.now()) &&
      prior.status !== "unavailable" &&
      (prior.status !== "expired" || original.expired)
    )
      return this.finish(run, "unchanged", {
        ...prior,
        checkedAt,
        eligibility:
          prior.eligibility && prior.eligibility.context === this.context()
            ? { ...prior.eligibility, until: plan.validUntil }
            : prior.eligibility,
      });
    run.rechecking = prior?.id;
    const result = await assessDiscovery(
      ask,
      plan,
      original,
      Date.now(),
      signal,
      clues,
      run.trigger === "due" && !this.opts.send ? this.opts.jobDemo : undefined,
    );
    if (!current() || this.journal.item(original.id)?.resolved) return this.finish(run, "stale");
    if (!result)
      return this.finish(run, original.opportunity || original.academic ? "empty" : "unavailable");
    const { invitation, ...assessment } = result;
    if (assessment.decision === "now" && (this.opts.quiet() || this.opts.busy?.()))
      assessment.decision = "digest";
    const sameVersion = prior?.version === original.version;
    const eligibility = {
      context: this.context(),
      until: plan.validUntil,
      day: localDay(new Date()),
      letterId: source.letterId,
    };
    this.finish(
      run,
      assessment.status,
      {
        ...assessment,
        contextVersion,
        id: original.id,
        topic: source.topic,
        source: source.source,
        url: original.url,
        version: original.version,
        checkedAt,
        question: plan.question,
        basis,
        resolved: false,
        eligibility,
        messageId: sameVersion
          ? prior.messageId
          : this.conversation.priorInvitation(original.id, original.version),
        delivery: sameVersion ? prior.delivery : undefined,
      },
      sameVersion ? undefined : invitation,
    );
  }
}
