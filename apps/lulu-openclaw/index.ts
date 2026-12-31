import { definePluginEntry, type OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { OpeningBook } from "./core/index.ts";
import { config, configSchema, main, sessionKey, version } from "./src/config.ts";
import { pdfTool } from "./src/desktop.ts";
import { installReminders } from "./src/reminder.ts";
import { noteTool } from "./src/notes.ts";
import { serviceReadiness } from "./src/readiness.ts";
import { model } from "./src/model.ts";
import { guardedRead, research } from "./src/research.ts";
import { PublicationBook } from "./src/publication/index.ts";
import { openClawPublication, publicationRecheck, researchSourceResolver } from "./src/publication/index.ts";
import { approvedRoute, Service, type ServiceOptions } from "./src/service.ts";

export function register(api: OpenClawPluginApi) {
  const c = config(api.pluginConfig);
  if (!c || !["full", "tool-discovery"].includes(api.registrationMode)) return;
  if (api.runtime.version !== version) throw Error("Lulu requires the tested OpenClaw runtime " + version);
  const runtime = api.runtime;
  let service: Service | undefined;
  api.registerTool({
    contextVersion: 2,
    create: (ctx) => noteTool(ctx, (run, session) => service?.reminderTurn(run, session)),
  }, { name: "lulu_owner_note", optional: true });
  if (c.macNodeId) {
    const id = c.macNodeId;
    api.registerTool({
      contextVersion: 2,
      create: (ctx) => pdfTool(ctx, id, runtime.nodes, (run, session) => service?.allowed(run, session) ?? false),
    }, { name: "lulu_find_pdf", optional: true });
  }
  if (api.registrationMode !== "full") return;
  const mark = serviceReadiness(c);
  installReminders(api, c, (run, session) => service?.reminderTurn(run, session),
    ok => mark("reminders", ok));
  // OpenClaw's overflow recovery bypasses both maxRetries and compaction.enabled.
  // It can summarize twice and then replay an unanswered owner request.
  api.on("before_model_request", (event, ctx) => {
    if (event.requestKind === "compaction" && ctx.sessionKey === sessionKey && ctx.trigger === "overflow") {
      api.logger.info("lulu:overflow-replay-blocked");
      throw Error("Context full. Do not replay this message. Review the session before compacting it.");
    }
  });
  api.registerService({
    id: "lulu", apiVersion: 2,
    start({ scheduler, stateDir, logger }) {
      mark("conversation", false);
      service?.close();
      const system = runtime.system;
      const sources = c.publicSources ?? [];
      // Temporary provisioning surface until the layer-10 configuration
      // (W12) exists. Default off: without these variables the preview path
      // and its storage are unchanged.
      const layer10Dir = process.env.LULU_LAYER10_STORE_DIR?.trim();
      const layer10On = process.env.LULU_LAYER10 === "1" || !!layer10Dir;
      const layer10 = layer10On ? {
        ...(layer10Dir ? { root: layer10Dir } : {}),
        create: process.env.LULU_LAYER10_PROVISION === "1",
      } : undefined;
      // W11 publication is a separate explicit opt-in. External WeChat delivery
      // stays closed; only the main-session native opening is wired here.
      const publicationOn = process.env.LULU_LAYER10_PUBLICATION === "1";
      const serviceOptions: ServiceOptions = {
        ...(layer10 ? { layer10 } : {}),
        ...(publicationOn && layer10 && sources.length > 0 ? {
          publication: {
            intervalMinutes: 30,
            create: (env) => {
              const bindings = openClawPublication({
                config: c,
                now: env.now,
                capture: (params) => system.captureSessionGeneration(params),
                session: (params) => runtime.agent.session.getSessionEntryAsync(params),
                post: (params) => system.postSessionNotice(params),
                approvedRoute,
              });
              // The W10 comparison prompt is host-owned and is not part of
              // W11. Without injected host ports `cycle` blocks with
              // `attention_unknown` before any model call; W12/W13 can inject
              // the authenticated host prompt and timing.
              const openings = new OpeningBook({
                store: env.store,
                now: env.now,
                controls: env.controls,
                rules: { timeZone: "Asia/Shanghai" },
              });
              const publisher = new PublicationBook({
                store: env.store,
                now: env.now,
                openings,
                controls: env.controls,
                host: bindings.host,
                model: env.model,
                recheck: publicationRecheck({
                  store: env.store, controls: env.controls, now: env.now, sources,
                }),
                resolveSource: researchSourceResolver(env.store),
                timing: bindings.timing,
                externalDelivery: "closed",
                ...(c.weixin ? {
                  owner: { senderId: c.weixin.senderId, channel: c.weixin.channel, accountId: c.weixin.accountId },
                } : {}),
              });
              return {
                openings,
                publisher: {
                  publish: (proposal, input) => publisher.publish(proposal.proposalId, { signal: input?.signal }),
                  reconcile: (signal) => publisher.reconcile(undefined, signal),
                  resolveReference: (input) => publisher.resolveReference(input),
                },
              };
            },
          },
        } : {}),
      };
      service = new Service(c, {
        directory: stateDir, signal: scheduler.signal, now: () => scheduler.now(),
        schedule: (job) => { scheduler.schedule(job); },
        log: (event) => logger.info("lulu:" + event),
        capture: (params) => system.captureSessionGeneration(params),
        session: (params) => runtime.agent.session.getSessionEntryAsync(params),
        post: (params) => system.postSessionNotice(params),
        model: model((p) => runtime.llm.complete(p),
          () => runtime.modelConfig.resolveDefaultModelForAgent({ cfg: api.config, agentId: main.agentId })),
        ...(sources.length ? {
          research: research(sources, (params) => runtime.webSearch.search({ ...params, config: api.config })),
          recheck: guardedRead,
        } : {}),
      }, serviceOptions);
      mark("conversation", true);
      logger.info("lulu:ready:" + (c.proactive ? "initiative" : "chat"));
    },
    stop() {
      mark("conversation", false);
      service?.close();
      service = undefined;
    },
  });
  api.on("before_model_resolve", (_event, ctx) => {
    if (ctx.sessionKey === sessionKey) return { fallbacksOverride: [] };
  });
  api.on("before_dispatch", (event, ctx) => { service?.stage(event, ctx); });
  api.on("before_prompt_build", (event, ctx) => service?.prepare(event, ctx));
  api.on("agent_end", (event, ctx) => service?.finish(event, ctx));
  api.on("before_reset", (_event, ctx) => {
    if (ctx.sessionKey === sessionKey) service?.reset();
  });
}

export default definePluginEntry({
  id: "lulu",
  name: "Lulu",
  description: "An owner-bound pet and optional proactive conversations.",
  configSchema: () => configSchema,
  register,
});
