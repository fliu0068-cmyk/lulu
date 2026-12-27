import { afterEach, expect, test, vi } from "vitest";
import { PersonalService } from "../src/run.ts";
import { snapshot } from "./migration/snapshot.ts";

const account = { owner: "owner", sender: "direct", bot: "new", generation: 2 };
const owner = account.owner;
const list: PersonalService[] = [];
afterEach(() => {
  for (const s of list.splice(0)) s.close();
});
function fixture() {
  let time = 100;
  const s = new PersonalService({
    path: ":memory:",
    now: () => time,
    interpret: async ({ input }) => ({
      pending: "unrelated",
      pickup: {
        source: input.id,
        text: input.text,
        version: 1,
        title: input.replyTo ? undefined : "Weekly",
      },
    }),
  });
  list.push(s);
  const old = snapshot(owner);
  s.importHistory(owner, old);
  s.inbox.bind(account, 50);
  const event = (id: string, text: string, quote?: string) => {
    const [m] = s.receive({
      ...account,
      previous: s.inbox.cursor(owner) ?? "",
      next: id,
      continuous: true,
      messages: [{ ...account, direct: true, id, text, quote, at: time }],
    });
    return m;
  };
  const send = vi.fn(async () => ({ state: "accepted" as const, receipt: "file-receipt" }));
  const route = { available: () => true, send };
  return {
    s,
    event,
    send,
    route,
    tick: (n: number) => {
      time += n;
    },
    old,
  };
}
test("the same filename on different originals asks for a reference, never a guessed file", async () => {
  const x = fixture();
  x.event("a", "我要取 Weekly 第一版");
  await x.s.idle(owner);
  expect(x.s.timeline.page(owner, 0).messages.at(-1)?.text).toContain("同名");
  expect(x.s.actions.list(owner)).toEqual([]);
  expect(await x.s.pickups.flush(account, x.route)).toBe(0);
});

test.each(["accepted", "stop", "expired", "retired", "unknown", "rebound", "corrupt"] as const)(
  "an owner reply is version-bound, credential-bound and at most one call (%s)",
  async (mode) => {
    const x = fixture();
    const { s } = x;
    const old = s.archive.resolve(owner, x.old.profile, "message", "M1", 1);
    if (!old) throw Error("missing old draft");
    const receipt = s.timeline.publish(owner, "saved", "A copy was saved.", "status");
    const { linkOriginal } = await import("../src/originals.ts");
    linkOriginal(s.store, owner, receipt.id, old);
    await s.delivery.flush(account, {
      available: () => true,
      send: async () => ({ state: "accepted", serverId: "555" }),
    });
    const input = x.event("a", "把这个原件发回我的微信", "555");
    await s.idle(owner);
    expect(s.actions.list(owner)[0]).toMatchObject({ source: input.id, state: "ready" });
    expect(await s.pickups.flush(account, { ...x.route, available: () => false })).toBe(0);
    if (mode === "stop") x.event("b", "停止");
    if (mode === "expired") x.tick(900_001);
    if (mode === "retired") s.artifacts.retire(owner, old.artifactId);
    if (mode === "rebound") s.inbox.bind({ ...account, generation: 3 }, 100);
    if (mode === "corrupt")
      s.store.db
        .prepare("UPDATE pa_versions SET bytes=? WHERE artifact=?")
        .run(Buffer.from("Other"), old.artifactId);
    if (mode === "unknown")
      x.send.mockImplementationOnce(async () => {
        throw Error("response lost");
      });
    await Promise.all([s.pickups.flush(account, x.route), s.pickups.flush(account, x.route)]);
    await s.pickups.flush(account, x.route);
    const submitted = mode === "accepted" || mode === "unknown";
    expect(x.send).toHaveBeenCalledTimes(Number(submitted));
    expect(s.actions.list(owner)[0].state).toBe(submitted ? mode : "cancelled");
    if (submitted)
      expect(x.send).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ artifactId: old.artifactId, version: 1, digest: old.digest }),
        expect.any(AbortSignal),
      );
  },
);
