import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@agentherd/core";
import { MemoryWorker, RECALL_MIN_SIMILARITY, turnMemory } from "@agentherd/herder";
import { expect, it, vi } from "vitest";
import { LocalEmbedder } from "../src/embedder.ts";
import { ensureEmbeddingFiles } from "../src/embedding-files.ts";

it("falls through a gateway failure and never installs an invalid model file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lu-vector-"));
  const seen: string[] = [];
  try {
    await expect(
      ensureEmbeddingFiles(
        dir,
        () => {},
        async (url) => {
          seen.push(new URL(String(url)).hostname);
          return seen.length === 1 ? new Response("", { status: 502 }) : new Response("invalid");
        },
      ),
    ).rejects.toThrow("verified vector model unavailable");
    expect(seen).toEqual(["modelscope.cn", "huggingface.co", "hf-mirror.com"]);
    expect(existsSync(join(dir, "config.json"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.runIf(process.env.LULU_VECTOR_E2E === "1")(
  "repairs a corrupt file and recalls Chinese memories with network disabled after restart",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "lu-vector-"));
    const file = join(dir, "herd.db");
    let store = Store.open(file);
    try {
      const model = new LocalEmbedder(dir, console.log);
      const entries = [
        "周五下午去公司参加求职面试",
        "周末带猫去医院打疫苗",
        "冰箱里还有水果和鸡蛋",
      ];
      const examples = ["我什么时候面试？", "宠物接种计划", "家里有什么吃的？"];
      const { ids } = store.memory.write(
        entries.map((abstract, i) => ({
          op: "add" as const,
          kind: "note" as const,
          abstract,
          examples: [examples[i]],
        })),
        { actor: "herder", source: "said" },
      );
      await new MemoryWorker({
        memory: store.memory,
        transcript: () => [],
        herderTurnsAfter: () => [],
        embedder: model,
      }).fillVectors();
      expect(store.memory.vectors(model.model)[0]?.vec).toHaveLength(512);
      expect(store.memory.exampleVectors(model.model)).toHaveLength(3);
      store.close();
      store = Store.open(file);
      const root = join(dir, "models", model.model);
      const config = join(root, "config.json");
      const original = readFileSync(config);
      writeFileSync(config, "incomplete");
      await ensureEmbeddingFiles(root, console.log, async (url) => {
        expect(String(url)).toMatch(/config\.json$/);
        return new Response(new Uint8Array(original));
      });
      const offline = vi.fn(async () => {
        throw Error("offline");
      });
      vi.stubGlobal("fetch", offline);
      const reopened = new LocalEmbedder(dir, console.log);
      const query = "我什么时候要去应聘？";
      expect(store.memory.search(query)).toHaveLength(0);
      const hits = await store.memory.searchByExamples(query, reopened, {
        minSimilarity: RECALL_MIN_SIMILARITY,
      });
      console.log(
        "offline ranking",
        hits.map((h) => [h.abstract, h.score]),
      );
      expect(hits[0]?.id).toBe(ids[0]);
      const recall = await turnMemory(store.memory, query, reopened);
      expect(recall).toContain(entries[0]);
      expect(recall).not.toContain(entries[1]);
      expect(recall).not.toContain(entries[2]);
      expect(offline).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  150000,
);
