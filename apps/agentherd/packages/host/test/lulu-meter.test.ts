import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@agentherd/core";
import { expect, it } from "vitest";
import { localDate } from "../src/api.ts";
import { readConfig, writeConfig } from "../src/config.ts";
import { Host } from "../src/host.ts";

it("combines numeric usage by day without injecting voice turns into model history", () => {
  const db = Store.open(":memory:");
  try {
    const h = db.herder;
    h.meter("voice", { tokens: 17, cost: 0.4, failed: false });
    h.meter("voice", { tokens: 0, cost: 0, failed: true });
    h.meter("background", { tokens: 4, cost: 0.25, failed: false });
    const at = new Date().toISOString();
    for (const model of ["weixin/test", "test"])
      h.addRequest({
        at,
        model,
        input: 2,
        output: 3,
        cacheRead: 4,
        cacheWrite: 5,
        tokens: 11,
        cost: 0.02,
      });
    const rows = h.meterRows(localDate(Date.now()));
    expect(rows).toHaveLength(4);
    expect(rows.find((r) => r.source === "voice")).toMatchObject({
      tokens: 17,
      cost: 0.4,
      unknown: 1,
      requests: 2,
      failed: 1,
    });
    expect(rows.find((r) => r.source === "weixin")?.tokens).toBe(14);
    expect(h.requestDays().total.requests).toBe(2);
    expect(h.meterRows("2999-01-01")).toEqual([]);
  } finally {
    db.close();
  }
});
it("keeps voice tool-free over loopback, enforces a persisted budget and leaves local commands usable", async () => {
  const home = mkdtempSync(join(tmpdir(), "lulu-voice-"));
  const requests: string[] = [];
  const server = createServer((req, res) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => {
      requests.push(data);
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const [delta, finish_reason] of [
        [{ role: "assistant", content: "测试回复" }, null],
        [{}, "stop"],
      ])
        res.write(
          "data: " +
            JSON.stringify({
              id: "1",
              model: "mock",
              object: "chat.completion.chunk",
              created: 1,
              choices: [{ index: 0, delta, finish_reason }],
            }) +
            "\n\n",
        );
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  const host = new Host({
    home,
    userHome: home,
    localDefault: true,
    env: {},
    profiles: () => [],
    secrets: { get: () => undefined, set() {}, delete() {} },
    createChannel: () => {
      throw Error();
    },
  });
  try {
    await host.start();
    writeConfig(home, {
      ...readConfig(home),
      models: {
        services: [
          {
            id: "mock",
            name: "Mock",
            kind: "openai-compatible",
            baseUrl: "http://127.0.0.1:" + address.port + "/v1",
            models: ["mock"],
          },
        ],
        roles: { herder: { serviceId: "mock", model: "mock" } },
      },
    });
    await expect(host.voiceReply("问题", ["无配对"])).rejects.toThrow();
    expect(await host.voiceReply("/打开应用 计算器", ["一", "二"])).toBe("测试回复");
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0]).tools?.length ?? 0).toBe(0);
    expect(host.pet(true).meter?.rows.find((r) => r.source === "voice")?.requests).toBe(1);
    expect(JSON.stringify(host.pet())).not.toContain("计算器");
    expect((await host.petSay("/每日预算 0.05")).goalReply).toContain("0.05");
    expect(readConfig(home).luluDailyUSD).toBe(0.05);
    const store = (host as unknown as { herd: { store: Store } }).herd.store;
    store.herder.meter("background", { tokens: 20, cost: 0.05, failed: false });
    const beforeMode = host.status().mode;
    const { ids } = store.memory.write(
      [{ op: "add", kind: "decision", abstract: "只发布中文版", evidence: "只发布中文版" }],
      { actor: "herder", source: "said" },
    );
    const report = (await host.petSay("权限与决策")).goalReply;
    expect(report).toContain(beforeMode);
    expect(report).toContain("只发布中文版");
    expect(host.status().mode).toBe(beforeMode);
    if (!ids[0]) throw Error("missing decision");
    host.forgetMemory(ids[0]);
    expect((await host.petSay("查看决策记忆")).goalReply).not.toContain("只发布中文版");
    expect((await host.petSay("今日用量")).goalReply).toContain("近七天");
    expect((await host.petSay("今日用量")).goalReply).toContain("后台及话题 · 1 次 · 20 tokens");
    expect(await host.voiceReply("预算还剩多少？", [])).toContain("已达每日预算");
    expect(await host.voiceReply("任务进度", [])).toContain("电脑任务");
    await expect(host.voiceReply("问题", [])).rejects.toThrow(/预算/);
    expect((await host.petSay("测试")).goalReply).toContain("预算");
    expect((await host.petSay("/简报")).goalReply).toContain("电脑任务");
    expect((await host.petSay("/每日预算 关闭")).goalReply).toContain("关闭");
    expect(requests).toHaveLength(1);
  } finally {
    await host.stop();
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
});
