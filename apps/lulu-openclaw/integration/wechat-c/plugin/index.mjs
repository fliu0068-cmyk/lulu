// Test-only OpenClaw plugin for the WeChat reliability harness.
//
// It calls the locked host's real plugin runtime `postSessionNotice` and
// registers a synthetic channel whose outbound adapter talks only to the
// loopback transport in the test process. It is never loaded by a product
// profile and never contacts WeChat.
import { readFile } from "node:fs/promises";

const channelId = "wechat-c-fake";
const pluginId = "wechat-c-probe";

export default {
  id: pluginId,
  name: "WeChat C probe harness",
  description: "Synthetic channel and session-notice driver for the WeChat reliability harness.",
  register(api) {
    const cfg = api.pluginConfig ?? {};
    const transport = cfg.transportUrl;
    if (typeof transport !== "string" || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(transport)) {
      throw Error("The WeChat C probe requires a loopback transport URL.");
    }
    const guardFile = typeof cfg.guardFile === "string" ? cfg.guardFile : undefined;
    const holdBeforeTransport = cfg.holdBeforeTransport === true;
    // The chunk limit is read by the host from channels.<id>.textChunkLimit,
    // not from this plugin; this constant only documents that discovery.
    void cfg.textChunkLimit;

    async function guarded(ctx) {
      if (!guardFile) return;
      const current = JSON.parse(await readFile(guardFile, "utf8"));
      if (current.accountId !== ctx.accountId || current.to !== ctx.to || ctx.threadId != null) {
        throw Error("Weixin recipient or account mismatch.");
      }
    }

    async function send(ctx) {
      await guarded(ctx);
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
        ctxKeys: Object.keys(ctx).toSorted(),
      };
      if (holdBeforeTransport) {
        // Signal the harness that the channel adapter was invoked. The harness
        // kills the host here, before the synthetic transport is called.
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
        id: channelId, label: "WeChat C fake", selectionLabel: "WeChat C fake",
        docsPath: "/channels/wechat-c-fake", blurb: "Test-only synthetic channel.", order: 999,
      },
      capabilities: { chatTypes: ["direct"] },
      config: {
        listAccountIds: () => ["fake-account"],
        // resolveAccount is called by the host for the delivery context's
        // accountId; the synthetic account is configured but never started.
        resolveAccount: (_cfg, accountId) => ({
          accountId: accountId ?? "fake-account", name: "fake", enabled: true, configured: true,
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
        defaultRuntime: { accountId: "fake-account", lastError: null, lastInboundAt: null, lastOutboundAt: null },
        collectStatusIssues: () => [],
        buildChannelSummary: () => ({ configured: true, lastError: null, lastInboundAt: null, lastOutboundAt: null }),
        buildAccountSnapshot: ({ account }) => ({
          accountId: account.accountId, enabled: true, configured: true,
        }),
      },
    };
    api.registerChannel({ plugin: channel });

    // Gateway method handlers run with this plugin's runtime scope, which is
    // what the locked host requires before postSessionNotice can be called.
    api.registerGatewayMethod("wechat-c.notice", async ({ params, respond }) => {
      try {
        if (!params || typeof params.idempotencyKey !== "string" || !params.notice || typeof params.notice !== "object") {
          throw Error("idempotencyKey and notice are required");
        }
        const generation = params.generation ?? await api.runtime.system.captureSessionGeneration({
          agentId: "main", sessionKey: "agent:main:main",
        });
        if (!generation) throw Error("No current session generation");
        const deliver = params.deliver === undefined ? undefined
          : { ...(Array.isArray(params.skipChannels) ? { skipChannels: params.skipChannels } : {}) };
        const receipt = await api.runtime.system.postSessionNotice({
          generation,
          idempotencyKey: params.idempotencyKey,
          notice: params.notice,
          ...(params.systemEvent !== undefined ? { systemEvent: params.systemEvent } : {}),
          ...(deliver !== undefined ? { deliver } : {}),
        });
        respond(true, receipt);
      } catch (error) {
        respond(false, undefined, { code: "UNAVAILABLE", message: String(error?.stack ?? error) });
      }
    });
    api.registerGatewayMethod("wechat-c.capture", async ({ respond }) => {
      try {
        const generation = await api.runtime.system.captureSessionGeneration({
          agentId: "main", sessionKey: "agent:main:main",
        });
        respond(true, { generation });
      } catch (error) {
        respond(false, undefined, { code: "UNAVAILABLE", message: String(error?.stack ?? error) });
      }
    });
    api.registerGatewayMethod("wechat-c.ping", async ({ respond }) => respond(true, { pluginId, channelId }));
  },
};
