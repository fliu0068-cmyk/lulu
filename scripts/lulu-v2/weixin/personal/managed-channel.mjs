import { setTimeout as delay } from "node:timers/promises";
import { nativeTransport, sendPersonalText } from "../transport.mjs";
import { listenPersonal } from "./listener.mjs";

// Only transport polls can retry. Each new listener must finish its own
// successful drain. Submissions always go through the durable reservation.
export function managedChannel(vault, verifiedRenewal, observe) {
  const auth = vault.state.auth;
  let poller, expired = vault.state.expired;
  const available = () => !expired && vault.remaining() > 0;
  const expire = () => {
    expired = true;
    observe("expired");
    if (!vault.state.expired) vault.update({expired:true,receipt:null});
  };
  const api = {
    async getUpdates(params) {
      const page = await nativeTransport.getUpdates(params);
      params.abortSignal.throwIfAborted();
      if (page.ret === -14 || page.errcode === -14) expire();
      return page;
    },
    async sendPersonalText(params) {
      params.abortSignal.throwIfAborted();
      if (!available()) throw Error("unavailable");
      vault.claim();
      const result = await sendPersonalText(params);
      if (result.ret === -14 || result.errcode === -14) expire();
      return result;
    },
  };
  return {
    binding:{ sender:auth.owner, bot:auth.bot, generation:1 },
    managedReadOnly:true,
    verifiedRenewal,
    canSend:() => !!poller?.canSend() && !expired,
    onState(state) { observe(expired ? "expired" : state); },
    attach(service, account) {
      const retry = new AbortController();
      const {signal} = retry;
      const blocked = () => service.inbox.binding(account.owner)?.blocked;
      // The SDK can still be in a long poll when a send rejects the binding.
      const unsubscribe = service.store.subscribe(() => {
        if (!signal.aborted && blocked()) {
          try { expire(); } finally { void poller?.stop().catch(() => {}); }
        }
      });
      const done = (async () => {
        try {
          for (const pause of [0, 500, 2000]) {
            if (signal.aborted || expired || vault.failed || blocked()) break;
            if (pause) await delay(pause, undefined, {signal});
            if (signal.aborted || expired || vault.failed || blocked()) break;
            observe("recovering");
            poller = listenPersonal(service,account,auth,api,{context:vault.context,available});
            try { await poller.done; } catch { /* A failed poll closes its own barrier. */ }
            poller = undefined;
            if (!signal.aborted) observe(expired ? "expired" : "offline");
          }
        } catch {
          if (!signal.aborted) observe(expired ? "expired" : "offline");
        } finally { unsubscribe(); }
      })();
      return {
        done,
        async stop() {
          retry.abort();
          await poller?.stop().catch(() => {});
          await done;
        },
      };
    },
  };
}
