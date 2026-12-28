import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { PersonalService } from "../src/run.ts";

const roots: string[] = [];
const services: PersonalService[] = [];
afterEach(() => {
  for (const s of services.splice(0)) s.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function database() {
  const root = mkdtempSync(join(tmpdir(), "lulu-action-"));
  roots.push(root);
  return join(root, "personal.sqlite");
}
function open(path = ":memory:") {
  const s = new PersonalService({ path, now: () => 10 });
  services.push(s);
  return s;
}
function prepare(s: PersonalService) {
  const m = s.inbox.desktop("owner", "start", "Send the selected revision");
  if (!m) throw Error("missing request");
  s.inbox.resolve("owner", m.seq, "unrelated");
  const input = {
    source: m.id,
    step: "send",
    target: "contact",
    object: "report",
    version: 1,
    mandate: "weekly",
    revision: 2,
  };
  return { id: s.actions.prepare("owner", input), input };
}

test("an injected failure before commit leaves the provider untouched; retry checks the latest stop", async () => {
  const s = open();
  const { id } = prepare(s);
  const provider = vi.fn(async () => ({ state: "accepted" as const }));
  s.store.db.exec(`CREATE TRIGGER fail_claim BEFORE UPDATE OF state ON personal_actions WHEN new.state='submitting'
    BEGIN SELECT RAISE(ABORT,'crash before commit'); END`);
  await expect(s.actions.submit("owner", id, provider)).rejects.toThrow("crash before commit");
  s.store.db.exec("DROP TRIGGER fail_claim");
  expect(s.actions.get("owner", id).state).toBe("ready");
  s.inbox.desktop("owner", "withdraw", "先别发了");
  await s.actions.submit("owner", id, provider);
  expect(provider).not.toHaveBeenCalled();
  expect(s.actions.get("owner", id).state).toBe("cancelled");
});

test("write failure after external acceptance leaves a durable claim, then only a receipt query", async () => {
  const path = database();
  const s = open(path);
  const { id } = prepare(s);
  const provider = vi.fn(async () => ({ state: "accepted" as const, receipt: "proof-1" }));
  s.store.db.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE OF state ON personal_actions WHEN new.state='accepted'
    BEGIN SELECT RAISE(ABORT,'lost receipt'); END`);
  await expect(s.actions.submit("owner", id, provider)).rejects.toThrow("lost receipt");
  expect(s.actions.get("owner", id).state).toBe("submitting");
  s.store.db.exec("DROP TRIGGER fail_receipt");
  s.close();
  const next = open(path);
  expect((await next.actions.submit("owner", id, provider)).state).toBe("unknown");
  expect(provider).toHaveBeenCalledTimes(1);
  const lookup = vi.fn(async () => ({ state: "accepted" as const, receipt: "proof-1" }));
  const state = await next.actions.reconcile("owner", id, lookup);
  expect(state).toMatchObject({ state: "accepted", receipt: "proof-1" });
  await next.actions.reconcile("owner", id, lookup);
  expect(lookup).toHaveBeenCalledTimes(1);
});

test("a process dying after the claim leaves an unknown result after a real SQLite restart", async () => {
  const path = database();
  const s = open(path);
  const { id } = prepare(s);
  expect(() => open(path)).toThrow(/locked/u);
  s.close();
  const run = new URL("../src/run.ts", import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { PersonalService } from ${JSON.stringify(run)};
    const service=new PersonalService({path:process.argv[1]});
    await service.actions.submit("owner",process.argv[2],async()=>{
      if(service.store.db.isTransaction) process.exit(80);
      process.exit(81);
    });`,
      path,
      id,
    ],
    { encoding: "utf8", timeout: 5000, env: { HOME: tmpdir() } },
  );
  expect(result.status, result.stderr.slice(0, 200)).toBe(81);
  const next = open(path);
  const retry = vi.fn(async () => ({ state: "accepted" as const }));
  expect((await next.actions.submit("owner", id, retry)).state).toBe("unknown");
  expect(retry).not.toHaveBeenCalled();
});

test("a single immutable claim survives duplicate dispatch and late cancellation", async () => {
  const s = open();
  const { id, input } = prepare(s);
  expect(s.actions.prepare("owner", input)).toBe(id);
  expect(() => s.actions.prepare("owner", { ...input, target: "another" })).toThrow("conflict");
  let release!: () => void;
  const sent = new Promise<void>((resolve) => {
    release = resolve;
  });
  let interrupted = false;
  const provider = vi.fn(async (_step: unknown, signal: AbortSignal) => {
    signal.addEventListener("abort", () => {
      interrupted = true;
    });
    await sent;
    return { state: "accepted" as const, receipt: "accepted-before-stop" };
  });
  const attempt = s.actions.submit("owner", id, provider);
  await s.actions.submit("owner", id, provider);
  s.inbox.desktop("owner", "no", "停止");
  expect(interrupted).toBe(true);
  release();
  expect(await attempt).toMatchObject({ state: "accepted", stopped: true });
  expect(provider).toHaveBeenCalledTimes(1);
});

test.each(["mandate", "object"] as const)(
  "a changed %s version invalidates only unsent steps",
  async (kind) => {
    const s = open();
    const { id } = prepare(s);
    const provider = vi.fn(async () => ({ state: "accepted" as const }));
    s.actions.advance("owner", kind, kind === "object" ? "report" : "weekly", 3);
    expect((await s.actions.submit("owner", id, provider)).state).toBe("cancelled");
    expect(provider).not.toHaveBeenCalled();
  },
);

test("quiescing forbids new claims and lookups without inventing an owner stop", async () => {
  const s = open();
  const { id, input } = prepare(s);
  const uncertain = s.actions.prepare("owner", { ...input, step: "earlier" });
  await s.actions.submit("owner", uncertain, async () => ({ state: "unknown" }));
  const provider = vi.fn(async () => ({ state: "accepted" as const }));
  s.quiesce();
  await s.actions.submit("owner", id, provider);
  await s.actions.reconcile("owner", uncertain, provider);
  expect(provider).not.toHaveBeenCalled();
  expect(s.actions.get("owner", id)).toMatchObject({
    state: "ready",
    stopped: false,
    started: null,
  });
  expect(s.actions.get("owner", uncertain)).toMatchObject({ state: "unknown", stopped: false });
});
