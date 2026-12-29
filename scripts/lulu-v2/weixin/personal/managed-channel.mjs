import { setTimeout as delay } from "node:timers/promises";
import { nativeTransport, sendPersonalText, uploadPersonalOriginal } from "../transport.mjs";
import { listenPersonal } from "./listener.mjs";

const backoff = [500, 2000, 8000, 30000];
const transient = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ECONNABORTED", "ECONNREFUSED",
  "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "EPIPE", "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);

// The locked SDK throws "getUpdates <status>: <body>". Never log the body or
// treat a JSON parse error, a bad credential or an unknown failure as a timeout.
function retryable(error) {
  const status = /^getUpdates (\d{3}):/u.exec(error?.message)?.[1];
  if (status) return status === "408" || status === "429" || status.startsWith("5");
  return error?.name === "AbortError" || error?.name === "TimeoutError" ||
    transient.has(error?.cause?.code ?? error?.code);
}

export function managedChannel(vault, verifiedRenewal, observe) {
  const auth = vault.state.auth;
  let poller, expired = vault.state.expired;
  const available = () => !expired && vault.canSubmit();
  const interrupt = () => { void poller?.stop().catch(() => {}); };
  const expire = () => {
    expired = true;
    observe("expired");
    interrupt();
    if (!vault.state.expired) vault.update({expired:true,receipt:null});
  };
  async function send(params) {
    params.abortSignal.throwIfAborted();
    if (!available()) throw Error("unavailable");
    try { vault.claim(); }
    finally { if (vault.failed) interrupt(); }
    const result = await sendPersonalText(params);
    if (result.ret === -14 || result.errcode === -14) expire();
    return result;
  }
  return {
    binding:{ sender:auth.owner, bot:auth.bot, generation:1 },
    managedReadOnly:true,
    modelPolicy:vault.policy,
    verifiedRenewal,
    canSend:() => !!poller?.canSend() && !expired,
    onState(state) { observe(expired ? "expired" : state); },
    attach(service, account) {
      if (poller) throw Error("listener already attached");
      const binding = () => service.inbox.binding(account.owner);
      async function getUpdates(params) {
        // Stay inside the sole listener. Each new, committed page starts a fresh
        // backoff sequence. Only the SDK read is eligible for another attempt.
        const {abortSignal:signal, get_updates_buf:cursor} = params;
        let attempt = 0;
        for (;;) {
          signal.throwIfAborted();
          const row = binding();
          if (expired || vault.failed || !row || row.blocked || row.sender !== account.sender ||
              row.bot !== account.bot || row.generation !== account.generation || row.cursor !== cursor)
            throw Error("inactive binding");
          // A retry remains inside this poll, beyond the outer listener's selection check.
          if (service.capabilities && !service.capabilities.current()) throw Error("changed capabilities");
          let page;
          try {
            page = await nativeTransport.getUpdates(params);
          } catch (error) {
            signal.throwIfAborted();
            if (!retryable(error) || expired || vault.failed) throw Error("poll unavailable");
            if (!row.recovering) service.inbox.suspend(account);
            observe("offline");
            await delay(backoff[attempt], undefined, {signal});
            attempt = Math.min(attempt + 1, backoff.length - 1);
            signal.throwIfAborted();
            observe("recovering");
            continue;
          }
          signal.throwIfAborted();
          if (page?.ret === -14 || page?.errcode === -14) expire();
          if (expired || vault.failed || (cursor && page?.get_updates_buf === undefined))
            throw Error("invalid poll");
          return page;
        }
      }
      observe("recovering");
      const upload = service.capabilities?.allows("pickup") ? uploadPersonalOriginal : undefined;
      const listener = listenPersonal(service,account,auth,{getUpdates,sendPersonalText:send,uploadPersonalOriginal:upload},
        {context:vault.context,available});
      poller = listener;
      // A rejected send can invalidate the binding during a poll or backoff.
      const unsubscribe = service.store.subscribe(() => {
        if (binding()?.blocked) expire();
      });
      const done = listener.done.catch(() => {}).finally(() => {
        unsubscribe();
        poller = undefined;
        observe(expired ? "expired" : "offline");
      });
      return {
        done,
        async stop() {
          await listener.stop().catch(() => {});
          await done;
        },
      };
    },
  };
}
