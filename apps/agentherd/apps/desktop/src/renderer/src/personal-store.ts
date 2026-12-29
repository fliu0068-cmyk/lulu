// A window caches one authenticated conversation. Only the service publishes messages.
import { createStore } from "zustand/vanilla";
import type {
  Message,
  OriginalSaveResult,
  OriginalSummary,
  PersonalClient,
  PersonalEvent,
  PersonalIdentity,
} from "../../shared/personal.ts";

export interface PersonalLine extends Message {
  corrected?: boolean;
  removed?: boolean;
}

export interface PersonalOriginalList {
  rows: readonly OriginalSummary[];
  loading?: boolean;
  saving?: OriginalSummary;
  notice?: OriginalSaveResult | "list-error";
}

interface PersonalState {
  phase: "connecting" | "online" | "offline" | "revoked";
  identity?: PersonalIdentity;
  messages: readonly PersonalLine[];
  sequence: number;
  lastSyncAt?: number;
  originals?: PersonalOriginalList;
  draft: string;
  replyTo?: string;
  sending: boolean;
  stopping: boolean;
  notice?: "send-unknown" | "stop-unknown" | "stop-submitted" | "gap";
}

function blank(): PersonalState {
  return {
    phase: "connecting",
    messages: [],
    sequence: 0,
    draft: "",
    sending: false,
    stopping: false,
  };
}

function sameDevice(a: PersonalIdentity | undefined, b: PersonalIdentity): boolean {
  return a?.ownerId === b.ownerId && a.deviceId === b.deviceId && a.generation === b.generation;
}

function revoked(error: unknown): boolean {
  return (
    error === "revoked" ||
    (error instanceof Error && error.message === "revoked") ||
    (typeof error === "object" && error !== null && "code" in error && error.code === "revoked")
  );
}

export function createPersonalStore(client: PersonalClient) {
  const store = createStore<PersonalState>(() => blank());
  const { getState, setState } = store;
  // A connection can restart without replacing the authenticated device. A late
  // denial still invalidates that device, but cannot revoke a different one.
  let deviceScope = 0;
  let epoch = 0;
  let authenticated = false;
  let reading: Promise<void> | undefined;
  let readAgain = false;
  let sending: Parameters<PersonalClient["send"]>[0] | undefined;
  let stopId: string | undefined;
  // A temporary hole takes precedence in the UI, but cannot settle a lost reply.
  let beforeGap: PersonalState["notice"];
  let through = 0;
  const pending = new Map<number, Message>();
  const lines = new Map<string, PersonalLine>();
  const seen = new Set<string>();

  const canPickUp = !!(client.originals && client.saveOriginal);
  let visible = true;
  let pulse: ReturnType<typeof setInterval> | undefined;
  let reporting: { clearOnClose: boolean } | undefined;

  // The service expires activity after 30 seconds. Serialize transitions so an
  // earlier request cannot keep the device active after an acknowledged clear.
  async function reportTyping(active: boolean) {
    if (!client.typing || reporting) return;
    const current = epoch;
    const scope = deviceScope;
    const request = { clearOnClose: false };
    reporting = request;
    try {
      await client.typing(active);
    } catch (error) {
      if (revoked(error)) request.clearOnClose = false;
      failed(error, current, scope, false);
    } finally {
      if (epoch === current) {
        reporting = undefined;
        if (active !== (pulse !== undefined)) void reportTyping(!active);
      } else if (active && request.clearOnClose && epoch === current + 1) {
        // The window closed during a pulse. Never clear a later connection's lease.
        try {
          await client.typing(false);
        } catch {
          // The device may already be gone. The service expires the lease.
        }
      }
    }
  }

  function updateTyping() {
    if (!client.typing) return;
    const { phase, draft } = getState();
    const active = phase === "online" && visible && !!draft.trim();
    if (active === (pulse !== undefined)) return;
    if (active) pulse = setInterval(() => void reportTyping(true), 15_000);
    else {
      clearInterval(pulse);
      pulse = undefined;
    }
    if (phase === "online") void reportTyping(active);
  }

  function setVisible(value: boolean) {
    visible = value;
    updateTyping();
  }

  function invalidate() {
    clearInterval(pulse);
    pulse = undefined;
    reporting = undefined;
    epoch++;
    authenticated = false;
    reading = undefined;
    readAgain = false;
    pending.clear();
  }

  function reset(phase: "connecting" | "revoked") {
    deviceScope++;
    lines.clear();
    pending.clear();
    seen.clear();
    through = 0;
    beforeGap = undefined;
    sending = undefined;
    stopId = undefined;
    setState({ ...blank(), phase }, true);
  }

  function disconnect(error?: unknown) {
    invalidate();
    if (revoked(error)) {
      reset("revoked");
      return;
    }
    const state = getState();
    if (state.phase === "revoked") return;
    setState({
      phase: "offline",
      originals: undefined,
      sending: false,
      stopping: false,
      notice: state.stopping ? "stop-unknown" : state.sending ? "send-unknown" : state.notice,
    });
  }

  function failed(error: unknown, current: number, scope: number, active = true) {
    if (scope === deviceScope && (revoked(error) || (active && current === epoch))) {
      disconnect(error);
    }
  }

  function nextOwnerTurn() {
    // Retries share a key only while the same owner request is current. A new
    // local request can be stopped even before its timeline echo arrives.
    stopId = undefined;
    if (beforeGap === "stop-unknown" || beforeGap === "stop-submitted") beforeGap = undefined;
    const { stopping, notice } = getState();
    if (stopping || notice === "stop-unknown" || notice === "stop-submitted") {
      setState({ stopping: false, notice: undefined });
    }
  }

  function hold(message: Message) {
    if (message.owner !== getState().identity?.ownerId) throw new Error("revoked");
    if (!Number.isSafeInteger(message.seq) || message.seq < 1 || !message.id) {
      throw new Error("invalid sequence");
    }
    if (message.seq <= through) return;
    const previous = pending.get(message.seq);
    if (previous && previous.id !== message.id) throw new Error("conflicting sequence");
    pending.set(message.seq, message);
  }

  function drain() {
    // Only an adjacent record advances the cursor, including tombstones.
    for (let message = pending.get(through + 1); message; message = pending.get(through + 1)) {
      if (seen.has(message.id)) throw new Error("conflicting message");
      pending.delete(++through);
      seen.add(message.id);
      if (message.role === "owner") nextOwnerTurn();
      const prior = message.replyTo && lines.get(message.replyTo);
      if (message.kind === "deleted") {
        // A deleted source row has no target. Only the subsequent event points at it.
        if (!message.replyTo) lines.set(message.id, { ...message, text: "", removed: true });
        else if (prior) lines.set(prior.id, { ...prior, text: "", removed: true });
      } else {
        if (message.kind === "correction" && prior)
          lines.set(prior.id, { ...prior, corrected: true });
        lines.set(message.id, message);
      }
    }
  }

  function project() {
    const { replyTo } = getState();
    setState({
      sequence: through,
      messages: [...lines.values()],
      replyTo: replyTo && !lines.get(replyTo)?.removed ? replyTo : undefined,
    });
  }

  async function catchUp(current: number) {
    const scope = deviceScope;
    let missing = false;
    try {
      do {
        readAgain = false;
        const after = through;
        const page = await client.history(after);
        if (current !== epoch) return;
        if (!Number.isSafeInteger(page.latest) || page.latest < after) throw new Error("revoked");
        for (const message of page.messages) hold(message);
        drain();
        if (through === after && (through < page.latest || pending.size !== 0)) {
          if (missing) {
            const { notice } = getState();
            if (notice !== "gap") beforeGap = notice;
            setState({ notice: "gap" });
            throw new Error("missing messages");
          }
          missing = true;
        } else {
          missing = false;
        }
        if (through < page.latest || pending.size !== 0) readAgain = true;
      } while (readAgain);
      project();
      setState({
        phase: "online",
        lastSyncAt: Date.now(),
        notice: getState().notice === "gap" ? beforeGap : getState().notice,
      });
      beforeGap = undefined;
    } catch (error) {
      if (current === epoch && !revoked(error)) project();
      failed(error, current, scope);
    } finally {
      if (current === epoch) reading = undefined;
    }
  }

  function refresh() {
    if (reading) readAgain = true;
    else reading = catchUp(epoch);
    return reading;
  }

  async function reconnect() {
    if (getState().phase === "revoked") return;
    invalidate();
    const current = epoch;
    const scope = deviceScope;
    const { sending, stopping, notice } = getState();
    setState({
      phase: "connecting",
      originals: undefined,
      sending: false,
      stopping: false,
      notice: stopping ? "stop-unknown" : sending ? "send-unknown" : notice,
    });
    try {
      const identity = await client.identity();
      if (current !== epoch) return;
      if (!identity.ownerId || !identity.deviceId || !Number.isSafeInteger(identity.generation)) {
        throw new Error("revoked");
      }
      if (!sameDevice(getState().identity, identity)) reset("connecting");
      setState({ identity });
      authenticated = true;
      await refresh();
    } catch (error) {
      failed(error, current, scope);
    }
  }

  function receive(event: PersonalEvent) {
    if (event === "revoked" || event === "offline") return disconnect(event);
    if (event === "reconnect") return void reconnect();
    if (!authenticated) {
      // A reconnect can deliver events before identity() answers. Hold only the
      // previous owner's events. reset() discards them if the device changed.
      const state = getState();
      if (state.phase === "connecting" && state.identity?.ownerId === event.owner) {
        try {
          hold(event);
        } catch (error) {
          disconnect(error);
        }
      }
      return;
    }
    try {
      hold(event);
      if (reading || !pending.size) return;
      if (!pending.has(through + 1)) {
        void refresh();
        return;
      }
      drain();
      project();
      setState({ lastSyncAt: Date.now() });
    } catch (error) {
      disconnect(error);
    }
  }

  function start() {
    const unwatch = store.subscribe(updateTyping);
    let live = true;
    let off: (() => void) | undefined;
    try {
      off = client.subscribe(
        (event) => {
          if (live) receive(event);
        },
        () => {
          if (live && getState().phase === "offline") void reconnect();
        },
      );
      void reconnect();
    } catch (error) {
      disconnect(error);
    }
    return () => {
      live = false;
      unwatch();
      if (reporting) reporting.clearOnClose = true;
      else if (pulse !== undefined) void reportTyping(false);
      invalidate();
      off?.();
      reset("connecting");
    };
  }

  function edit(draft: string) {
    if (getState().identity) setState({ draft });
  }

  function reply(id?: string) {
    if (id && (!lines.has(id) || lines.get(id)?.removed)) return;
    setState({ replyTo: id });
  }

  async function send() {
    const state = getState();
    if (state.phase !== "online" || state.sending || !state.draft.trim()) return;
    const current = epoch;
    const scope = deviceScope;
    const { draft: text, replyTo } = state;
    // A lost acknowledgment retains the key. Reconnection alone never submits a draft.
    if (sending?.text !== text || sending.replyTo !== replyTo) {
      nextOwnerTurn();
      sending = { requestId: crypto.randomUUID(), text, ...(replyTo ? { replyTo } : {}) };
    }
    setState({ sending: true, notice: undefined });
    try {
      await client.send(sending);
      if (current !== epoch) return;
      sending = undefined;
      const sameDraft = getState().draft === text && getState().replyTo === replyTo;
      setState({ sending: false, ...(sameDraft ? { draft: "", replyTo: undefined } : {}) });
      await refresh();
    } catch (error) {
      failed(error, current, scope);
    }
  }

  async function stop() {
    if (getState().phase !== "online" || getState().stopping) return;
    const current = epoch;
    const scope = deviceScope;
    const requestId = stopId ?? crypto.randomUUID();
    stopId = requestId;
    setState({ stopping: true, notice: undefined });
    try {
      await client.stop(requestId);
      if (current !== epoch || stopId !== requestId) return;
      stopId = undefined;
      setState({ stopping: false, notice: "stop-submitted" });
      await refresh();
    } catch (error) {
      failed(error, current, scope, stopId === requestId);
    }
  }

  async function listOriginals() {
    const state = getState();
    if (
      !canPickUp ||
      !client.originals ||
      state.phase !== "online" ||
      state.originals?.loading ||
      state.originals?.saving
    )
      return;
    const current = epoch;
    const scope = deviceScope;
    const request = { rows: [], loading: true };
    setState({ originals: request });
    try {
      const rows = await client.originals();
      if (epoch === current && getState().originals === request) setState({ originals: { rows } });
    } catch (error) {
      failed(error, current, scope, false);
      if (epoch === current && getState().originals === request)
        setState({ originals: { rows: [], notice: "list-error" } });
    }
  }

  function closeOriginals() {
    if (!getState().originals?.saving) setState({ originals: undefined });
  }

  async function saveOriginal(artifactId: string, version: number) {
    const { originals, phase } = getState();
    if (!client.saveOriginal || phase !== "online" || !originals || originals.saving) return;
    const { rows } = originals;
    const saving = rows.find((item) => item.artifactId === artifactId && item.version === version);
    if (!saving || saving.pending) return;
    const current = epoch;
    const scope = deviceScope;
    setState({ originals: { rows, saving } });
    let notice: OriginalSaveResult = "unavailable";
    try {
      notice = await client.saveOriginal(artifactId, version);
    } catch (error) {
      failed(error, current, scope, false);
    }
    if (epoch === current) setState({ originals: { rows, notice } });
  }

  return {
    getState,
    subscribe: store.subscribe,
    start,
    reconnect,
    edit,
    reply,
    send,
    stop,
    setVisible,
    canPickUp,
    listOriginals,
    closeOriginals,
    saveOriginal,
  };
}

export type PersonalStore = ReturnType<typeof createPersonalStore>;
