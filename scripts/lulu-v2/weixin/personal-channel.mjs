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
  if (codes.some((v) => v !== 0))
    return { state: id || codes.includes(0) ? "unknown" : "rejected" };
  if (value.error || value.errmsg || (!codes.length && !id)) return { state: "unknown" };
  return id ? { state: "accepted", serverId: id } : { state: "accepted" };
}

const attached = new WeakMap();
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
  const handle = { owner, generation };
  slots.set(bot, handle);
  let context;
  let polling = false;
  const active = () => slots.get(bot) === handle && live();
  const scope = JSON.stringify([owner, sender, bot, generation]);

  function receive({ previous, next, messages, continuous, more = false }) {
    const current = active();
    if (!current) throw Error("inactive binding");
    if (typeof previous !== "string" || typeof next !== "string" || !Array.isArray(messages) ||
        typeof continuous !== "boolean" || typeof more !== "boolean") throw Error("invalid poll");
    const now = service.store.now();
    let candidate;
    const events = [];
    for (const raw of messages) {
      if (raw?.to_user_id !== bot || raw?.from_user_id !== sender) continue;
      const at = Number(raw.create_time_ms);
      const recoverable = (current.recovering || now - current.checked > 600_000) && at >= current.checked && at <= now;
      const envelope = { owner: sender, bot, since: current.since };
      const clock = recoverable ? at : now;
      const entry = inbound(raw, envelope, clock, true, true);
      const stable = serverId(raw.message_id);
      if (!entry) {
        if (directOwnerTime(raw, envelope, clock) === undefined || at < current.since) continue;
        // Admit the whole event as a hold. No item, quote or context can authorize a step.
        events.push({ sender, bot, direct: true, id: stable, at, media: true,
          text: "收到待核对的消息，未按其中任何一项执行。" });
        continue;
      }
      if (entry.at < current.since) continue;
      const item = raw.item_list[0];
      const quote = Object.hasOwn(item, "ref_msg") ? (quoteId(item.ref_msg) ?? "") : undefined;
      const text = entry.media ? "收到待核对的媒体内容。" : item.text_item.text;
      events.push({ sender, bot, direct: true, id: stable, text, at, quote, media: !!entry.media });
      if (at <= now && stable && typeof raw.context_token === "string" && raw.context_token.trim())
        candidate = { token: raw.context_token, at, id: stable };
    }
    const added = service.receive({ ...binding, previous, next, continuous, messages: events, more });
    if (candidate && previous === current.cursor && continuous && active() &&
        (!context || context.at <= candidate.at)) {
      context = { token: candidate.token, at: candidate.at };
      transport.context?.store(scope, context);
    }
    return added;
  }

  // The vault is deliberately external to the timeline. Missing or invalid context is unsent.
  function restore() {
    if (!active()) throw Error("inactive binding");
    const saved = transport.context?.load(scope);
    if (saved && typeof saved.token === "string" && saved.token.trim() &&
        Number.isSafeInteger(saved.at) && saved.at >= live().since && saved.at <= service.store.now())
      context = { token: saved.token, at: saved.at };
    return !!context;
  }

  let stopOpenings;
  async function flush(eligible, openingId) {
    if (!active()) throw Error("inactive binding");
    const sent = await service.delivery.flush(binding, {
      available: () => !!context && !!active(),
      eligible, openingId,
      send: async (part, signal) => {
        if (!active() || !context) return { state: "unknown" };
        signal.throwIfAborted();
        const result = await transport.send({
          signal,
          body: { msg: {
            from_user_id: "", to_user_id: sender, client_id: randomUUID(),
            message_type: 2, message_state: 2, item_list: [{ type: 1, text_item: { text: part.body } }],
            context_token: context.token, run_id: randomUUID(),
          } },
        });
        return providerReceipt(result);
      },
    });
    if (openingId !== undefined || !active() || !service.pickups) return sent;
    return sent + await service.pickups.flush(binding, {
      available: () => !!context && !!active() && typeof transport.sendOriginal === "function",
      send: async (id, original, signal) => {
        if (!active() || !context) return { state: "unknown" };
        signal.throwIfAborted();
        const receipt = providerReceipt(await transport.sendOriginal({
          id, to: sender, context: context.token, original, signal,
        }));
        return { state: receipt.state, receipt: receipt.serverId };
      },
    });
  }

  return {
    receive, restore,
    async poll(signal) {
      if (polling) throw Error("poll already in progress");
      if (!active()) throw Error("inactive binding");
      polling = true;
      try {
        const previous = service.inbox.cursor(owner);
        const result = await transport.updates({ previous, signal });
        signal?.throwIfAborted();
        if (!active()) throw Error("inactive binding");
        return receive({ ...result, previous });
      } finally {
        polling = false;
      }
    },
    flush: (eligible) => flush(eligible),
    startOpenings() {
      if (!active() || !service.proactive || stopOpenings) throw Error("schedule unavailable");
      const stop = service.proactive.start(owner, async (message) => {
        if (active()) await flush(undefined, message.id);
      });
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
      stopOpenings?.();
      context = undefined;
      if (slots.get(bot) === handle) slots.delete(bot);
    },
  };
}
