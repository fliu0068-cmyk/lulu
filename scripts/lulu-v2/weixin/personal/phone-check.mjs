// Narrow live check. The caller supplies an already verified, exclusive test login.
// No history import, model request, durable account store or repeated submission.
import { inbound, serverId } from "../bridge.mjs";
import { personalChannel } from "../personal-channel.mjs";
import { pollPage, validateLogin } from "./listener.mjs";

export const phrase = "噜噜接力测试";
export const response = "噜噜已收到接力测试。这是一次连接测试，测试结束。";

export async function checkPhone(PersonalService, credentials, api, signal, notify = () => {}) {
  const auth = validateLogin(credentials);
  const { baseUrl, token } = auth;
  const account = { owner: "phone-check", sender: auth.owner, bot: auth.bot, generation: 1 };
  const since = Date.now();
  const service = new PersonalService({ path: ":memory:", conversation: async () => response });
  let channel;
  let submitted = false;
  try {
    service.inbox.bind(account, since);
    channel = personalChannel(service, account, {
      async send({ signal: part, body }) {
        const msg = body.msg;
        if (submitted || msg.to_user_id !== auth.owner || msg.item_list.length !== 1 ||
          msg.item_list[0].text_item?.text !== response) throw Error("invalid reply");
        const abortSignal = AbortSignal.any([signal, part]);
        abortSignal.throwIfAborted();
        submitted = true;
        return api.sendPersonalText({ baseUrl, token, body, abortSignal });
      },
    });
    notify("listening");
    for (let i = 0; i < 40; i++) {
      signal.throwIfAborted();
      const previous = service.inbox.cursor(account.owner);
      const raw = await api.getUpdates({ baseUrl, token, get_updates_buf: previous,
        timeoutMs: 55000, abortSignal: signal });
      signal.throwIfAborted();
      const page = pollPage(raw, previous, false);
      const now = Date.now();
      const match = page.messages.find((m) => {
        const item = inbound(m, { owner: auth.owner, bot: auth.bot, since }, now);
        if (!item || item.text !== phrase || !serverId(m.message_id) || m.to_user_id !== auth.bot ||
          item.at < since || item.at > now || Object.hasOwn(m.item_list[0], "ref_msg") ||
          typeof m.context_token !== "string" || !m.context_token.trim()) return false;
        return true;
      });
      channel.receive({ previous, ...page, messages: match ? [match] : [] });
      if (!match) continue;
      notify("received");
      await service.idle(account.owner);
      const history = service.timeline.page(account.owner, 0).messages;
      if (history.length !== 2 || history[0].text !== phrase || history[1].text !== response ||
        history[1].replyTo !== history[0].id) throw Error("unexpected check result");
      signal.throwIfAborted();
      await channel.flush();
      const [part] = service.delivery.parts(account.owner, history[1].id);
      return { submitted, state: part?.state ?? "unknown", providerId: !!part?.serverId };
    }
    throw Error("poll limit");
  } finally {
    channel?.close();
    service.close();
  }
}
