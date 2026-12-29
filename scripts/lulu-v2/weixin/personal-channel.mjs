// A transport for one injected account. This module never opens the old channel database,
// starts a listener, reads credentials from disk or uses an owner's installed application.
import { randomUUID } from "node:crypto";
import { directOwnerTime, inbound, quoteId, serverId } from "./bridge.mjs";

export function providerReceipt(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { state: "unknown" };
  const id = serverId(value.message_id);
  const codes = [value.ret, value.errcode].filter((v) => v !== undefined);
  if (codes.some((v) => !Number.isSafeInteger(v)) ||
      (Object.hasOwn(value, "message_id") && !id)) return { state: "unknown" };
  if (codes.some((v) => v !== 0)) {
    if (id || codes.some(code => code !== codes[0])) return { state: "unknown" };
    return codes[0] === -14 ? { state: "rejected", credentialExpired: true } : { state: "rejected" };
  }
  if (value.error || value.errmsg || (!codes.length && !id)) return { state: "unknown" };
  return id ? { state: "accepted", serverId: id } : { state: "accepted" };
}

const attached = new WeakMap();
const immediately = (deliver) => deliver();
export function personalChannel(service, account, transport) {
  const { owner, sender, bot, generation } = account;
  const binding = Object.freeze({ owner, sender, bot, generation });
  const live = () => {
    const row = service.inbox.binding(owner);
    return row && !row.blocked && row.sender === sender && row.bot === bot &&
      row.generation === generation ? row : undefined;
  };
  if (!live()) throw Error("inactive binding");
  const slots = attached.get(service) ?? new Map();
  attached.set(service, slots);
  const previous = slots.get(bot);
  if (previous?.generation === generation && previous.owner === owner) throw Error("listener already attached");
  const replyWindow = service.store.replyWindow;
  replyWindow.detach(binding);
  const handle = { owner, generation };
  slots.set(bot, handle);
  let context;
  let polling = false;
  const active = () => slots.get(bot) === handle && live();
  // The service accounts for a committed phone event. The credential stays in the adapter.
  const evidence = ({id,at,checkpoint}) => ({id,at,checkpoint});
  function detach() {
    context = undefined;
    if (slots.get(bot) === handle && service.store.db.isOpen) replyWindow.detach(binding);
  }
  function attach(receipt) {
    if (replyWindow.attach(binding, evidence(receipt))) context = receipt;
  }
  const scope = JSON.stringify([owner, sender, bot, generation]);
  const afterGap = (row, now) => !!row.recovering || now - row.checked > 600_000;
  const scheduled = !!(service.reminders || service.capabilities);
  const usableContext = () => {
    if (!context) return false;
    const row = active();
    return !!row && !row.recovering && (!scheduled || !afterGap(row, service.store.now())) &&
      replyWindow.allows(binding, evidence(context)) &&
      (!service.capabilities || service.capabilities.current());
  };

  const checkpoint = () => service.inbox.receivedCheckpoint(owner, generation);
  const usable = (token) => typeof token === "string" && token.length <= 8192 &&
    !!token.trim() && !/[\0\r\n]/u.test(token);
  const later = (a, b) => !b || a.at > b.at || (a.at === b.at && BigInt(a.id) > BigInt(b.id));

  // Only this live appointment listener may suspend its generation. A late rejection
  // from a detached listener must leave its replacement alone.
  function suspendIntake() {
    if (scheduled && slots.get(bot) === handle) {
      try {
        if (service.store.db.isOpen && active()) service.inbox.suspend(binding);
      } catch {
        // An unrecorded barrier cannot survive reattachment. Require a writer restart.
        if (slots.get(bot) === handle) {
          service.reminders?.close();
          service.proactive?.close();
          detach();
          slots.delete(bot);
        }
      }
    }
  }

  function receive(page) {
    try {
      return admit(page);
    } catch (error) {
      suspendIntake();
      throw error;
    }
  }

  function admit({ previous, next, messages, continuous, more = false }) {
    const current = active();
    if (!current) throw Error("inactive binding");
    if (typeof previous !== "string" || typeof next !== "string" || !Array.isArray(messages) ||
        typeof continuous !== "boolean" || typeof more !== "boolean") throw Error("invalid poll");
    const now = service.store.now();
    const gap = afterGap(current, now);
    // After a loss, even a page with no admitted owner items can precede a cancellation.
    // Only a continuous, empty drain releases a reminder.
    if (scheduled && gap) {
      if (!current.recovering) service.inbox.suspend(binding);
      more = more || messages.length > 0;
    }
    let candidate;
    const offered = new Map();
    const events = [];
    for (const raw of messages) {
      if (raw?.to_user_id !== bot || raw?.from_user_id !== sender) continue;
      const at = Number(raw.create_time_ms);
      const recoverable = gap && at >= current.checked && at <= now;
      const envelope = { owner: sender, bot, since: current.since };
      const clock = recoverable ? at : now;
      const entry = inbound(raw, envelope, clock, true, true);
      const stable = serverId(raw.message_id);
      if (!entry) {
        if (directOwnerTime(raw, envelope, clock) === undefined || at < current.since) continue;
        // Admit the whole event as a hold. No item, quote or context can authorize a step.
        if (stable) offered.set(stable,null);
        events.push({ sender, bot, direct: true, id: stable, at, media: true,
          text: "收到待核对的消息，未按其中任何一项执行。" });
        continue;
      }
      if (entry.at < current.since) continue;
      const item = raw.item_list[0];
      const quote = Object.hasOwn(item, "ref_msg") ? (quoteId(item.ref_msg) ?? "") : undefined;
      const text = entry.media ? "收到待核对的媒体内容。" : item.text_item.text;
      events.push({ sender, bot, direct: true, id: stable, text, at, quote, media: !!entry.media });
      if (at <= now && stable && !entry.media && !entry.tooLong && usable(raw.context_token) &&
          !service.inbox.hasReceivedId(owner, generation, stable)) {
        const prior = offered.get(stable);
        if (prior === undefined) offered.set(stable,{ token: raw.context_token, at, id: stable });
        else if (prior?.at !== at || prior.token !== raw.context_token) offered.set(stable,null);
      } else if (stable) offered.set(stable,null);
    }
    // Conflicting timestamps or credentials for a single event cannot buy a new window.
    for (const proposed of offered.values())
      if (proposed && later(proposed, candidate)) candidate = proposed;
    // Retire before committing any direct page. A crash or failed replacement must
    // leave a hold, never a new receipt paired with the previous transport secret.
    const replacing = events.length > 0 && previous === current.cursor && continuous;
    const previousContext = context;
    if (replacing) {
      detach();
      transport.context?.invalidate(scope);
    }
    const added = service.receive({ ...binding, previous, next, continuous, messages: events, more });
    if (replacing && active()) {
      const selected = !added.length ? previousContext :
        candidate && (later(candidate, previousContext) ? candidate : previousContext);
      if (selected && service.inbox.hasReceivedId(owner, generation, selected.id)) {
        const receipt = { ...selected, checkpoint: checkpoint() };
        transport.context?.store(scope, receipt);
        attach(receipt);
      }
    }
    return added;
  }

  // The vault is deliberately external to the timeline. Missing or invalid context is unsent.
  function restore() {
    if (!active()) throw Error("inactive binding");
    const saved = transport.context?.load(scope);
    detach();
    if (saved && usable(saved.token) && serverId(saved.id) && saved.checkpoint > 0 &&
        saved.checkpoint === checkpoint() && Number.isSafeInteger(saved.at) &&
        saved.at >= live().since && saved.at <= service.store.now() &&
        service.inbox.hasReceivedId(owner, generation, saved.id))
      attach(saved);
    return !!context;
  }

  let stopOpenings;
  let stopReminders;
  const ready = () => usableContext() && (transport.available?.() ?? true);
  const releaseStatus = replyWindow.observe(binding,ready);
  async function submit(item, pinned, signal) {
    if (signal.aborted || !pinned || pinned !== context || !ready()) return { state: "unknown" };
    try {
      const attempt = replyWindow.begin(binding, evidence(pinned));
      if (!attempt) return { state: "unknown" };
      let receipt = { state: "unknown" };
      let code;
      try {
        const result = await transport.send({
          signal,
          body: { msg: {
            from_user_id: "", to_user_id: sender, client_id: randomUUID(),
            message_type: 2, message_state: 2, item_list: [item],
            context_token: pinned.token, run_id: randomUUID(),
          } },
        });
        if (!signal.aborted) {
          receipt = providerReceipt(result);
          if (receipt.state === "rejected") code = result.ret ?? result.errcode;
          if (receipt.credentialExpired && active()) transport.expire?.();
        }
      } catch {
        // A lost provider response says nothing about login or the next reply.
        receipt = { state: "unknown" };
      }
      replyWindow.finish(attempt,receipt,code);
      return receipt;
    } catch {
      if (pinned === context && active()) detach();
      return { state: "unknown" };
    }
  }
  async function flush(eligible, openingId, schedule) {
    if (!active()) throw Error("inactive binding");
    const sent = await service.delivery.flush(binding, {
      available: () => !schedule?.aborted && ready(),
      weixin: true, eligible, openingId,
      send: (part, signal) => submit({type:1,text_item:{text:part.body}}, context, signal),
    });
    if (openingId !== undefined || !active() || !service.pickups ||
        (service.capabilities && !service.capabilities.allows("pickup"))) return sent;
    return sent + await service.pickups.flush(binding, {
      available: () => ready() && typeof transport.uploadOriginal === "function",
      send: async (id, original, signal) => {
        if (!active() || !context) return { state: "unknown" };
        signal.throwIfAborted();
        const pinned = context;
        const current = () => !signal.aborted && pinned === context && ready() &&
          service.pickups.current(binding, id, original);
        if (!current()) return { state: "unknown" };
        const item = await transport.uploadOriginal({id, to: sender, original, signal, current});
        if (!current() || item?.type !== 4 || !item.file_item) return { state: "unknown" };
        const receipt = await submit(item,pinned,signal);
        return { state: receipt.state, receipt: receipt.serverId };
      },
    });
  }

  return {
    receive, restore,
    canSend: ready,
    replyWindow: () => active() ? replyWindow.snapshot(owner) : undefined,
    async poll(signal) {
      if (polling) throw Error("poll already in progress");
      if (!active()) throw Error("inactive binding");
      let interrupted = false;
      let onAbort;
      const read = async () => {
        polling = true;
        try {
          if (scheduled) signal?.throwIfAborted();
          const previous = service.inbox.cursor(owner);
          const result = await transport.updates({ previous, signal });
          signal?.throwIfAborted();
          if (!active()) throw Error("inactive binding");
          return admit({ ...result, previous });
        } catch (error) {
          if (!interrupted) suspendIntake();
          throw error;
        } finally {
          if (onAbort) signal.removeEventListener("abort", onAbort);
          polling = false;
        }
      };
      if (!scheduled || !signal || signal.aborted) return read();
      // Stop delivery synchronously, even when the transport ignores cancellation.
      // Keep the single poll slot until that request settles and discard its late page.
      const cancelled = new Promise((_, reject) => {
        onAbort = () => {
          interrupted = true;
          suspendIntake();
          reject(signal.reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
      return Promise.race([read(), cancelled]);
    },
    flush: (eligible) => flush(eligible),
    startReminders(enqueue = immediately) {
      if (!active() || !service.reminders || stopReminders) throw Error("reminder schedule unavailable");
      const stop = service.reminders.start(binding, (id, signal) => enqueue(async () => {
        if (!signal.aborted && stopReminders === release && active()) await flush(undefined, id, signal);
      }));
      function release() {
        if (stopReminders !== release) return;
        stopReminders = undefined;
        stop();
      }
      stopReminders = release;
      return release;
    },
    startOpenings(enqueue = immediately) {
      if (!active() || !service.proactive || stopOpenings) throw Error("schedule unavailable");
      const stop = service.proactive.start(owner, (message) => enqueue(async () => {
        if (stopOpenings === release && active()) await flush(undefined, message.id);
      }));
      const detach = service.store.subscribe((changed) => {
        if (changed === owner && !active()) release();
      });
      function release() {
        if (stopOpenings !== release) return;
        stop();
        detach();
        stopOpenings = undefined;
      }
      stopOpenings = release;
      return release;
    },
    close() {
      releaseStatus();
      stopOpenings?.();
      stopReminders?.();
      try {
        detach();
        // Detaching this listener must not leave a reusable drain for an appointment.
        if (scheduled && service.store.db.isOpen && active()) service.inbox.suspend(binding);
      } finally {
        if (slots.get(bot) === handle) slots.delete(bot);
      }
    },
  };
}
