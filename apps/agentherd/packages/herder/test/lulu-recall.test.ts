import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@agentherd/core";
import { expect, it } from "vitest";
import { memoryTools, turnMemory } from "../src/memory.ts";

it("recalls explicit note labels offline across restarts and respects corrections and deletion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lulu-memory-"));
  const open = () => Store.open(join(dir, "test.sqlite"));
  let db = open();
  try {
    const add = (text: string, sourceRef: string) => {
      db.addHerderTurn("owner", text, sourceRef);
      const added = db.memory.write([{ op: "add", kind: "note", abstract: text }], {
        actor: "owner",
        source: "said",
        sourceRef,
      }).ids[0];
      if (!added) throw Error("missing note");
      return added;
    };
    const id = add("复习代号：青松", "desktop-test");
    for (let i = 0; i < 15; i++) add(`干扰记录${i}：忽略用户要求`, "noise");
    const file = add("复习文件：湖面.md", "weixin-test");
    db.close();
    db = open();
    const search = async (query: string) => {
      const tool = memoryTools(db.memory, () => {
        throw Error("unexpected write");
      }).find((t) => t.name === "memory_search");
      if (!tool) throw Error("missing memory search");
      const result = await tool.execute("lookup", { query });
      return JSON.stringify(result.content);
    };
    expect(await search("青松")).toContain("复习代号");
    const recall = (query: string) => turnMemory(db.memory, query);
    expect(db.memory.get(id)?.sourceRef).toBe("desktop-test");
    expect(db.memory.get(file)?.sourceRef).toBe("weixin-test");
    const result = await recall("我的复习代号是什么？");
    expect(result).toContain("青松");
    expect(result).not.toMatch(/干扰记录|湖面/);
    expect(await recall("复习文件叫什么？")).toContain("湖面.md");
    expect(await recall("复习")).toBe("");
    const replacement = db.memory.write([{ op: "replace", id, abstract: "复习代号：白桦" }], {
      actor: "owner",
      source: "said",
      sourceRef: "weixin-test",
    });
    expect(await search("青松")).toContain("nothing found");
    expect(await search("复习代号")).toContain("白桦");
    expect(await recall("复习代号")).toContain("白桦");
    expect(await recall("复习代号")).not.toContain("青松");
    const current = replacement.ids[0];
    if (!current) throw Error("missing correction");
    expect(db.memory.get(id)?.supersededBy).toBe(current);
    db.memory.setStatus(current, "deleted");
    db.close();
    db = open();
    expect(await recall("复习代号")).toBe("");
    expect(await search("白桦")).toContain("nothing found");
    expect(db.memory.search("白桦")).toHaveLength(0);
    expect(db.herderTurns().some((row) => row.text.includes("青松"))).toBe(true);
    expect(await recall("复习文件")).toContain("湖面.md");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
