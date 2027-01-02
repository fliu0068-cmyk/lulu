// Test-only OpenClaw channel plugin for the E handoff/recovery harness.
//
// It registers the production channel id `openclaw-weixin` so the real Lulu
// plugin's config/route checks are exercised unchanged, but its outbound
// adapter talks only to a loopback fake transport. It is never loaded by a
// product profile and never contacts WeChat. No account/token is real.
const channelId = "openclaw-weixin";
const accountDefault = "fake-account";

export default {
  id: "wechat-e-fake",
  name: "WeChat E synthetic channel",
  description: "Synthetic channel reaching a loopback fake transport for the E harness.",
  register(api) {
    const transport = process.env.LULU_E_TRANSPORT_URL;
    if (typeof transport !== "string" || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(transport)) {
      throw Error("The WeChat E fake channel requires a loopback transport URL.");
    }
    const holdBeforeTransport = process.env.LULU_E_HOLD_BEFORE_TRANSPORT === "1";
    const accountId = process.env.LULU_E_ACCOUNT_ID ?? accountDefault;

    async function send(ctx) {
      const body = {
        to: ctx.to,
        text: ctx.text ?? "",
        accountId: ctx.accountId ?? null,
        threadId: ctx.threadId ?? null,
        deliveryQueueId: ctx.deliveryQueueId ?? null,
        deliveryPartIndex: ctx.deliveryPartIndex ?? null,
        deliveryPartCount: ctx.deliveryPartCount ?? null,
        preparedMessageId: ctx.preparedMessageId ?? null,
        replyToId: ctx.replyToId ?? null,
        sessionKey: ctx.sessionKey ?? null,
        messageId: ctx.messageId ?? null,
        ctxKeys: Object.keys(ctx).toSorted(),
      };
      if (holdBeforeTransport) {
        // Signal that the adapter was invoked; the harness can SIGKILL the
        // host before the loopback transport call, leaving a durable unknown.
        await fetch(transport + "/entered", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        });
        await new Promise(() => {});
      }
      const response = await fetch(transport + "/send", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await response.json();
      if (data.throwWith) {
        const error = Error(data.throwWith.message ?? "synthetic channel failure");
        for (const [key, value] of Object.entries(data.throwWith)) if (key !== "message") error[key] = value;
        throw error;
      }
      if (data.throw) throw Error(data.throw);
      return data.result;
    }

    const channel = {
      id: channelId,
      meta: {
        id: channelId, label: "Weixin (synthetic E)", selectionLabel: "Weixin (synthetic E)",
        docsPath: "/channels/openclaw-weixin", blurb: "Test-only synthetic channel.", order: 75,
      },
      capabilities: { chatTypes: ["direct"] },
      config: {
        listAccountIds: () => [accountId],
        resolveAccount: (_cfg, id) => ({
          accountId: id ?? accountId, name: "fake", enabled: true, configured: true,
        }),
        isConfigured: () => true,
        describeAccount: (account) => ({
          accountId: account.accountId, name: account.name, enabled: account.enabled, configured: account.configured,
        }),
      },
      outbound: {
        deliveryMode: "direct",
        sendText: send,
        sendMedia: send,
      },
      gateway: { startAccount: async () => {} },
      status: {
        defaultRuntime: { accountId, lastError: null, lastInboundAt: null, lastOutboundAt: null },
        collectStatusIssues: () => [],
        buildChannelSummary: () => ({ configured: true, lastError: null, lastInboundAt: null, lastOutboundAt: null }),
        buildAccountSnapshot: ({ account }) => ({
          accountId: account.accountId, enabled: true, configured: true,
        }),
      },
    };
    api.registerChannel({ plugin: channel });
  },
};
