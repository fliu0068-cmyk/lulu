import { randomBytes } from "node:crypto";
import { normalizeContext } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { tokenPlanModel } from "../src/host-model.ts";
import { appointmentInterpreter } from "../src/managed-capabilities.ts";
import { createMemoryExtractor } from "../src/memory-model.ts";
import { profileResearch } from "../src/profile-model.ts";
import { sourceCatalogue } from "../src/profile-sources.ts";
import { publicGoal } from "../src/public-evidence.ts";
import { PersonalService } from "../src/run.ts";
import type { Message } from "../src/types.ts";

const key = `sk-sp-${randomBytes(18).toString("hex")}`;
const endpoint =
  "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions";

function completion(content: string) {
  const data = JSON.stringify({
    id: "chatcmpl-fixture",
    object: "chat.completion.chunk",
    model: "deepseek-v4.1-flash-1214",
    choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }],
  });
  return new Response(`data: ${data}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

test("TokenPlan uses one bounded Token Plan stream with the read-only tools", async () => {
  let claimed = 0;
  const calls: Request[] = [];
  const model = await tokenPlanModel(
    key,
    128,
    () => claimed++,
    async (input, init) => {
      calls.push(new Request(input, init));
      return completion("合成答复");
    },
  );
  const service = new PersonalService({ path: ":memory:", model });
  try {
    const owner = "local-deepseek-flash";
    service.store.ensure(owner);
    const session = service.devices.pair(service.devices.invite(owner));
    service.devices.send(session.token, { requestId: "one", text: "测试回复" });
    await service.idle(owner);
    expect(claimed).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(endpoint);
    expect(calls[0].redirect).toBe("error");
    expect(calls[0].headers.get("authorization") === `Bearer ${key}`).toBe(true);
    const body = await calls[0].json();
    expect(JSON.stringify(body).includes(key)).toBe(false);
    expect(body).toMatchObject({
      model: "deepseek-v4.1-flash-1214",
      stream: true,
      max_tokens: 128,
      enable_thinking: false,
    });
    for (const field of ["thinking", "reasoning_effort", "store", "max_completion_tokens"]) {
      expect(body).not.toHaveProperty(field);
    }
    expect(body.messages[0].role).toBe("system");
    expect(body.tools.map((t: { function: { name: string } }) => t.function.name).sort()).toEqual([
      "lookup_artifacts",
      "lookup_history",
    ]);
    expect(service.devices.history(session.token, 0).messages.at(-1)?.text).toBe("合成答复");
  } finally {
    service.close();
  }
});

test("TokenPlan rejects non-plan keys, mismatched requests and invalid limits before spending", async () => {
  for (const bad of ["", "not-a-plan-key", `sk-${randomBytes(12).toString("hex")}`])
    await expect(tokenPlanModel(bad, 128, () => {})).rejects.toThrow("model");
  for (const cap of [0, 2049, 0.1])
    await expect(tokenPlanModel(key, cap, () => {})).rejects.toThrow("model");
  let calls = 0;
  const { model, streamFn } = await tokenPlanModel(
    key,
    128,
    () => calls++,
    async () => {
      calls++;
      return completion("unexpected");
    },
  );
  for (const change of [
    { id: "deepseek-flash" },
    { baseUrl: "https://example.invalid" },
    { provider: "deepseek" },
  ])
    expect(() => streamFn({ ...model, ...change }, normalizeContext({ messages: [] }))).toThrow(
      "mismatch",
    );
  expect(calls).toBe(0);
});

test("the same selected model handles reminders, memory and a public research decision", async () => {
  const replies = ['{"op":"unrelated"}', "null", "null"];
  const calls: Request[] = [];
  let claimed = 0;
  const selection = await tokenPlanModel(
    key,
    2048,
    () => claimed++,
    async (input, init) => {
      calls.push(new Request(input, init));
      return completion(replies.shift() ?? "unexpected");
    },
  );
  const signal = new AbortController().signal;
  const input: Message = {
    id: "msg",
    owner: "private-owner",
    seq: 1,
    version: 1,
    at: Date.now(),
    source: "weixin",
    role: "owner",
    text: "最近在了解天文观测",
  };
  const zone = "Asia/Shanghai";
  expect(await appointmentInterpreter(selection)({ input, zone, targets: [], signal })).toEqual({
    op: "unrelated",
  });
  expect(await createMemoryExtractor(selection, true)(input, signal)).toEqual({});
  const research = profileResearch(
    selection,
    zone,
    sourceCatalogue({ mode: "public-web" }),
    () => true,
  );
  const goal = publicGoal({ question: { subject: "天文观测", fields: [], publication: true } });
  if (!goal || !research.investigation) throw Error("missing fixture goal");
  expect(
    await research.investigation.choose(
      { goal, tools: ["search"], leads: [], unresolved: [], sources: [] },
      signal,
    ),
  ).toBeNull();
  expect(claimed).toBe(3);
  expect(calls).toHaveLength(3);
  for (const [i, req] of calls.entries()) {
    expect(req.url).toBe(endpoint);
    expect(req.headers.get("authorization") === `Bearer ${key}`).toBe(true);
    const body = await req.json();
    expect(body).toMatchObject({
      model: "deepseek-v4.1-flash-1214",
      max_tokens: [768, 768, 1536][i],
      stream: true,
    });
    expect(body.tools).toBeUndefined();
    expect(JSON.stringify(body).includes(input.owner)).toBe(false);
  }
});

test("a streamed tool turn stays on Token Plan and each continuation consumes one attempt", async () => {
  let claims = 0;
  const calls: Request[] = [];
  const model = await tokenPlanModel(
    key,
    2048,
    () => claims++,
    async (input, init) => {
      calls.push(new Request(input, init));
      if (calls.length > 1) return completion("已有记录已核对");
      const chunk = (delta: object, finish_reason: string | null) =>
        "data: " +
        JSON.stringify({
          id: "chatcmpl-tools",
          object: "chat.completion.chunk",
          model: "deepseek-v4.1-flash-1214",
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        "\n\n";
      return new Response(
        chunk(
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "lookup_history", arguments: '{"query":' },
              },
            ],
          },
          null,
        ) +
          chunk({ tool_calls: [{ index: 0, function: { arguments: '"note"}' } }] }, null) +
          chunk({}, "tool_calls") +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  );
  const service = new PersonalService({ path: ":memory:", model });
  try {
    const owner = "local-deepseek-flash";
    service.store.ensure(owner);
    const session = service.devices.pair(service.devices.invite(owner));
    service.devices.send(session.token, { requestId: "tool", text: "找一下 note" });
    await service.idle(owner);
    expect(claims).toBe(2);
    expect(calls.map((q) => q.url)).toEqual([endpoint, endpoint]);
    const second = await calls[1].json();
    expect(second.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_1" });
    expect(service.devices.history(session.token, 0).messages.at(-1)?.text).toBe("已有记录已核对");
  } finally {
    service.close();
  }
});
