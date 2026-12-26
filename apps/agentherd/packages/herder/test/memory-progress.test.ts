import { Store } from "@agentherd/core";
import {
  fauxToolCall as call,
  registerFauxProvider,
  fauxAssistantMessage as reply,
  streamSimple,
} from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { Herder } from "../src/herder.ts";
import { fakeHost } from "./helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
});
function fixture() {
  const db = Store.open(":memory:");
  const model = registerFauxProvider();
  cleanups.push(() => {
    model.unregister();
    db.close();
  });
  const { host, rec } = fakeHost({ memory: db.memory });
  const herder = new Herder({
    host,
    model: model.getModel(),
    streamFn: streamSimple,
    sleep: async () => {},
    lookup: false,
  });
  const add = (abstract: string) => {
    const id = db.memory.write([{ op: "add", kind: "note", abstract }], {
      actor: "owner",
      source: "said",
    }).ids[0];
    if (!id) throw Error("Missing fixture");
    return id;
  };
  const run = async (
    script: (() => ReturnType<typeof reply>)[],
    text = "请删除测试记忆，今后用中文回答",
  ) => {
    let calls = 0;
    const before = rec.said.length;
    model.setResponses(
      script.map((step) => () => {
        calls++;
        return step();
      }),
    );
    herder.ownerMessage(text);
    await herder.idle();
    return { calls, replies: rec.said.slice(before) };
  };
  return { db, run, add, rec };
}

const memory =
  (...operations: Record<string, string>[]) =>
  () =>
    reply([call("memory", { operations })], { stopReason: "toolUse" });
const remove = (id: string) => memory({ action: "remove", id });
const search = () =>
  reply([call("memory_search", { query: "无关查询" })], { stopReason: "toolUse" });
const say = () => reply("结束");
const reject = (evidence = "这不是本轮原话") =>
  memory({ action: "add", kind: "owner", content: "用中文回答", evidence });

describe("per-request memory progress", () => {
  it("ends the 19-request shape and reports the committed removal and failed save", async () => {
    const { db, run, add, rec } = fixture();
    const id = add("测试记忆");
    const script = [
      remove(id),
      reject(),
      search,
      ...Array.from({ length: 15 }, () => remove(id)),
      say,
    ];
    expect(script).toHaveLength(19);
    const { calls, replies } = await run(script);
    expect(calls).toBe(5);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatch(/已删除/);
    expect(replies[0]).toMatch(/未保存/);
    expect(replies[0]).not.toContain(id);
    expect(db.memory.get(id)?.status).toBe("deleted");
    expect(db.memory.list({ status: "active" })).toHaveLength(0);
    expect(rec.turns.at(-1)?.text).toBe(replies[0]);
  });

  it("does not let unrelated lookups or spelling the deleted ID in full reset a failure", async () => {
    const { run, add } = fixture();
    const id = add("测试");
    const { calls, replies } = await run([
      remove(id),
      remove(id.slice(0, 12)),
      search,
      remove(id),
      say,
    ]);
    expect(calls).toBe(4);
    expect(replies[0]).toMatch(/已删除/);
  });

  it("does not claim a previous deletion for an unknown target", async () => {
    const { run } = fixture();
    const result = await run([remove("absent"), search, remove("absent"), say]);
    expect(result.calls).toBe(3);
    expect(result.replies[0]).toMatch(/未找到/);
    expect(result.replies[0]).not.toMatch(/已删除/);
  });

  it("accepts an actual correction, another target and a new owner request", async () => {
    const { db, run, add } = fixture();
    const id = add("保留");
    const first = await run([
      reject(),
      reject("今后用中文回答"),
      remove("missing"),
      remove(id),
      say,
    ]);
    expect(first).toEqual({ calls: 5, replies: ["结束"] });
    expect(db.memory.get(id)?.status).toBe("deleted");
    expect(db.memory.list({ status: "active" }).map((r) => r.abstract)).toEqual(["用中文回答"]);
    expect(await run([remove("missing"), say])).toEqual({ calls: 2, replies: ["结束"] });
  });

  it("keeps a changed version eligible after a stale lookup", async () => {
    const { run, add, db } = fixture();
    const id = add("版本1");
    const next = db.memory.write([{ op: "replace", id, abstract: "版本2" }], {
      actor: "owner",
      source: "said",
    }).ids[0];
    if (!next) throw Error("Missing version");
    const result = await run([remove(id), search, remove(next), say]);
    expect(result).toEqual({ calls: 4, replies: ["结束"] });
    expect(db.memory.get(next)?.status).toBe("deleted");
  });

  it("checks the live state again after the owner restores a deleted row", async () => {
    const { run, add, db } = fixture();
    const id = add("测试");
    const restore = () => {
      db.memory.setStatus(id, "active");
      return remove(id)();
    };
    const result = await run([remove(id), remove(id), restore, say]);
    expect(result).toEqual({ calls: 4, replies: ["结束"] });
    expect(db.memory.get(id)?.status).toBe("deleted");
  });

  it("rejects a blank identifier without selecting the only entry, then accepts the corrected ID", async () => {
    const { run, add, db } = fixture();
    const id = add("原文");
    const check = () => {
      if (db.memory.get(id)?.status !== "active") return reply("误删");
      return remove(id)();
    };
    expect(await run([remove("   "), check, say])).toEqual({ calls: 3, replies: ["结束"] });
    expect(db.memory.get(id)?.status).toBe("deleted");
  });

  it("does not write any part of a failed batch or let an unrelated read extend bad evidence", async () => {
    const { db, run, add } = fixture();
    const id = add("保留");
    const bad = memory(
      { action: "remove", id },
      { action: "add", kind: "owner", content: "用中文回答", evidence: "假设" },
    );
    const result = await run([bad, search, bad, say]);
    expect(result.calls).toBe(3);
    expect(result.replies[0]).toMatch(/未保存/);
    expect(result.replies[0]).not.toMatch(/已删除/);
    expect(db.memory.get(id)?.status).toBe("active");
    expect(db.memory.list({ status: "active" })).toHaveLength(1);
  });

  it("preserves new evidence and a second real correction within one request", async () => {
    const { db, run } = fixture();
    const result = await run([
      reject("第一次"),
      reject("另一个依据"),
      reject("今后用中文回答"),
      say,
    ]);
    expect(result).toEqual({ calls: 4, replies: ["结束"] });
    expect(db.memory.list({ status: "active" }).map((r) => r.abstract)).toEqual(["用中文回答"]);
  });

  it("blocks later memory writes in the same batch once the repeated failure is known", async () => {
    const { db, run, add } = fixture();
    const id = add("保留");
    const batch = () =>
      reply(
        [
          call("memory", { operations: [{ action: "remove", id: "missing" }] }),
          call("memory", { operations: [{ action: "remove", id }] }),
        ],
        { stopReason: "toolUse" },
      );
    const result = await run([remove("missing"), batch, say]);
    expect(result.calls).toBe(2);
    expect(db.memory.get(id)?.status).toBe("active");
    expect(result.replies[0]).toMatch(/未找到/);
  });
});
