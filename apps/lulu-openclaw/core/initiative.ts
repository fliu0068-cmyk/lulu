import { Ledger, type Work } from "./ledger.ts";
import type { ResearchCycleResult, ResearchBook } from "./research/index.ts";
import type { OpeningBook, OpeningCompareResult } from "./openings/index.ts";
import { digest, original, policy, safeText, time } from "./policy.ts";
import type {
  Change, CycleResult, Host, InitiativeOptions, Opening, Original, Persona, Receipt, Turn, View,
} from "./types.ts";

// Same cancellation boundary as personal-service/src/bounded.ts. A provider
// that ignores abort must not keep a cycle alive or resume a stale decision.
async function bounded<T>(signal: AbortSignal, request: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let stop: () => void = () => {};
  const interrupted = new Promise<never>((_, reject) => {
    stop = () => reject(Error("Initiative cycle interrupted"));
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    const result = await Promise.race([request(), interrupted]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

function matches(before: Original, after: Original | null): after is Original {
  return !!after && before.url === after.url && before.version === after.version &&
    before.title === after.title && before.excerpt === after.excerpt;
}

/**
 * Explicit opt-in for the layer-10 research scheduler. When `research` is
 * omitted the preview `Initiative`/`Ledger` behavior is unchanged and no
 * research store or round is touched.
 */
export interface InitiativeResearchOptions {
  readonly research?: Pick<ResearchBook, "cycle" | "abort" | "sessionReset">;
}

/**
 * Explicit opt-in for the layer-10 unified opening competition. When
 * `openings` is omitted the preview selector and `cycle` path are unchanged,
 * and no opening candidate store or model compare is touched.
 */
export interface InitiativeOpeningsOptions {
  readonly openings?: Pick<OpeningBook, "cycle" | "abort" | "sessionReset">;
}

export class Initiative {
  readonly #ledger: Ledger;
  readonly #research?: Pick<ResearchBook, "cycle" | "abort" | "sessionReset">;
  readonly #openings?: Pick<OpeningBook, "cycle" | "abort" | "sessionReset">;
  #running: { controller: AbortController; work: Work } | undefined;

  constructor(options: InitiativeOptions & InitiativeResearchOptions & InitiativeOpeningsOptions) {
    this.#ledger = new Ledger(options, policy(options.policy));
    this.#research = options.research;
    this.#openings = options.openings;
  }

  /** Withhold publication immediately, even while the foreground reply is streaming. */
  observe(turn: Turn, changes?: readonly Change[]) {
    const result = this.#ledger.observe(turn, changes, true);
    if (result !== "ignored" && result !== "duplicate") this.#running?.controller.abort();
    return result;
  }

  /** Resolve only this admitted turn. Classifier failure keeps its barrier. */
  apply(turn: Turn, changes: readonly Change[]) {
    return this.#ledger.observe(turn, changes, false);
  }

  pending() { return this.#ledger.pending(); }
  list() { return this.#ledger.list(); }
  persona() { return this.#ledger.persona(); }
  lastOpening() { return this.#ledger.lastOpening(); }
  receipts() { return this.#ledger.receipts(); }

  setPersona(patch: Partial<Persona>) {
    const current = this.#ledger.setPersona(patch);
    this.#running?.controller.abort();
    return current;
  }

  close() {
    const db = this.#ledger.db;
    if (!db.isOpen) return;
    const active = this.#running;
    active?.controller.abort();
    try {
      if (active) this.#ledger.release(active.work);
    } finally {
      // The research and openings hooks are opt-in and separate from the
      // preview opening selector.
      this.#research?.abort();
      this.#openings?.abort();
      db.close();
    }
  }

  /**
   * Explicit opt-in layer-10 research wake. It is deliberately separate from
   * `cycle`: opening attention, quiet hours, busy state and the opening
   * allowance never decide whether authorized research may use sources or
   * budget. Without an injected research scheduler this is a no-op.
   */
  async researchCycle(signal?: AbortSignal): Promise<ResearchCycleResult> {
    if (!this.#research) return { wake: "idle", steps: [], reasons: ["disabled"] };
    if (signal?.aborted) return { wake: "cancelled", steps: [], reasons: ["aborted"] };
    return this.#research.cycle(signal);
  }

  /**
   * Explicit opt-in layer-10 opening wake. It compares the unified candidate
   * pool and returns at most one disposable proposal for W11; it never
   * publishes, never claims a W01 attempt and never touches preview `cycle`.
   * Without an injected opening book this is a no-op.
   */
  async openingsCycle(signal?: AbortSignal): Promise<OpeningCompareResult | undefined> {
    if (!this.#openings) return undefined;
    if (signal?.aborted) return undefined;
    return this.#openings.cycle(signal);
  }

  /** One wake considers at most one topic. The host owns the timer and reminders. */
  async cycle(host: Host, signal?: AbortSignal): Promise<CycleResult> {
    const ledger = this.#ledger;
    if (!ledger.db.isOpen || signal?.aborted) return "cancelled";
    if (this.#running) return "deferred";
    const work = ledger.reserve();
    if (typeof work === "string") return work;
    const controller = new AbortController();
    this.#running = { controller, work };
    const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    const timeout = setTimeout(() => controller.abort(), ledger.policy.timeoutMs);
    try {
      return await this.#run(work, host, combined);
    } catch {
      return combined.aborted ? "cancelled" : "failed";
    } finally {
      clearTimeout(timeout);
      this.#running = undefined;
      if (ledger.db.isOpen) ledger.release(work);
    }
  }

  async #run(work: Work, host: Host, signal: AbortSignal): Promise<CycleResult> {
    const ledger = this.#ledger;
    const rule = ledger.policy;
    const attention = () => bounded(signal, () => host.attention(signal));
    if (await attention() !== "idle") return "deferred";
    // Reserve the next *review* before using a provider. Failures cannot
    // cause an immediate retry loop. A queued review has no right to publish.
    const next = ledger.now() + rule.reviewIntervalMs;
    if (!ledger.schedule(work, next)) return "changed";
    const { interest, kind } = work;
    let source: Original | undefined;
    if (kind === "update") {
      const research = host.research;
      if (!interest || !research || !host.recheck) return "skipped";
      const result = await bounded(signal, () => research.call(host, structuredClone(interest), signal));
      if (!ledger.current(work)) return "changed";
      const checked = original(result, ledger.now(), rule.maxSourceAgeMs);
      if (!checked) return "skipped";
      source = checked;
    }
    const id = digest(ledger.scope, kind, ...(source ? [source.url, source.version] :
      interest ? [work.key!, interest.revision] : [work.date]));
    if (ledger.seen(id)) return "skipped";
    const view: View = {
      kind, now: ledger.now(), persona: ledger.persona(),
      ...(interest && { interest }), ...(source && { original: source }),
    };
    const decision = await bounded(signal, () => host.decide(structuredClone(view), signal));
    if (!ledger.current(work)) return "changed";
    if (decision?.action === "defer") {
      if (!time(decision.until) || decision.until <= ledger.now()) return "skipped";
      return ledger.schedule(work, decision.until) ? "deferred" : "changed";
    }
    if (decision?.action === "skip" && kind === "followup") {
      ledger.schedule(work, next, true);
      return "skipped";
    }
    if (decision?.action !== "say" || !safeText(decision.text, 1_000)) return "skipped";
    const text = decision.text;
    const verify = host.verify;
    if (verify && await bounded(signal, () => verify.call(host, structuredClone(view), text, signal)) !== true) {
      return "skipped";
    }
    if (!ledger.current(work)) return "changed";
    if (source) {
      const before = source;
      const started = ledger.now();
      const reread = await bounded(signal, () => host.recheck!(structuredClone(before), signal));
      const fresh = original(reread, ledger.now(), rule.maxSourceAgeMs, started);
      if (!matches(before, fresh)) return "changed";
      source = fresh;
    }
    if (!ledger.current(work)) return "changed";
    if (await attention() !== "idle") return "deferred";
    signal.throwIfAborted();
    if (source && !original(source, ledger.now(), rule.maxSourceAgeMs)) return "changed";
    const opening: Opening = {
      id, kind, text, owner: ledger.owner, sessionKey: ledger.sessionKey, ...(source && { original: source }),
    };
    if (!ledger.claim(work, opening)) return "changed";
    try {
      const response = await bounded(signal, () => host.publish(structuredClone(opening), signal));
      const receipt: Receipt = response === "accepted" || response === "rejected" ? response : "unknown";
      ledger.record(work, opening, receipt);
      return receipt;
    } catch {
      // An attempt exists. It may have reached the host before interruption.
      return "unknown";
    }
  }
}
