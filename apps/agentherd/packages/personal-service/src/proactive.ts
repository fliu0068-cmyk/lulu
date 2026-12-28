import { Discovery } from "./discovery.ts";
import type { DiscoveryPolicy } from "./discovery-policy.ts";
import { type Account, matches, receiveContinuityMs } from "./inbox.ts";
import type { Change, Classifier, Evidence } from "./interest-evidence.ts";
import { heldInterestTarget, settleHeldInterest } from "./interest-holds.ts";
import { Interests } from "./interests.ts";
import { minute } from "./presence.ts";
import type { PublicResearchProvider } from "./public-research.ts";
import { Research, type ResearchProvider } from "./research.ts";
import type { PersonalStore } from "./store.ts";
import type { Timeline } from "./timeline.ts";
import type { Message } from "./types.ts";

export interface ProactiveOptions {
  zone: string;
  /** Existing job-only scheduler. Optional when the new policy is supplied. */
  provider?: ResearchProvider;
  /** Opt in to reviewed watches, public evidence and unfinished owner statements. */
  discovery?: DiscoveryPolicy;
  /** A watch can use this explicitly. Scheduled use also requires the discovery policy. */
  investigation?: PublicResearchProvider;
  /** An explicit reachability gate for the injected providers. Unknown means offline. */
  available: (owner: string) => boolean;
  /** No tools. Explicit mandates and later corrections belong to the foreground turn. */
  classify?: Classifier;
}

export type InterestDirective =
  | { op: "watch"; evidence: Evidence & { kind: "watch" } }
  | { op: "why"; topic: string }
  | {
      op: "change";
      topic: string;
      expectedVersion?: number;
      matter?: string;
      span: readonly [number, number];
      changes: readonly Change[];
    };

type Job = { abort: AbortController; done: Promise<void> };
type Wake = (message: Readonly<Message>) => Promise<void>;

export class Proactive {
  readonly interests: Interests;
  readonly research: Research;
  private readonly discovery?: Discovery;
  private readonly store: PersonalStore;
  private readonly options: ProactiveOptions;
  private readonly observers = new Map<string, Job>();
  private readonly shutdown = new AbortController();
  private readonly cycles = new Map<string, AbortController>();
  private readonly reviews = new Map<string, AbortController>();
  private readonly justPublished = new Map<string, { id: string; at: number }>();
  private readonly timers = new Map<string, () => void>();
  private readonly unsubscribe: () => void;
  private closed = false;
  private readonly account?: Readonly<Account>;
  private expiry?: ReturnType<typeof setTimeout>;
  private readonly admitted = new Set<AbortController>();

  constructor(
    store: PersonalStore,
    timeline: Timeline,
    options: ProactiveOptions,
    account?: Readonly<Account>,
  ) {
    this.account = account;
    this.store = store;
    this.options = options;
    this.interests = new Interests(store, timeline, options.zone);
    // Recheck availability between search, read, decision and the final source check.
    const offline = async (): Promise<never> => {
      throw Error("Legacy research unavailable");
    };
    this.research = new Research(
      this.interests,
      options.provider ?? {
        search: offline,
        read: offline,
        decide: offline,
      },
      undefined,
      account
        ? {
            available: (owner) => this.online(owner),
            track: (owner, controller) => {
              this.admitted.add(controller);
              return () => {
                this.admitted.delete(controller);
                this.disarmIfIdle(owner);
              };
            },
          }
        : undefined,
    );
    if (options.discovery)
      this.discovery = new Discovery(this.research, options.discovery, options.investigation);
    this.unsubscribe = store.subscribe((owner) => {
      if (!this.working(owner)) return;
      const head = store.head(owner);
      if (
        this.research.presence.pending(owner) ||
        head.latest <= head.stopped ||
        (this.account && !this.online(owner))
      )
        this.interrupt(owner);
    });
  }

  private working(owner: string) {
    return (
      this.cycles.has(owner) ||
      this.observers.has(owner) ||
      this.reviews.has(owner) ||
      (this.account?.owner === owner && this.admitted.size > 0)
    );
  }

  private disarmIfIdle(owner: string) {
    if (!this.expiry || this.working(owner)) return;
    clearTimeout(this.expiry);
    this.expiry = undefined;
  }

  private interrupt(owner: string) {
    if (this.account?.owner === owner) for (const controller of this.admitted) controller.abort();
    this.cycles.get(owner)?.abort();
    this.reviews.get(owner)?.abort();
    this.observers.get(owner)?.abort.abort();
  }

  private continuous(owner: string) {
    if (!this.account) return true;
    const binding = this.store.binding(owner);
    if (!binding || !matches(binding, this.account) || binding.recovering || binding.blocked)
      return false;
    const age = this.store.now() - binding.checked;
    if (!Number.isSafeInteger(age) || age < 0 || age > receiveContinuityMs) return false;
    // A hung poll emits no store change. Abort pending providers at expiry, or
    // renew against the last committed drain if polling continued meanwhile.
    if (!this.expiry && this.working(owner)) {
      this.expiry = setTimeout(
        () => {
          this.expiry = undefined;
          if (!this.closed && this.working(owner) && !this.online(owner)) this.interrupt(owner);
        },
        receiveContinuityMs - age + 1,
      ).unref();
    }
    return true;
  }

  private online(owner: string) {
    try {
      return !this.closed && this.options.available(owner) === true && this.continuous(owner);
    } catch {
      return false;
    }
  }

  /** Apply only within the transaction resolving this admitted owner input. */
  apply(
    input: Message,
    directives: readonly InterestDirective[],
    narrowOnly = false,
    offline = false,
  ) {
    if (!Array.isArray(directives) || directives.length > 12)
      throw Error("invalid interest decisions");
    const { owner, id } = input;
    const receipts: string[] = [];
    for (const d of directives) {
      if (narrowOnly && (d.op === "watch" || d.op === "why")) continue;
      if (offline && d.op === "watch") continue;
      if (d.op === "watch" && d.evidence.kind === "watch") {
        const topic = this.interests.record(owner, id, d.evidence);
        if (!topic) throw Error("invalid watch");
        settleHeldInterest(this.interests.timeline, input, d);
        receipts.push(`已关注「${topic.topic}」，截止 ${this.interests.date(topic.until)}。`);
        continue;
      }
      if (d.op !== "why" && d.op !== "change") throw Error("invalid interest decision");
      const current = this.interests.get(owner, d.topic);
      if (!current) throw Error("unknown topic");
      if (d.op === "why") {
        const evidence = this.interests.support(owner, d.topic).at(-1);
        const original = evidence && this.interests.timeline.get(owner, evidence.source);
        receipts.push(
          evidence && original
            ? "关注「" +
                d.topic +
                "」的依据是你在 " +
                evidence.localDay +
                " 说的「" +
                original.text.slice(evidence.start, evidence.end) +
                "」。"
            : "没有仍可核对的本人原话。",
        );
        continue;
      }
      if (!Array.isArray(d.changes) || !d.changes.length || !Array.isArray(d.span))
        throw Error("missing interest changes or source span");
      if (
        (d.expectedVersion !== undefined && current.version !== d.expectedVersion) ||
        (d.matter !== undefined && !this.interests.hasMatter(owner, d.topic, d.matter))
      )
        throw Error("stale interest target");
      const changes = offline ? d.changes.filter((c: Change) => c.kind !== "resume") : d.changes;
      if (!changes.length) continue;
      if (narrowOnly) {
        // An earlier or recovered turn can restrict a topic in this transaction. It
        // never becomes a source for extraction, a renewed watch or an external action.
        const limited = this.store.db
          .prepare(`UPDATE personal_inbox
          SET actionable=0,reason='interest restriction' WHERE owner=? AND seq=? AND status='resolved'
          AND (actionable=1 OR reason IN ('recovered','interest restriction'))`)
          .run(owner, input.seq);
        if (limited.changes !== 1) throw Error("untrusted interest control");
      }
      // A successful forget removes the evidence used to identify this topic.
      const target = narrowOnly ? undefined : heldInterestTarget(this.store.db, owner, d.topic);
      const updated = this.interests.change(owner, id, d.topic, changes, d.span);
      if (
        !updated &&
        (changes.length !== 1 || changes[0].kind !== "forget" || this.interests.get(owner, d.topic))
      )
        throw Error("unresolved interest control");
      if (target) settleHeldInterest(this.interests.timeline, input, { ...d, changes }, target);
      if (!updated) {
        receipts.push("已忘掉这项兴趣和派生记录。原对话、已有备份和外部副本仍保留。");
        continue;
      }
      const changed = changes.map((c: Change) => {
        switch (c.kind) {
          case "clarify":
            return "已暂停相关操作。你指的是哪一项？";
          case "stop":
            return "已停止";
          case "pause":
            return "已暂停";
          case "quiet":
            return "今天不再提醒";
          case "resume":
            return "已恢复";
          case "exclude":
            return `已排除${"employer" in c ? c.employer : c.item}`;
          case "resolve":
            return "此项已处理";
          default:
            throw Error("invalid change");
        }
      });
      receipts.push(`「${updated.topic}」${changed.join("，")}。`);
    }
    return receipts.join("\n");
  }

  /** A separate, bounded job. Never wait for extraction to finish a conversation turn. */
  observe(input: Message) {
    const { owner, id } = input;
    const classify = this.options.classify;
    if (!classify || !this.online(owner) || this.store.head(owner).latest !== input.seq) return;
    this.observers.get(owner)?.abort.abort();
    const abort = new AbortController();
    const done = this.interests
      .extract(
        owner,
        id,
        async (m, signal) => {
          const results = await classify(m, signal);
          if (!Array.isArray(results) || results.length > 12 || !this.online(owner)) return [];
          // The legacy classifier has no independent policy for new public questions.
          return results.filter((item) => item?.kind !== "watch" && item?.question === undefined);
        },
        abort.signal,
      )
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (this.observers.get(owner)?.abort === abort) this.observers.delete(owner);
        this.disarmIfIdle(owner);
      });
    this.observers.set(owner, { abort, done });
    if (!this.continuous(owner)) abort.abort();
  }

  async settled(owner: string) {
    while (this.observers.has(owner)) await this.observers.get(owner)?.done;
  }

  eligible = (m: Message) => {
    const choice = this.discovery?.eligible(m) ?? this.research.eligible(m);
    return choice === "send" && !this.online(m.owner) ? "later" : choice;
  };

  /** Only the first, immediate flush may reuse the publication check. A missing context,
   * lost connection, restart or later flush requires another independent original read. */
  beginDelivery(owner: string) {
    const fresh = this.justPublished.get(owner);
    this.justPublished.delete(owner);
    return async (message: Message) => {
      if (message.owner !== owner || !this.online(owner)) return "later" as const;
      if (fresh?.id === message.id && fresh.at === this.store.now()) return this.eligible(message);
      const controller = new AbortController();
      this.reviews.set(owner, controller);
      try {
        const options = { signal: controller.signal, available: () => this.online(owner) };
        if (this.discovery?.eligible(message))
          return (await this.discovery.recheck(message, options)) ?? "skip";
        return await this.research.recheck(message, options);
      } finally {
        this.reviews.delete(owner);
        this.disarmIfIdle(owner);
      }
    };
  }

  /** No scheduler, posting, mail, or delivery authority crosses this boundary. */
  async investigate(
    owner: string,
    topic: string,
    options: { signal?: AbortSignal; offline?: boolean } = {},
  ) {
    const provider = this.options.investigation;
    if (!provider || options.offline || !this.online(owner)) return;
    const signal = options.signal
      ? AbortSignal.any([this.shutdown.signal, options.signal])
      : this.shutdown.signal;
    return this.research.investigate(owner, topic, provider, {
      signal,
      available: () => this.online(owner),
    });
  }

  /** One scheduler per owner. Both policies share the ordinary daily opening slot. */
  async cycle(owner: string, external?: AbortSignal): Promise<Message | undefined> {
    if (
      external?.aborted ||
      !this.online(owner) ||
      this.cycles.has(owner) ||
      this.observers.has(owner) ||
      this.research.presence.pending(owner)
    )
      return;
    const abort = new AbortController();
    const signal = external ? AbortSignal.any([external, abort.signal]) : abort.signal;
    this.cycles.set(owner, abort);
    try {
      const opts = { signal, available: () => this.online(owner) };
      if (this.discovery) {
        const message = await this.discovery.cycle(owner, opts);
        if (message && !this.closed)
          this.justPublished.set(owner, { id: message.id, at: message.at });
        return message;
      }
      if (!this.options.provider) return;
      const candidate = this.research.waiting(owner) ?? (await this.research.tick(owner, opts));
      if (signal.aborted || !this.online(owner)) return;
      if (candidate) {
        const published = await this.research.publish(owner, candidate.id, opts);
        if (published && !this.closed)
          this.justPublished.set(owner, { id: published.id, at: published.at });
        return published;
      }
      return await this.research.continueNext(owner, opts);
    } finally {
      this.cycles.delete(owner);
      this.disarmIfIdle(owner);
    }
  }

  /** Explicit lifecycle. Importing the module, pairing and opening the database start no timer. */
  start(owner: string, wake?: Wake) {
    if (this.closed || this.timers.has(owner)) throw Error("schedule unavailable");
    this.store.head(owner);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const message = await this.cycle(owner, controller.signal);
        if (message && !controller.signal.aborted) await wake?.(Object.freeze(message));
      } catch {
        // A transport outage must not stop future ticks or regenerate an already published message.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(tick, minute).unref();
      }
    };
    const stop = () => {
      if (controller.signal.aborted) return;
      controller.abort();
      clearTimeout(timer);
      this.timers.delete(owner);
    };
    this.timers.set(owner, stop);
    timer = setTimeout(tick, 0).unref();
    return stop;
  }

  close() {
    this.closed = true;
    this.shutdown.abort();
    clearTimeout(this.expiry);
    for (const controller of this.admitted) controller.abort();
    this.unsubscribe();
    for (const stop of this.timers.values()) stop();
    for (const job of this.observers.values()) job.abort.abort();
    for (const work of this.cycles.values()) work.abort();
    for (const work of this.reviews.values()) work.abort();
    this.justPublished.clear();
  }
}
