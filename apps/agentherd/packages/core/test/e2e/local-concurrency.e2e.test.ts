import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import { expect, it, onTestFinished, vi } from "vitest";
import { Herd } from "../../src/herd.ts";
import { Store } from "../../src/store.ts";

const bin = fileURLToPath(new URL("../../../mock-agent/test/fixtures/append.ts", import.meta.url));
async function setup() {
  const home = mkdtempSync(join(tmpdir(), "lulu-parallel-"));
  const dir = join(home, "work"),
    child = join(dir, "nested"),
    sibling = join(home, "work-other"),
    alias = join(home, "alias");
  mkdirSync(child, { recursive: true });
  mkdirSync(sibling);
  symlinkSync(child, alias, "dir");
  const store = Store.open(":memory:");
  const channel = new FakeChannel("owner");
  const profiles = ["write", "fail"].map((id) => {
    const script = join(home, `${id}.yaml`);
    writeFileSync(
      script,
      `turns:
  - - request_permission:
        toolCall: { id: t1, title: "Append entry", kind: execute, command: "echo entry >> log.txt" }
    - ${id === "fail" ? "crash: 1" : "message: done"}
    - end_turn: end_turn
`,
    );
    return { id, name: id, command: [process.execPath, bin, script], env: {}, exporter: null };
  });
  const ownerMessage = vi.fn();
  const herd = new Herd({
    herder: () => ({ ownerMessage, ownerAnswer() {}, event() {}, async stop() {} }),
    home,
    userHome: home,
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "observe",
    profiles,
    store,
    serializeLocalFolders: true,
    requireOriginalSession: true,
  });
  onTestFinished(async () => {
    await herd.stop();
    rmSync(home, { recursive: true, force: true });
  });
  await herd.start();
  const start = async (cwd: string, id = "write") => {
    const task = await herd.startTask(id, cwd, "append");
    const result = Promise.allSettled([task.turn]);
    const item = () => store.openItems().find((i) => i.sessionId === task.taskId);
    const card = async () => {
      await vi.waitFor(() => expect(item()).toBeDefined(), { timeout: 4000 });
      const current = item();
      if (!current) throw Error("approval disappeared");
      return current.id;
    };
    return { ...task, item, card, result };
  };
  return { dir, child, sibling, alias, start, channel, store, herd, ownerMessage };
}

for (const kind of ["same", "parent", "child", "alias"] as const) {
  it(`queues overlapping local folders: ${kind}`, async () => {
    const { dir, child, sibling, alias, start, channel, store } = await setup();
    const first = await start(kind === "parent" ? dir : child);
    const old = await first.card();
    const next = await start({ same: child, parent: child, child: dir, alias }[kind]);
    // A disjoint task reaches approval while both earlier sessions are open.
    const other = await start(sibling);
    const independent = await other.card();
    expect(next.item()).toBeUndefined();
    await channel.tap(independent, "allow");
    await other.turn;
    expect(readFileSync(join(sibling, "log.txt"), "utf8")).toBe("entry\n");
    expect(next.item()).toBeUndefined();
    await channel.tap(old, "allow");
    await first.turn;
    const current = await next.card();
    await channel.tap(old, "allow");
    expect(store.decisionsFor(old)).toHaveLength(1);
    expect(store.decisionsFor(current)).toHaveLength(0);
    await channel.tap(current, "deny");
    await next.turn;
    const written = kind === "parent" ? dir : child;
    expect(readFileSync(join(written, "log.txt"), "utf8")).toBe("entry\n");
    expect(existsSync(join(written === dir ? child : dir, "log.txt"))).toBe(false);
  }, 15000);
}

it("releases the folder after a crash and drops a cancelled waiter", async () => {
  const { dir, child, sibling, start, channel, herd, ownerMessage } = await setup();
  const failing = await start(dir, "fail");
  const approval = await failing.card();
  const cancelled = await start(child);
  const waiting = await start(dir);
  const other = await start(sibling);
  const independent = await other.card();
  await herd.stopTask(cancelled.taskId);
  expect(await cancelled.result).toMatchObject([{ status: "rejected" }]);
  expect(ownerMessage).not.toHaveBeenCalled();
  expect(waiting.item()).toBeUndefined();
  await channel.tap(approval, "allow");
  expect(await failing.result).toMatchObject([{ status: "rejected" }]);
  const fresh = await waiting.card();
  expect(readFileSync(join(dir, "log.txt"), "utf8")).toBe("entry\n");
  await channel.tap(fresh, "allow");
  await channel.tap(independent, "allow");
  await Promise.all([waiting.turn, other.turn]);
  expect(readFileSync(join(dir, "log.txt"), "utf8")).toBe("entry\nentry\n");
  expect(readFileSync(join(sibling, "log.txt"), "utf8")).toBe("entry\n");
  expect(existsSync(join(child, "log.txt"))).toBe(false);
}, 15000);
