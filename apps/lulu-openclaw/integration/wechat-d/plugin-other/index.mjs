// Non-Lulu test-only plugin. Its notices must keep the locked host behavior
// under the isolated Lulu-only patch (automatic recovery still happens).
const pluginId = "wechat-d-other";

export default {
  id: pluginId,
  name: "WeChat D non-Lulu probe",
  description: "Synthetic non-Lulu notice source for the WeChat D patch scope proof.",
  register(api) {
    api.registerGatewayMethod("wechat-d-other.notice", async ({ params, respond }) => {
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
  },
};
