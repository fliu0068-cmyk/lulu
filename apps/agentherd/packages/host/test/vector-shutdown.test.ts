import { spawnSync } from "node:child_process";
import { constants, cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { LocalEmbedder } from "../src/embedder.ts";

it("never starts a new vector load after shutdown", async () => {
  const request = vi.fn(() => Promise.reject(Error("offline")));
  vi.stubGlobal("fetch", request);
  const home = mkdtempSync(join(tmpdir(), "vector-stop-"));
  try {
    const model = new LocalEmbedder(home);
    await model.close();
    model.warm();
    expect(await model.embed(["sample"])).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  }
});

// Supply a directory containing the public model files. No credentials or downloads.
const models = process.env.LULU_VECTOR_FIXTURE;
it.runIf(process.platform === "darwin" && models)(
  "finishes local inference before an explicit Host exit without a native abort",
  () => {
    if (!models) throw Error("missing vector fixture");
    const home = mkdtempSync(join(tmpdir(), "vector-exit-"));
    try {
      cpSync(models, join(home, "models"), { recursive: true, mode: constants.COPYFILE_FICLONE });
      const child = spawnSync(process.execPath, ["--input-type=module", "-"], {
        cwd: join(import.meta.dirname, ".."),
        env: { HOME: home, AGENTHERD_HOME: home },
        timeout: 20000,
        encoding: "utf8",
        input: `
          globalThis.fetch = async () => { throw Error("offline"); };
          const { LocalEmbedder } = await import("./src/embedder.ts");
          const model = new LocalEmbedder(process.env.HOME);
          model.warm();
          const [a, b] = await Promise.all([model.embed(["demo"]), model.embed(["demo", "sample"])]);
          if (a?.[0]?.length !== 512 || b?.length !== 2 || b[1]?.length !== 512 || !a[0].every(Number.isFinite)) throw Error("vectors");
          const pending = model.embed(["in flight"]);
          await Promise.resolve();
          await model.close();
          if ((await pending) !== undefined) throw Error("late result");
          await model.close();
          process.exit(0);
        `,
      });
      expect(child.stderr).not.toMatch(/libc\+\+abi|mutex lock failed|terminat.*exception/i);
      expect(child.signal).toBeNull();
      expect(child.status, child.stderr).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  30000,
);

it("cancels an in-flight download before waiting for memory jobs", async () => {
  const home = mkdtempSync(join(tmpdir(), "vector-cancel-"));
  let signal: AbortSignal | undefined;
  let notify = () => {};
  const started = new Promise<void>((done) => {
    notify = done;
  });
  const request = vi.fn((_url: string, init: RequestInit) => {
    signal = init.signal ?? undefined;
    notify();
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(Error("cancelled")), { once: true });
    });
  });
  vi.stubGlobal("fetch", request);
  try {
    const model = new LocalEmbedder(home);
    const query = model.embed(["example"]);
    await started;
    await model.close();
    expect(signal?.aborted).toBe(true);
    expect(await query).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  }
});
