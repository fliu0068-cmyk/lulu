// E2E-LULU-HERDER-STOP. Real Herder loop and request, scripted model and host boundaries.
import { setImmediate as nextTick } from "node:timers/promises";
import {
  fauxToolCall as call,
  registerFauxProvider,
  fauxAssistantMessage as reply,
  streamSimple,
} from "@earendil-works/pi-ai/compat";
import { afterEach, expect, it, vi } from "vitest";
import type { HerdContext } from "../../core/src/herd-context.ts";
import { OwnerRequest } from "../../core/src/request-lifecycle.ts";
import { Herder, type HerderOptions, PENDING_STATE_KEY } from "../src/herder.ts";
import { fakeHost, task } from "./helpers.ts";

const finish: (() => void)[] = [];
afterEach(() => {
  for (const f of finish.splice(0)) f();
});

const batch = (...calls: ReturnType<typeof call>[]) => reply(calls, { stopReason: "toolUse" });
const handOff = () => call("session_prompt", { task: "aaaaaaaa", text: "检查页面" });
const endOther = () => call("session_end", { task: "bbbbbbbb" });
const transient = () => reply("", { stopReason: "error", errorMessage: "503 busy" });

function setup(
  options: Partial<HerderOptions> = {},
  configure?: (host: HerderOptions["host"]) => void,
) {
  const provider = registerFauxProvider();
  finish.push(() => provider.unregister());
  const { host, rec } = fakeHost({ tasks: [task("aaaaaaaa", "页面"), task("bbbbbbbb", "测试")] });
  configure?.(host);
  const binding = { ownerId: "owner" };
  // This request has no worker. Only its binding and its terminal state are needed here.
  const ctx = { opts: { binding, locale: "zh-CN" } } as HerdContext;
  const request = new OwnerRequest(ctx, "weixin");
  const stream = vi.fn(streamSimple);
  const herder = new Herder({
    host,
    model: provider.getModel(),
    streamFn: stream,
    sleep: async () => {},
    ...options,
  });
  const send = async (current = request, words = "检查页面") => {
    herder.ownerMessage(words, [], false, undefined, current.surface, undefined, current);
    await herder.idle();
  };
  return { host, rec, provider, send, ctx, request, stream, binding, herder };
}

it.each([
  "deny",
  "cancel",
  "timeout",
  "skip",
  "delivery",
  "rule",
  "page-failed",
  "revision-failed",
] as const)("does not run a later action or ask the model again after %s", async (reason) => {
  const { host, rec, provider, send, ctx, request, stream } = setup();
  const dispatch = host.promptTask;
  host.promptTask = async (...args) => {
    const result = await dispatch(...args);
    await nextTick();
    request.close(reason);
    return result;
  };
  provider.setResponses([batch(handOff(), endOther()), reply("已继续"), reply("下一轮")]);
  await send();
  expect(rec.prompted).toHaveLength(1);
  expect(rec.ended).toEqual([]);
  expect(stream).toHaveBeenCalledTimes(1);
  expect(rec.said).toEqual([]);
  expect(rec.alerts).toEqual([]);
  // A new request is independent. The worker owns the previous stop report.
  provider.setResponses([batch(endOther()), reply("已处理")]);
  await send(new OwnerRequest(ctx, "desktop"));
  expect(rec.ended).toEqual(["bbbbbbbb"]);
  expect(stream).toHaveBeenCalledTimes(3);
});

it("checks again after a synchronous refusal and before renaming the task", async () => {
  const { host, rec, provider, send, request, stream } = setup();
  host.promptTask = async (taskId) => {
    request.close("deny");
    return { status: "accepted", taskId };
  };
  provider.setResponses([
    batch(
      call("session_prompt", { task: "aaaaaaaa", text: "检查页面", name: "新名称" }),
      endOther(),
    ),
    reply("已接单"),
  ]);
  await send();
  expect(request.reason).toBe("deny");
  expect(rec.renamed).toEqual([]);
  expect(rec.ended).toEqual([]);
  expect(stream).toHaveBeenCalledTimes(1);
});

it("rechecks pairing after the tool guard, before the effect", async () => {
  const { host, rec, provider, send, binding, request, stream } = setup();
  const audit = host.audit;
  host.audit = (type, data) => {
    audit(type, data);
    if (type === "herder.tool")
      queueMicrotask(() => {
        binding.ownerId = "other";
      });
  };
  provider.setResponses([batch(endOther()), reply("已处理")]);
  await send();
  expect(rec.ended).toEqual([]);
  expect(request.reason).toBe("binding");
  expect(rec.said).toEqual([]);
  expect(stream).toHaveBeenCalledTimes(1);
});

it("does not begin an already cancelled job or publish text returned after pairing loss", async () => {
  const { rec, provider, send, binding, ctx, request, stream } = setup();
  request.close("cancel");
  provider.setResponses([reply("过期回复")]);
  await send();
  expect(stream).not.toHaveBeenCalled();
  provider.setResponses([
    () => {
      binding.ownerId = "other";
      return reply("过期回复");
    },
  ]);
  await send(new OwnerRequest(ctx, "weixin"));
  expect(stream).toHaveBeenCalledTimes(1);
  expect(rec.said).toEqual([]);
  expect(JSON.stringify(rec.log)).not.toContain("过期回复");
});

it("stops retrying during backoff, before a fallback or a held card", async () => {
  const sleep = vi.fn(async () => {
    request.close("cancel");
  });
  const { rec, provider, send, request, stream } = setup({ sleep });
  provider.setResponses([transient(), reply("已接单")]);
  await send();
  expect(sleep).toHaveBeenCalledTimes(1);
  expect(stream).toHaveBeenCalledTimes(1);
  expect(rec.said).toEqual([]);
  expect(rec.alerts).toEqual([]);
});

it.each([true, false])(
  "waits for admission before another effect, including a fast finish (%s)",
  async (done) => {
    const { host, rec, provider, send, request, stream } = setup();
    const order: string[] = [];
    host.promptTask = async (taskId) => {
      await nextTick();
      order.push("admitted");
      if (done) request.close("finished");
      return { status: "accepted", taskId };
    };
    host.endTask = async () => {
      order.push("ended");
    };
    provider.setResponses([batch(handOff(), endOther()), reply("已接单")]);
    await send();
    expect(order).toEqual(["admitted", "ended"]);
    expect(stream).toHaveBeenCalledTimes(2);
    expect(rec.said).toHaveLength(1);
  },
);

it("keeps independent public page reads concurrent and allows bounded transient recovery", async () => {
  let active = 0,
    peak = 0;
  const fetch = vi.fn(async () => {
    peak = Math.max(peak, ++active);
    await nextTick();
    active--;
    return new Response("<p>test</p>", { headers: { "content-type": "text/html" } });
  });
  const { provider, send, stream, rec } = setup({
    lookup: { fetch, resolve: async () => ["93.184.216.34"] },
  });
  provider.setResponses([
    batch(
      call("web_read", { url: "https://example.com/one" }),
      call("web_read", { url: "https://example.com/two" }),
    ),
    transient(),
    reply("已查阅"),
  ]);
  await send();
  expect(peak).toBe(2);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(stream).toHaveBeenCalledTimes(3);
  expect(rec.said).toEqual(["已查阅"]);
});

it("keeps a held request cancellable without giving it fresh owner authority", async () => {
  const { provider, herder, send, request, stream, rec } = setup({ retryDelaysMs: [] });
  provider.setResponses([transient(), batch(endOther()), reply("这一轮不该恢复")]);
  await send();
  expect(rec.alerts).toHaveLength(1);
  expect(rec.state.get(PENDING_STATE_KEY)).toHaveLength(1);
  request.close("cancel");
  herder.retry();
  await herder.idle();
  expect(rec.ended).toEqual([]);
  expect(stream).toHaveBeenCalledTimes(1);
  expect(rec.state.get(PENDING_STATE_KEY)).toEqual([]);
});

it("cancels between context preparation and opening the model stream", async () => {
  const { request, stream, provider, send, rec } = setup({
    getApiKey: async () => {
      await nextTick();
      request.close("deny");
      return undefined;
    },
  });
  provider.setResponses([reply("stale")]);
  await send();
  expect(stream).not.toHaveBeenCalled();
  expect(rec.alerts).toEqual([]);
  expect(rec.said).toEqual([]);
});

it("never repeats an unanswered connection request after a model error", async () => {
  const open = vi.fn(async () => "opened");
  const { provider, send, rec, stream } = setup({}, (host) => {
    host.catalog = () => undefined;
    host.openConnection = open;
  });
  const ask = () => batch(call("connection_open", { connection: "小红书", why: "read a note" }));
  provider.setResponses([ask(), transient(), ask(), reply("继续")]);
  await send();
  expect(rec.asked).toHaveLength(1);
  expect(open).not.toHaveBeenCalled();
  expect(stream).toHaveBeenCalledTimes(2);
  expect(rec.alerts).toHaveLength(1);
  expect(rec.state.get(PENDING_STATE_KEY)).toEqual([]);
});

it("retires stopped work from restart state while its provider is still pending", async () => {
  const { host, provider, herder, rec, request, stream, ctx } = setup();
  const barrier = () => {
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const gate = barrier();
  const started = barrier();
  provider.setResponses([
    async () => {
      started.resolve();
      await gate.promise;
      return reply("不会再办");
    },
  ]);
  herder.ownerMessage("已取消的请求", [], false, undefined, "weixin", undefined, request);
  await started.promise;
  herder.ownerMessage(
    "另一条尚未处理的消息",
    [],
    false,
    undefined,
    "weixin",
    undefined,
    new OwnerRequest(ctx, "weixin"),
  );
  request.close("deny");
  const pending = rec.state.get(PENDING_STATE_KEY);
  const stopping = herder.stop();
  gate.resolve();
  await stopping;
  expect(pending).toMatchObject([{ text: "另一条尚未处理的消息" }]);
  expect(rec.state.get(PENDING_STATE_KEY)).toEqual(pending);
  provider.setResponses([reply("只接续另一条")]);
  const next = new Herder({ host, model: provider.getModel(), streamFn: stream });
  next.resume();
  await next.idle();
  expect(stream).toHaveBeenCalledTimes(2);
  expect(rec.said).toEqual(["只接续另一条"]);
  expect(rec.state.get(PENDING_STATE_KEY)).toEqual([]);
});

it("does not reopen an app with an unknown result when the next model call fails", async () => {
  const open = vi.fn(async () => {
    throw Error("missing result");
  });
  const { provider, send, rec, stream, ctx, request } = setup({}, (host) => {
    host.catalog = () => undefined;
    host.openConnection = open;
  });
  const connect = (why?: string) =>
    batch(
      call("connection_open", {
        connection: "小红书",
        ...(why ? { why } : {}),
      }),
    );
  provider.setResponses([connect("read a note"), reply("等待决定")]);
  await send(request, "申请打开小红书");
  expect(rec.asked).toHaveLength(1);
  expect(open).not.toHaveBeenCalled();
  provider.setResponses([connect(), transient(), connect(), reply("已打开")]);
  await send(new OwnerRequest(ctx, "weixin"), "打开");
  expect(open).toHaveBeenCalledTimes(1);
  expect(stream).toHaveBeenCalledTimes(4);
  expect(rec.alerts).toHaveLength(1);
  expect(rec.alerts[0]?.text).toMatch(/未自动重试.*应用连接/u);
  expect(rec.alerts[0]?.text).not.toMatch(/余额|密钥/u);
  expect(rec.said).not.toContain("已打开");
  expect(rec.state.get(PENDING_STATE_KEY)).toEqual([]);
});
