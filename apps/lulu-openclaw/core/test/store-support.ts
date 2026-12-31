import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { LayerStore } from "../index.ts";

// 2027-01-04 10:00 Asia/Shanghai, the F0 virtual start.
export const startAt = Date.parse("2027-01-04T02:00:00Z");
export const hour = 3_600_000;
export const scopeRef = "scope-owner-a";
export const bindingEpoch = "b1";

export function fixedClock(at = startAt) {
  const clock = { at };
  return { clock, now: () => clock.at };
}

export function privateDir(t: TestContext, prefix = "lulu-layer10-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

export function newStore(t: TestContext, options: {
  dir?: string; file?: string; clock?: { clock: { at: number }; now: () => number };
  scope?: string; binding?: string; session?: string; busyTimeoutMs?: number;
} = {}) {
  const dir = options.dir ?? privateDir(t);
  const file = options.file ?? join(dir, "layer.sqlite");
  const time = options.clock ?? fixedClock();
  const scope = options.scope ?? scopeRef;
  const binding = options.binding ?? bindingEpoch;
  const open = (extra: { create?: boolean; readOnly?: boolean } = {}) => LayerStore.open({
    file, scopeRef: scope, bindingEpoch: binding, sessionEpoch: options.session ?? "s1",
    create: extra.create === true, readOnly: extra.readOnly === true, now: time.now,
    busyTimeoutMs: options.busyTimeoutMs,
  });
  const store = open({ create: true });
  t.after(() => { try { store.close(); } catch { /* already closed */ } });
  return { dir, file, clock: time.clock, now: time.now, store, open };
}
