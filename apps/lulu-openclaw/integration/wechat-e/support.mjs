// Shared E harness bootstrap: fresh profile, synthetic model/transport,
// session delivery patched to the synthetic Weixin route, W10 candidates
// seeded directly into the same isolated store. No product state is used.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startModel } from "../fixture.mjs";
import { startFakeTransport } from "./fake-transport.mjs";
import {
  createEHost, seedOpening, OLD_TARGET, OLD_ACCOUNT, T0, DAY, ROUTE,
} from "./host.mjs";

export { OLD_TARGET, OLD_ACCOUNT, T0, DAY, ROUTE };

export async function bootE(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "lulu-wechat-e-"));
  const model = options.model ?? await startModel();
  const transport = options.transport ?? await startFakeTransport();
  const host = await createEHost({
    dir, transportUrl: transport.url, modelUrl: model.url, ...options,
  });
  await host.start();
  await host.createSession();
  await host.stop();
  await host.patchDelivery({ to: options.to ?? OLD_TARGET, accountId: options.accountId ?? OLD_ACCOUNT });
  const seeded = options.seed ? await options.seed(host.info, host) : undefined;
  await host.start();
  return {
    dir, model, transport, host, seeded,
    async cleanup() {
      try { await host.cleanup(); }
      finally { transport.close(); if (!options.model) model.close(); await rm(dir, { recursive: true, force: true }); }
    },
  };
}

/** Run the W10 opening job; resolves when the scheduled job returns. */
export async function runOpenings(host) {
  return host.control("POST", "/run", { id: "lulu-openings" });
}

/** Start a barrier-holding run without awaiting completion. */
export async function startOpenings(host) {
  // A crash scenario kills the host mid-request; resolve to null instead of
  // leaking an unhandled rejection into the test reporter.
  return host.control("POST", "/run", { id: "lulu-openings" }).catch(() => null);
}

export async function waitFile(path, timeout = 30_000) {
  const { existsSync } = await import("node:fs");
  const { setTimeout: delay } = await import("node:timers/promises");
  const end = Date.now() + timeout;
  while (!existsSync(path)) {
    if (Date.now() > end) throw Error("Timed out waiting for " + path);
    await delay(50);
  }
}

export async function touchFile(path) {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, String(Date.now()));
}

export async function clearBarrier(dir) {
  const { rm, mkdir } = await import("node:fs/promises");
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

export { startModel, startFakeTransport, createEHost, seedOpening, spawn, once };
