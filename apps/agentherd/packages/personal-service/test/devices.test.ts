import { afterEach, expect, test, vi } from "vitest";
import { deviceHandler, PersonalService, pairDevice, personalClient } from "../src/run.ts";
import type { Conversation } from "../src/types.ts";
import { snapshot } from "./migration/snapshot.ts";

const origin = "https://personal.example";
const account = { owner: "owner", bot: "bot", sender: "phone", generation: 1 };
const services: PersonalService[] = [];
function open(conversation: Conversation = async ({ input }) => `Reply to ${input.text}`) {
  let now = 100;
  const s = new PersonalService({ path: ":memory:", now: () => now, conversation });
  services.push(s);
  s.inbox.bind(account, 1);
  const api = s.devices;
  const handle = deviceHandler(origin, api);
  return {
    s,
    api,
    handle,
    advance: (dt: number) => {
      now += dt;
    },
  };
}
afterEach(() => {
  for (const s of services.splice(0)) s.close();
});

test("invite expires and is single-use; history progress cannot jump or regress", async () => {
  const { api, s, handle, advance } = open();
  const invite = api.invite("owner");
  advance(120_000);
  await expect(pairDevice(origin, invite, handle)).rejects.toThrow("revoked");
  const fresh = api.invite("owner");
  const session = await pairDevice(origin, fresh, handle);
  expect(() => api.pair(fresh)).toThrow("revoked");
  const { token } = session;
  expect(JSON.stringify(s.store.db.prepare("SELECT * FROM personal_devices").all())).not.toContain(
    token,
  );
  const client = personalClient(origin, token, handle);
  expect(await client.identity()).toEqual({
    ownerId: "owner",
    deviceId: session.deviceId,
    generation: 1,
  });
  for (let i = 0; i < 43; i++) s.timeline.publish("owner", String(i), String(i));
  expect(api.acknowledge(token, 40, 43)).toBe(false);
  expect(api.acknowledge(token, 0, 40)).toBe(true);
  expect((await client.history(0)).messages).toHaveLength(43);
  expect(api.progress(token)?.progress).toBe(43);
  expect(api.acknowledge(token, 0, 30)).toBe(false);
  expect(api.progress(token)?.progress).toBe(43);
  expect(s.delivery.parts("owner", s.timeline.at("owner", 1)?.id ?? "")[0].seen).toBe(0);
});

test("WX10: revocation blocks reads, writes and downloads across accounts", async () => {
  const { s, api, handle } = open();
  s.importHistory("owner", snapshot("owner"));
  const item = s.artifacts.list("owner")[0];
  const { token, deviceId } = api.pair(api.invite("owner"));
  const other = api.pair(api.invite("other"));
  const session = personalClient(origin, token, handle);
  expect(api.read(token, item.artifactId, item.version)?.bytes.length).toBeGreaterThan(0);
  expect(api.read(other.token, item.artifactId, item.version)).toBeUndefined();
  const events = vi.fn();
  api.watch(token, events);
  api.revoke("owner", deviceId);
  expect(events).toHaveBeenCalledWith("revoked");
  expect(() => api.read(token, item.artifactId, item.version)).toThrow("revoked");
  await expect(session.history(0)).rejects.toThrow("revoked");
  await expect(session.send({ requestId: "x", text: "another" })).rejects.toThrow("revoked");
  s.inbox.bind({ ...account, owner: "other", sender: "other-phone" });
  expect(() => s.original(account, item.artifactId, item.version)).toThrow("inactive binding");
  expect(() =>
    s.receive({ ...account, previous: "", next: "q", continuous: true, messages: [] }),
  ).toThrow("inactive binding");
  expect(api.history(other.token, 0)).toEqual({ messages: [], latest: 0 });
});

test("no generic file, admin, cross-origin or plain HTTP interface", async () => {
  const { api, handle } = open();
  const { token } = api.pair(api.invite("owner"));
  expect(() => personalClient("http://personal.example", token, handle)).toThrow("HTTPS");
  const run = (path: string, override: Record<string, string> = {}) =>
    handle(
      new Request(origin + path, {
        method: "POST",
        body: JSON.stringify({ owner: "other", path: "anything" }),
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...override,
        },
      }),
    );
  expect((await run("/v1/admin")).status).toBe(404);
  expect((await run("/v1/original")).status).toBe(400);
  expect((await run("/v1/identity", { origin: "https://attacker.example" })).status).toBe(404);
  expect((await run("/v1/identity", { authorization: "none" })).status).toBe(401);
  expect((await (await run("/v1/identity")).json()).ownerId).toBe("owner");
});

test("a model that never resolves cannot hold the writer or delay an explicit stop", async () => {
  let started!: () => void;
  const called = new Promise<void>((resolve) => {
    started = resolve;
  });
  const { s, api, handle } = open(async () => {
    started();
    return new Promise(() => {});
  });
  const session = personalClient(origin, api.pair(api.invite("owner")).token, handle);
  await session.send({ requestId: "m1", text: "draft" });
  await called;
  expect(s.store.db.isTransaction).toBe(false);
  await session.stop("stop");
  await session.stop("stop");
  await s.idle("owner");
  expect((await session.history(0)).messages.map((m) => m.text)).toEqual([
    "draft",
    "停止",
    "已停止尚未提交的操作。",
  ]);
  expect(s.inbox.pending("owner")).toEqual([]);
});

test("a later input invalidates a pending answer and duplicate events have no effect", async () => {
  let late!: (value: string) => void;
  const { s, api } = open(async ({ input }) => {
    if (input.text === "first")
      return new Promise((resolve) => {
        late = resolve;
      });
    return "current";
  });
  const session = api.pair(api.invite("owner"));
  api.send(session.token, { requestId: "a", text: "first" });
  await Promise.resolve();
  api.send(session.token, { requestId: "b", text: "second" });
  api.send(session.token, { requestId: "b", text: "second" });
  late("discarded");
  await s.idle("owner");
  expect(s.timeline.page("owner", 0).messages.map((m) => m.text)).toEqual([
    "first",
    "second",
    "current",
  ]);
  expect(() => api.send(session.token, { requestId: "b", text: "changed" })).toThrow("collision");
});

test("T05: a long desktop input is retained but cannot be executed from its prefix", async () => {
  const answer = vi.fn(async () => "ignored");
  const { s, api } = open(answer);
  const session = api.pair(api.invite("owner"));
  const full = `发给他${"请".repeat(8001)}先别发`;
  api.send(session.token, { requestId: "long", text: full });
  await s.idle("owner");
  expect(api.history(session.token, 0).messages[0].text).toBe(full);
  expect(answer).not.toHaveBeenCalled();
  expect(s.inbox.pending("owner")[0]?.status).toBe("held");
  expect(s.actions.list("owner")).toEqual([]);
});

test("deleting a revised archive message withdraws every version on every read surface", () => {
  const { s, api } = open();
  const session = api.pair(api.invite("owner"));
  const fixture = snapshot("owner");
  const version = (n: number, deleted = false) => ({
    ...fixture,
    position: n,
    rows: [
      {
        type: "message" as const,
        id: "source-1",
        version: n,
        at: n,
        ...(deleted
          ? { deleted: true }
          : { text: `Withdrawn revision ${n}`, role: "owner" as const }),
      },
    ],
  });
  s.importHistory("owner", version(1));
  s.importHistory("owner", version(2));
  expect(s.timeline.search("owner", "revision", 999)).toHaveLength(2);
  s.importHistory("owner", version(3, true));
  const after = s.store.head("owner").seq;
  s.importHistory("owner", version(3, true));
  expect(s.store.head("owner").seq).toBe(after);
  expect(s.timeline.search("owner", "revision", 999)).toEqual([]);
  expect(s.timeline.recent("owner", 999)).toEqual([]);
  const cached = api.history(session.token, 0).messages;
  expect(cached.every((m) => m.kind === "deleted" && !m.text)).toBe(true);
  expect(cached.filter((m) => m.replyTo)).toHaveLength(2);
  expect(s.store.db.prepare("SELECT COUNT(*) AS n FROM personal_delivery").get()?.n).toBe(0);
});

test("an out-of-order archive link attaches to its exact version after a later import", () => {
  const { s } = open();
  const base = snapshot("owner");
  const x = {
    type: "message" as const,
    id: "x",
    version: 1,
    at: 5,
    role: "owner" as const,
    text: "old",
  };
  const y = {
    type: "message" as const,
    id: "y",
    version: 1,
    at: 7,
    role: "assistant" as const,
    text: "reply",
    replyTo: { type: x.type, id: "x", version: 1 },
  };
  s.importHistory("owner", { ...base, rows: [{ ...x, text: "new", version: 2, at: 6 }, y] });
  expect(s.timeline.search("owner", "reply", 999)[0].replyTo).toBeUndefined();
  s.importHistory("owner", { ...base, position: 2, rows: [x] });
  const linked = s.timeline.search("owner", "reply", 999)[0];
  expect(s.timeline.get("owner", linked.replyTo ?? "")?.text).toBe("old");
  expect(s.timeline.page("owner", 0).latest).toBe(3);
});

test("the paired client retrieves one exact original and rejects a corrupt body or revoked session", async () => {
  const { s, api, handle } = open();
  const session = await pairDevice(origin, api.invite("owner"), handle);
  const client = personalClient(origin, session.token, handle);
  const save = (owner: string, n: number, artifactId?: string) =>
    s.artifacts.save(owner, {
      requestId: `r${n}`,
      kind: "document",
      title: "同名稿",
      bytes: new TextEncoder().encode(`版本${n}`),
      sourceMessage: `source-${n}`,
      artifactId,
      baseVersion: artifactId ? n - 1 : undefined,
    });
  const one = save("owner", 1);
  save("owner", 2, one.artifactId);
  const other = save("other", 1);
  expect((await client.originals()).map((v) => v.version)).toEqual([1, 2]);
  expect(new TextDecoder().decode(await client.original(one.artifactId, 1))).toBe("版本1");
  await expect(client.original(other.artifactId, 1)).rejects.toThrow();
  await expect(client.original(one.artifactId, 0)).rejects.toThrow();
  const broken = personalClient(origin, session.token, async (req) => {
    const result = await handle(req);
    return new Response(new Uint8Array([0]), { headers: result.headers });
  });
  await expect(broken.original(one.artifactId, 1)).rejects.toThrow();
  api.revoke("owner", session.deviceId);
  await expect(client.originals()).rejects.toThrow("revoked");
  await expect(client.original(one.artifactId, 1)).rejects.toThrow("revoked");
  await expect(client.typing(true)).rejects.toThrow("revoked");
});

test("the typing endpoint accepts one boolean, with no draft, owner or client clock", async () => {
  const { api, handle } = open();
  const session = await pairDevice(origin, api.invite("owner"), handle);
  const send = (body: unknown) =>
    handle(
      new Request(`${origin}/v1/typing`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${session.token}` },
        body: JSON.stringify(body),
      }),
    );
  expect((await send({ active: true })).status).toBe(200);
  for (const extra of [{ text: "private" }, { owner: "other" }, { until: 123 }])
    expect((await send({ active: true, ...extra })).status).toBe(400);
  expect((await send({ active: "true" })).status).toBe(400);
});
