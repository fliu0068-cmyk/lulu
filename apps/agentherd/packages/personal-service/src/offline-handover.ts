import type { SaveArtifact } from "./artifacts.ts";
import { type Account, type Batch, matches } from "./inbox.ts";
import { type ArchivePoint, captureArchive, restoreArchive } from "./offline-recovery.ts";
import { recoveryPosition } from "./recovery-ledger.ts";
import { PersonalService } from "./run.ts";
import { digest } from "./store.ts";

const ownedWriters = new WeakSet<PersonalService>();

export interface WriterLease {
  side: "primary" | "standby";
  term: number;
}

interface SwitchRequest {
  lease: WriterLease;
  chain: readonly string[];
  directory: string;
  key: Uint8Array;
  /** Maximum cumulative counter the candidate reader can represent. */
  readerMax: number;
  pages: readonly Batch[];
}

interface Transition extends WriterLease {
  phase: "active" | "paused" | "draining" | "closed";
  sequence: number;
  stopped: number;
  cursor: string;
}

function sameLease(current: WriterLease, other: WriterLease) {
  return current.term === other.term && current.side === other.side;
}

/**
 * One coordinator owns the only simulated polling slot and writer. No daemon,
 * supervisor, transport, credentials or network. Writer terms must not change
 * the binding generation. Changing it would lose the cursor and dedup keys.
 */
export class OfflineHandover {
  readonly #account: Account;
  readonly #events: Transition[] = [];
  readonly #channelAttempts: number;
  #current: WriterLease = { side: "primary", term: 1 };
  #writer?: PersonalService;
  #paused?: ArchivePoint;
  #prior?: ArchivePoint;
  #closed = false;

  constructor(
    source: PersonalService,
    account: Account,
    channelAttempts: number,
    base?: ArchivePoint,
  ) {
    const binding = source.store.binding(account.owner);
    if (
      ownedWriters.has(source) ||
      !binding ||
      binding.blocked ||
      binding.recovering ||
      !matches(binding, account) ||
      !Number.isSafeInteger(channelAttempts) ||
      channelAttempts < 0
    )
      throw Error("Ineligible handover source");
    ownedWriters.add(source);
    this.#writer = source;
    this.#account = { ...account };
    this.#channelAttempts = channelAttempts;
    this.#prior = base && structuredClone(base);
    this.#record("active", source);
  }

  #record(phase: Transition["phase"], service: PersonalService) {
    const owner = this.#account.owner;
    const head = service.store.head(owner);
    this.#events.push({
      ...this.#current,
      phase,
      sequence: head.seq,
      stopped: head.stopped,
      cursor: digest(service.inbox.cursor(owner) ?? ""),
    });
  }

  get transitions() {
    return structuredClone(this.#events);
  }

  #active(lease: WriterLease) {
    if (!this.#writer || !sameLease(this.#current, lease) || this.#closed)
      throw Error("Stale or suspended writer");
    return this.#writer;
  }

  async pause(lease: WriterLease, directory: string, key: Uint8Array) {
    const service = this.#active(lease);
    const owner = this.#account.owner;
    const bound = service.inbox.binding(owner);
    // Fence all calls, including a second pause, before the first await.
    this.#writer = undefined;
    try {
      if (!bound || bound.blocked || bound.recovering || !matches(bound, this.#account))
        throw Error("Source binding not settled");
      const checkBinding = (recovering: number) => {
        const current = service.inbox.binding(owner);
        if (
          !current ||
          !matches(current, this.#account) ||
          current.blocked ||
          current.recovering !== recovering ||
          current.since !== bound.since ||
          current.cursor !== bound.cursor
        )
          throw Error("Source binding not settled");
      };
      service.quiesce();
      await service.idle(owner);
      // idle() covers conversation jobs only. A concurrent receipt lookup may
      // have rejected the binding, or a poll may have observed a cursor gap.
      checkBinding(0);
      service.inbox.suspend(this.#account);
      checkBinding(1);
      const point = await captureArchive(service.store, owner, directory, key, this.#prior);
      checkBinding(1);
      this.#record("paused", service);
      this.#paused = structuredClone(point);
      return point;
    } catch (error) {
      this.#closed = true;
      this.#record("closed", service);
      throw error;
    } finally {
      service.close();
    }
  }

  takeOver(request: SwitchRequest) {
    const started = performance.now();
    const { lease, readerMax, pages } = request;
    const paused = this.#paused;
    if (
      !paused ||
      this.#writer ||
      this.#closed ||
      lease.term !== this.#current.term + 1 ||
      lease.side !== (this.#current.side === "primary" ? "standby" : "primary")
    )
      throw Error("Invalid writer term");
    const point = paused.checkpoint.position;
    if (
      !Number.isSafeInteger(readerMax) ||
      readerMax < Math.max(point.modelAttempts ?? 0, point.deliveryAttempts, this.#channelAttempts)
    )
      throw Error("Incompatible cumulative counters");
    let cursor = point.cursor;
    if (!pages.length) throw Error("Missing empty drain");
    for (const [index, page] of pages.entries()) {
      const last = index === pages.length - 1;
      if (
        !matches(this.#account, page) ||
        !page.continuous ||
        digest(page.previous) !== cursor ||
        Boolean(page.more) !== !last ||
        (last && page.messages.length)
      )
        throw Error("Handover binding, cursor or drain mismatch");
      cursor = digest(page.next);
    }
    const restored = restoreArchive(
      request.chain,
      paused.checkpoint,
      request.directory,
      request.key,
    );
    const owner = this.#account.owner;
    const service = new PersonalService({ path: restored.path });
    try {
      const binding = service.inbox.binding(owner);
      if (
        !binding ||
        !matches(binding, this.#account) ||
        digest(binding.cursor) !== point.cursor ||
        !binding.blocked ||
        !binding.recovering
      )
        throw Error("Unexpected recovery binding");
      // A failed drain discards this new isolated writer. The old image is never reopened.
      const position = service.store.write(() => {
        service.store.db.prepare("UPDATE personal_bindings SET blocked=0 WHERE owner=?").run(owner);
        for (const page of pages) service.inbox.receive(page);
        const next = service.inbox.binding(owner);
        if (!next || next.recovering || next.blocked || digest(next.cursor) !== cursor)
          throw Error("Incomplete handover drain");
        return recoveryPosition(service.store.db, owner);
      });
      this.#current = { ...lease };
      this.#events.push({
        ...lease,
        phase: "draining",
        sequence: point.sequence,
        stopped: point.stopped,
        cursor: point.cursor,
      });
      this.#record("active", service);
      this.#writer = service;
      this.#prior = paused;
      this.#paused = undefined;
      return {
        before: structuredClone(point),
        after: position,
        elapsedMs: performance.now() - started,
      };
    } catch (error) {
      service.close();
      throw error;
    }
  }

  status(lease: WriterLease) {
    const service = this.#active(lease);
    const owner = this.#account.owner;
    return {
      position: recoveryPosition(service.store.db, owner),
      actions: service.actions.list(owner),
    };
  }

  read(lease: WriterLease, id: string, version: number) {
    const service = this.#active(lease);
    const phone = service.original(this.#account, id, version);
    const desktop = service.devices.pair(service.devices.invite(this.#account.owner));
    try {
      const local = service.devices.read(desktop.token, id, version);
      if (
        !!local !== !!phone ||
        (local &&
          phone &&
          (local.digest !== phone.digest || !Buffer.from(local.bytes).equals(phone.bytes)))
      )
        throw Error("Device readback mismatch");
      return local;
    } finally {
      service.devices.revoke(this.#account.owner, desktop.deviceId);
    }
  }

  save(lease: WriterLease, input: SaveArtifact) {
    const service = this.#active(lease);
    const owner = this.#account.owner;
    const source = service.timeline.get(owner, input.sourceMessage);
    if (!source || source.kind === "deleted") throw Error("Missing edit source");
    return service.artifacts.save(owner, input);
  }

  /** Exercise a fresh local claim without installing a provider or submitting it. */
  prepareUnsent(lease: WriterLease, id: string) {
    const service = this.#active(lease);
    const owner = this.#account.owner;
    const message = service.inbox.desktop(owner, id, "Synthetic unsent request");
    if (!message) throw Error("Duplicate rehearsal request");
    service.inbox.resolve(owner, message.seq, "unrelated");
    return service.actions.prepare(owner, {
      source: message.id,
      step: "offline",
      object: id,
      version: 1,
      target: "synthetic",
      mandate: id,
      revision: 1,
    });
  }

  stop(lease: WriterLease, id: string) {
    return this.#active(lease).inbox.desktop(this.#account.owner, id, "Stop", undefined, true)?.seq;
  }

  close() {
    this.#closed = true;
    if (this.#writer) {
      this.#record("closed", this.#writer);
      this.#writer.close();
      this.#writer = undefined;
    }
  }
}
