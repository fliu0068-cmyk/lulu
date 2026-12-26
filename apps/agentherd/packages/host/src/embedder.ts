// Local vectors for the Herder's memory search (ADR 0038): a small Chinese/English model
// (bge-small-zh-v1.5, 8-bit, ~24 MB) run with ONNX in this process. It is downloaded once into
// <home>/models, from ModelScope or Hugging Face. Until it is ready, or when it cannot load, search
// uses keywords alone.

import { join } from "node:path";
import type { Embedder } from "@agentherd/core";

import { EMBED_MODEL, ensureEmbeddingFiles } from "./embedding-files.ts";
import { loadPipeline } from "./vector-pipeline.ts";
import { VectorThread } from "./vector-thread.ts";

export { EMBED_MODEL };
/** After a failed load, wait this long before trying again. */
export const RETRY_LOAD_MS = 10 * 60_000;

type Extract = (texts: string[]) => Promise<Float32Array[] | undefined>;

export class LocalEmbedder implements Embedder {
  readonly model = EMBED_MODEL;
  private readonly dir: string;
  private readonly log: (line: string) => void;
  private extract: Extract | undefined;
  private loading: Promise<void> | undefined;
  private failedAt = 0;
  private thread: VectorThread | undefined;
  private readonly shutdown = new AbortController();

  constructor(home: string, log: (line: string) => void = () => {}) {
    this.dir = join(home, "models");
    this.log = log;
  }

  /** Starts loading (and downloading, the first time) in the background. */
  warm(): void {
    void this.load();
  }

  async embed(texts: readonly string[]): Promise<Float32Array[] | undefined> {
    if (this.shutdown.signal.aborted) return undefined;
    if (texts.length === 0) return [];
    await this.load();
    const extract = this.extract;
    if (extract === undefined) return undefined;
    const out = await extract([...texts]);
    if (!out && !this.shutdown.signal.aborted && this.extract === extract) {
      this.extract = undefined;
      this.fail("Local vector inference stopped. Memory search uses keywords only");
      await this.thread?.close();
    }
    return this.shutdown.signal.aborted ? undefined : out;
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    this.extract = undefined;
    await this.thread?.close();
  }

  private load(): Promise<void> {
    if (this.shutdown.signal.aborted || this.extract !== undefined) return Promise.resolve();
    if (this.loading !== undefined) return this.loading;
    if (this.failedAt !== 0 && Date.now() - this.failedAt < RETRY_LOAD_MS) return Promise.resolve();
    this.loading = this.tryLoad().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  private async tryLoad(): Promise<void> {
    try {
      const started = Date.now();
      const dir = join(this.dir, EMBED_MODEL);
      await ensureEmbeddingFiles(dir, this.log, fetch, this.shutdown.signal);
      if (this.shutdown.signal.aborted) return;
      if (process.platform === "darwin") {
        const thread = new VectorThread(dir, this.dir);
        this.thread = thread;
        await thread.ready;
        if (this.shutdown.signal.aborted) return;
        this.extract = (texts) => thread.embed(texts);
      } else {
        const extract = await loadPipeline(dir, this.dir);
        if (this.shutdown.signal.aborted) return;
        this.extract = extract;
      }
      this.failedAt = 0;
      this.log(`[memory] vector model ready in ${Date.now() - started} ms`);
    } catch (error) {
      if (this.shutdown.signal.aborted) return;
      this.fail(`${(error as Error).message}. Memory search uses keywords only`);
    }
  }

  private fail(why: string): void {
    this.failedAt = Date.now();
    this.log(`[memory] ${why}`);
  }
}
