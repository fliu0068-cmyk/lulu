// One poller per verified binding. Network I/O never runs inside the SQLite write.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { personalChannel } from "../personal-channel.mjs";

export function validateLogin(auth) {
  if (!auth || [auth.owner, auth.bot, auth.token].some((value) =>
    typeof value !== "string" || !value.trim() || /[\r\n\0]/u.test(value)))
    throw Error("missing login");
  const target = new URL(auth.baseUrl);
  if (target.protocol !== "https:" || !target.hostname.endsWith(".weixin.qq.com") ||
    target.port || target.origin !== auth.baseUrl) throw Error("invalid provider");
  return Object.freeze({ owner:auth.owner, bot:auth.bot, baseUrl:target.origin, token:auth.token });
}

export function pollPage(value, previous, recovering) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    value.error || value.errmsg || (value.ret !== undefined && value.ret !== 0) ||
    (value.errcode !== undefined && value.errcode !== 0) ||
    (value.ret !== 0 && value.errcode !== 0 && !Array.isArray(value.msgs)) ||
    (value.msgs !== undefined && !Array.isArray(value.msgs)))
    throw Error("invalid poll");
  const messages = value.msgs ?? [];
  const next = value.get_updates_buf ?? previous;
  if (typeof next !== "string" || (messages.length && (!next || next === previous)) ||
    (previous && !next) || (value.get_updates_buf === null)) throw Error("missing cursor");
  // iLink does not promise that a nonempty response drains a backlog. During
  // recovery, wait for an actual empty page. An aborted long poll cannot clear it.
  return { next, continuous:true, messages, more:recovering && messages.length > 0 };
}

export function listenPersonal(service, account, credentials, api, options = {}) {
  const auth = validateLogin(credentials);
  const { owner, bot, sender, generation } = account;
  if (auth.bot !== bot || auth.owner !== sender) throw Error("different account");
  const controller = new AbortController();
  const signal = controller.signal;
  const { baseUrl, token } = auth;
  const current = () => {
    if (service.capabilities && !service.capabilities.current()) throw Error("changed capabilities");
    const row = service.inbox.binding(owner);
    if (row?.sender !== sender || row.bot !== bot || row.generation !== generation || row.blocked)
      throw Error("inactive binding");
    return row;
  };
  let timeoutMs = 35000;
  const channel = personalChannel(service, account, {
    context: options.context,
    available: () => !signal.aborted && (options.available?.() ?? true),
    async updates({previous}) {
      current();
      const response = await api.getUpdates({ baseUrl,token,get_updates_buf:previous,timeoutMs,abortSignal:signal });
      signal.throwIfAborted();
      const row = current();
      const result = pollPage(response, previous, !!row.recovering || service.store.now() - row.checked > 600000);
      if (Number.isSafeInteger(response.longpolling_timeout_ms) && response.longpolling_timeout_ms > 0)
        timeoutMs = Math.max(5000, Math.min(55000, response.longpolling_timeout_ms));
      return result;
    },
    // The default chat transport supplies neither an upload callback nor file authority.
    sendOriginal: typeof api.uploadPersonalOriginal !== "function" ? undefined :
      async ({ to, context, original, signal: part, current: valid }) => {
        const abortSignal = AbortSignal.any([part, signal]);
        const eligible = () => !abortSignal.aborted && to === auth.owner && !current().recovering &&
          (!service.capabilities || service.capabilities.allows("pickup")) && valid();
        if (!eligible()) throw Error("inactive pickup");
        const item = await api.uploadPersonalOriginal({ account: auth, original, current: eligible, signal: abortSignal });
        if (!eligible() || item?.type !== 4 || !item.file_item) throw Error("inactive pickup");
        return api.sendPersonalText({ baseUrl, token, abortSignal, body: { msg: {
          from_user_id: "", to_user_id: auth.owner, client_id: randomUUID(), message_type: 2,
          message_state: 2, item_list: [item], context_token: context, run_id: randomUUID(),
        } } });
      },
    async send({ signal: part, body }) {
      current();
      const abortSignal = AbortSignal.any([part, signal]);
      abortSignal.throwIfAborted();
      return api.sendPersonalText({ baseUrl, token, body, abortSignal });
    },
  });
  function barrier() {
    const previous = current().cursor;
    channel.receive({ previous, next:previous, messages:[], continuous:false });
  }
  // A receive gap or a stopped listener owns no timer. A later, empty drain
  // re-arms the same writer, without instantiating another listener.
  let scheduled = false;
  let stopAppointments, stopResearch;
  function disarm() {
    scheduled = false;
    stopResearch?.();
    stopAppointments?.();
    stopResearch = stopAppointments = undefined;
  }
  function schedule() {
    if (scheduled || signal.aborted || current().recovering) return;
    if (service.reminders) stopAppointments = channel.startReminders(wake);
    if (service.proactive) stopResearch = channel.startOpenings(wake);
    scheduled = true;
  }
  signal.addEventListener("abort", disarm, {once:true});
  let queued = false;
  let sending = Promise.resolve();
  let failed = false;
  function fault() {
    if (!signal.aborted) {
      failed = true;
      controller.abort();
    }
  }
  // One queue per listener. Coalesce ordinary wakes until their turn actually
  // starts. An opening keeps its own delivery scope and never creates a general wake.
  function wake(opening) {
    if (signal.aborted || (!opening && queued)) return;
    if (!opening) queued = true;
    sending = sending.then(async () => {
      if (!opening) queued = false;
      if (signal.aborted || current().recovering) return;
      if (opening) await opening();
      else if ((await channel.flush()) >= 32) wake();
      if (!signal.aborted) current();
    }).catch(fault);
    return sending;
  }
  const done = (async () => {
    let detach;
    try {
      barrier();
      if (options.context) channel.restore();
      detach = service.store.subscribe((changed, scope) => {
        if (changed !== owner || signal.aborted) return;
        try {
          if (current().recovering) disarm();
          // The scheduler already wakes its own message. Do not drain replies or files here.
          else if (scope !== "opening") wake();
        } catch { fault(); }
      });
      while (!signal.aborted) {
        await channel.poll(signal);
        // Never wait for the model or a pending send before receiving a stop.
        if (!current().recovering) {
          schedule();
          wake();
        }
        await delay(25, undefined, {signal});
      }
    } catch {
      fault();
    } finally {
      detach?.();
      disarm();
      try { barrier(); } catch { /* A different generation already owns recovery. */ }
      await sending;
      channel.close();
    }
    if (failed) throw Error("personal channel unavailable");
  })();
  // Do not leak SDK messages, bearer credentials or raw content if the caller exits late.
  void done.catch(() => {});
  return { done, canSend: () => !signal.aborted && channel.canSend(), async stop() { controller.abort(); await done; } };
}
