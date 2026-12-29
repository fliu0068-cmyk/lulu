import { afterEach, expect, it, vi } from "vitest";
import { ControlFailure } from "../src/personal/owner-control.ts";
import { nextStep } from "../src/personal/owner-guidance.ts";
import type { Saved } from "../src/personal/owner-profile.ts";
import { ownerSession } from "../src/personal/owner-session.ts";
import type { OwnerState } from "../src/shared/personal-owner.ts";

const auth = {
  deviceId: "00c4459c-6bc2-4c7c-847f-90d8a838689f",
  ownerId: "synthetic",
  generation: 1,
};
const token = "x".repeat(43);
const invite = {
  origin: "https://127.0.0.1:4444",
  invite: "a".repeat(43),
  cert: "fixture certificate",
};
const folder = { connectionDirectory: "/synthetic" };
const fingerprint = "a".repeat(64);
const settled = {
  service: "running",
  model: "configured",
  weixin: "offline",
  canSend: false,
  attempts: 0,
  limit: 80,
  remainingSends: 6,
};
function fixture(previous?: Saved) {
  const profile = {
    read: () => previous,
    write: vi.fn((v: Saved) => {
      previous = v;
    }),
    clear: vi.fn(() => {
      previous = undefined;
    }),
  };
  const api = vi.fn(async (req: Request) => {
    switch (new URL(req.url).pathname) {
      case "/v1/pair":
        return Response.json({ ...auth, token });
      case "/v1/identity":
        return Response.json({ ...auth, extra: "private" });
      case "/v1/history":
        return Response.json({ messages: [], latest: 0 });
      default:
        return Response.json({});
    }
  });
  const link = { fingerprint, control: vi.fn(), pinned: vi.fn(() => api), close: vi.fn() };
  const status = { ...settled, service: "stopped" };
  const execute = vi.fn(
    async (_open: unknown, command: { op: string }): Promise<Record<string, unknown>> => {
      if (command.op === "invite") return invite;
      if (command.op === "start") status.service = "running";
      if (command.op === "status") return { ...status, extra: "private" };
      return {};
    },
  );
  const state = vi.fn<(s: OwnerState) => void>();
  const event = vi.fn();
  const options = {
    profile,
    state,
    event,
    choose: async () => folder.connectionDirectory,
    save: async () => undefined,
    open: () => link,
    execute,
  };
  const owner = ownerSession(options);
  return { owner, link, api, execute, state, profile, event, options };
}
afterEach(() => vi.useRealTimers());

it("starts without login, pairs only once, resumes the same session and rejects replaced IPC", async () => {
  const { owner, api, execute, profile, state, options, link } = fixture();
  await owner.start(Promise.resolve(undefined));
  expect(nextStep(owner.read())[0]).toBe("choose");
  await owner.act(0, "choose");
  expect(nextStep(owner.read())[0]).toBe("connect");
  await Promise.all([owner.act(0, "connect"), owner.act(0, "connect")]);
  expect(execute.mock.calls.map(([, c]) => c.op)).toEqual([
    "status",
    "status",
    "start",
    "status",
    "invite",
  ]);
  expect(link.pinned).toHaveBeenCalledExactlyOnceWith(invite.origin, invite.cert);
  expect(api).toHaveBeenCalledTimes(1);
  expect(profile.read()?.session).toEqual({
    origin: invite.origin,
    cert: invite.cert,
    token,
    deviceId: auth.deviceId,
  });
  expect(JSON.stringify(state.mock.calls)).not.toContain("private");
  expect(JSON.stringify(state.mock.calls)).not.toContain(token);
  expect(await owner.request(1, { type: "identity" })).toEqual({
    ok: true,
    value: { deviceId: "mac", ownerId: "owner", generation: 1 },
  });
  owner.close();
  const resumed = ownerSession(options);
  await resumed.start(Promise.resolve({ connectionDirectory: "/ignored" }));
  expect(resumed.read().paired).toBe(true);
  expect(api).toHaveBeenCalledTimes(2);
  expect(link.pinned).toHaveBeenCalledTimes(2);
  expect(profile.read()?.connectionDirectory).toBe(folder.connectionDirectory);
  await resumed.act(1, "forget");
  expect(profile.read()).toBeUndefined();
  expect(await resumed.request(1, { type: "identity" })).toEqual({ ok: false, reason: "revoked" });
  expect(link.close).toHaveBeenCalledTimes(2);
  resumed.close();
});
it("drops late replies and forgotten destinations, including a pairing that completes after disconnect", async () => {
  const { owner, execute, api, profile } = fixture();
  const late = Promise.withResolvers<Record<string, unknown>>();
  execute.mockReturnValueOnce(late.promise);
  const start = owner.start(Promise.resolve(folder));
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
  await owner.act(0, "forget");
  late.resolve(settled);
  await start;
  expect(owner.read().status).toBeUndefined();
  const pair = Promise.withResolvers<Response>();
  api.mockReturnValueOnce(pair.promise);
  await owner.act(1, "choose");
  const pending = owner.act(1, "connect");
  await vi.waitFor(() => expect(api).toHaveBeenCalledOnce());
  await owner.act(1, "forget");
  pair.resolve(Response.json({ ...auth, token }));
  await pending;
  expect(owner.read()).toMatchObject({ paired: false, configured: false });
  expect(profile.read()).toBeUndefined();
  owner.close();
});
it("rejects a changed host on reload and never auto-enrolls revoked devices", async () => {
  const invalid = fixture({ ...folder, fingerprint: "b".repeat(64) });
  await invalid.owner.start(Promise.resolve(folder));
  expect(invalid.owner.read().error).toBe("folder");
  expect(invalid.execute).not.toHaveBeenCalled();
  invalid.owner.close();
  const { owner, api, execute, profile } = fixture();
  await owner.start(Promise.resolve(folder));
  await owner.act(0, "connect");
  api.mockResolvedValueOnce(Response.json({}, { status: 401 }));
  await owner.request(1, { type: "identity" });
  expect(owner.read()).toMatchObject({ paired: false, revoked: true });
  expect(profile.read()?.session).toBeUndefined();
  await owner.act(owner.read().scope, "refresh");
  expect(execute.mock.calls.filter(([, c]) => c.op === "invite")).toHaveLength(1);
  await owner.act(owner.read().scope, "connect");
  expect(owner.read().paired).toBe(true);
  expect(execute.mock.calls.filter(([, c]) => c.op === "invite")).toHaveLength(2);
  owner.close();
});
it("does not keep stale service readiness and distinguishes failed or cancelled login", async () => {
  const { owner, execute } = fixture();
  await owner.start(Promise.resolve(folder));
  for (const code of ["identity", "cancelled", "expired"] as const) {
    execute.mockRejectedValueOnce(new ControlFailure(code));
    await owner.act(0, "login");
    expect(owner.read().error).toBe(code);
    expect(owner.read().status).toBeUndefined();
    expect(nextStep(owner.read())[0]).toBe("refresh");
    await owner.act(0, "refresh");
  }
  expect(
    nextStep({ ...owner.read(), status: { ...owner.read().status, model: "missing" } })[0],
  ).toBe("model");
  expect(
    nextStep({ ...owner.read(), status: { ...owner.read().status, weixin: "unbound" } })[0],
  ).toBe("login");
  owner.close();
});
it("expires all subscriptions on disconnect and never polls across destinations", async () => {
  vi.useFakeTimers();
  const { owner, api, event } = fixture();
  await owner.start(Promise.resolve(folder));
  await owner.act(0, "connect");
  api.mockRejectedValueOnce(Error("network"));
  await vi.advanceTimersByTimeAsync(3500);
  expect(event).toHaveBeenCalledWith(1, "offline");
  await vi.advanceTimersByTimeAsync(3500);
  expect(event).toHaveBeenCalledWith(1, "reconnect");
  const count = api.mock.calls.length;
  await owner.act(1, "forget");
  await vi.advanceTimersByTimeAsync(8000);
  expect(api).toHaveBeenCalledTimes(count);
  owner.close();
});

it("fails closed on storage errors and does not replace a remembered pin from a pipe", async () => {
  const { owner, link, profile, execute } = fixture();
  await owner.start(Promise.resolve(undefined));
  profile.write.mockImplementationOnce(() => {
    throw Error("private input");
  });
  await owner.act(0, "choose");
  expect(owner.read()).toMatchObject({ configured: false, error: "storage", busy: undefined });
  expect(link.close).toHaveBeenCalledOnce();
  expect(execute).not.toHaveBeenCalled();
  owner.close();
});
it("preserves managed settings during an ephemeral legacy session", async () => {
  const previous = { ...folder, fingerprint };
  const { owner, profile, execute } = fixture(previous);
  await owner.start(Promise.resolve({ origin: "https://localhost:8443", token }));
  expect(owner.read().legacy).toBe(true);
  await owner.act(owner.read().scope, "forget");
  expect(profile.read()).toEqual(previous);
  expect(execute).not.toHaveBeenCalled();
  owner.close();
});

it("keeps the paired identity after a failed revocation and retries the same device", async () => {
  const { owner, profile, execute } = fixture();
  await owner.start(Promise.resolve(folder));
  await owner.act(0, "connect");
  const saved = profile.read();
  execute.mockRejectedValueOnce(new ControlFailure("storage"));
  await owner.act(1, "revoke");
  expect(owner.read()).toMatchObject({ paired: true, error: "storage", scope: 1 });
  expect(owner.read().revoked).toBeFalsy();
  expect(profile.read()).toEqual(saved);
  expect(await owner.request(1, { type: "identity" })).toMatchObject({ ok: true });
  await owner.act(1, "refresh");
  await owner.act(1, "revoke");
  expect(
    execute.mock.calls.map(([, frame]) => frame).filter((frame) => frame.op === "revoke"),
  ).toEqual(Array(2).fill({ op: "revoke", device: auth.deviceId }));
  expect(owner.read()).toMatchObject({ paired: false, revoked: true });
  expect(profile.read()?.session).toBeUndefined();
  owner.close();
});

it("keeps a paired Mac on refresh during a receive outage and catch-up", async () => {
  const { owner, execute } = fixture();
  try {
    await owner.start(Promise.resolve(folder));
    await owner.act(0, "connect");
    expect(owner.read()).toMatchObject({ paired: true, status: settled });
    const [action, label, help, heading] = nextStep(owner.read());
    expect([action, label]).toEqual(["refresh", "刷新状态"]);
    expect(help).toMatch(/临时.*重试.*稍后.*刷新/);
    expect(help).toMatch(/持续.*检查/);
    expect(help + heading).not.toMatch(/暂停|扫码|失效/);

    execute.mockClear().mockResolvedValueOnce({ ...settled, weixin: "recovering" });
    await owner.act(owner.read().scope, action);
    expect(execute.mock.calls.map(([, request]) => request.op)).toEqual(["status"]);
    const [retry, , progress] = nextStep(owner.read());
    expect(retry).toBe("refresh");
    expect(progress).toContain("补收");
  } finally {
    owner.close();
  }
});

it("keeps receiving when a response is limited, then refreshes without a scan", async () => {
  const { owner, execute, state } = fixture();
  const asOf = Date.UTC(2026, 11, 29);
  const window = {
    state: "limited",
    asOf,
    lastInboundAt: asOf - 60_000,
    expiresAt: asOf + 86_340_000,
    accepted: 2,
    uncertain: 1,
  };
  const frame = {
    ...settled,
    weixin: "polling",
    usagePolicy: "pilot",
    ongoingCanSend: false,
    submissions: 3,
    remainingSends: 3,
  };
  try {
    await owner.start(Promise.resolve(folder));
    await owner.act(0, "connect");
    const refresh = () => owner.act(owner.read().scope, "refresh");
    execute
      .mockClear()
      .mockResolvedValueOnce({ ...frame, replyWindow: { ...window, extra: "private" } });
    await refresh();
    expect(owner.read().status).toMatchObject({ weixin: "polling", canSend: false });
    expect(JSON.stringify(state.mock.calls)).not.toContain("private");
    const [action, , help, heading] = nextStep(owner.read());
    expect(action).toBe("refresh");
    expect(heading).toContain("受限");
    expect(help).toMatch(/收信.*微信.*文字/);
    expect(help + heading).not.toMatch(/暂停|扫码|失效/);
    execute.mockResolvedValueOnce({
      ...frame,
      canSend: true,
      replyWindow: {
        ...window,
        state: "open",
        lastInboundAt: asOf,
        expiresAt: asOf + 86_400_000,
        accepted: 0,
        uncertain: 0,
      },
    });
    await refresh();
    expect(nextStep(owner.read())[3]).toContain("具备回复条件");
    expect(owner.read().status?.replyWindow?.accepted).toBe(0);
    execute.mockResolvedValueOnce({ ...frame, replyWindow: { ...window, state: "invalid" } });
    await refresh();
    expect(owner.read().status).toBeUndefined();
    expect(owner.read().checked).toBeUndefined();
    expect(execute.mock.calls.map(([, request]) => request.op)).toEqual([
      "status",
      "status",
      "status",
    ]);
  } finally {
    owner.close();
  }
});

it("keeps a paired Mac on pause before a same-account scan when login expires", async () => {
  const { owner, execute } = fixture();
  try {
    await owner.start(Promise.resolve(folder));
    await owner.act(0, "connect");
    execute.mockResolvedValueOnce({ ...settled, weixin: "expired" });
    await owner.act(owner.read().scope, "refresh");
    const [action, , help, heading] = nextStep(owner.read());
    expect(action).toBe("pause");
    expect(heading).toContain("登录已失效");
    expect(help).toMatch(/先暂停.*原账号扫码/);

    execute
      .mockClear()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        ...settled,
        service: "stopped",
        weixin: "expired",
      });
    await owner.act(owner.read().scope, action);
    expect(execute.mock.calls.map(([, request]) => request.op)).toEqual(["stop", "status"]);
    expect(nextStep(owner.read())[0]).toBe("login");
  } finally {
    owner.close();
  }
});

it("offers an explicit pause before renewing an expired automatic resume", async () => {
  const { owner, execute } = fixture();
  let paused = false;
  execute.mockImplementation(async (_, { op }) => {
    if (op === "stop") {
      paused = true;
      return {};
    }
    expect(op).toBe("status");
    return {
      ...settled,
      service: paused ? "stopped" : "failed",
      weixin: "expired",
      model: paused ? "configured" : "unavailable",
      usagePolicy: paused ? "ongoing" : "unavailable",
      submissions: 7,
      attempts: 4,
      limit: paused ? null : 1,
      remainingSends: paused ? null : 0,
      ongoingCanSend: false,
    };
  });
  try {
    await owner.start(Promise.resolve(folder));
    expect(nextStep(owner.read())[0]).toBe("pause");
    await owner.act(owner.read().scope, "pause");
    expect(execute.mock.calls.map(([, request]) => request.op)).toEqual([
      "status",
      "stop",
      "status",
    ]);
    expect(nextStep(owner.read())[0]).toBe("login");
    expect(owner.read().status).toMatchObject({ attempts: 4, submissions: 7, canSend: false });
  } finally {
    owner.close();
  }
});

it("keeps one model selection for the same connection and refuses changes on legacy or running hosts", async () => {
  const { owner, execute, profile } = fixture();
  await owner.start(Promise.resolve(undefined));
  await owner.act(0, "choose");
  const snapshot = profile.read();
  await owner.act(0, "tokenPlan");
  expect(execute.mock.calls.map(([, c]) => c.op)).not.toContain("tokenPlan");
  let modelRoute = "deepseek-flash",
    service = "stopped";
  execute.mockImplementation(async (_open, c) => {
    if (c.op === "tokenPlan") modelRoute = "deepseek-v4.1-flash-1214";
    if (c.op === "restoreDeepSeek") modelRoute = "deepseek-flash";
    if (c.op === "status") return { ...settled, service, modelRoute };
    return { ok: true };
  });
  await owner.act(0, "refresh");
  await owner.act(0, "tokenPlan");
  expect(owner.read().status?.modelRoute).toBe("deepseek-v4.1-flash-1214");
  service = "running";
  await owner.act(0, "refresh");
  await owner.act(0, "restoreDeepSeek");
  expect(modelRoute).toBe("deepseek-v4.1-flash-1214");
  service = "stopped";
  await owner.act(0, "refresh");
  await owner.act(0, "restoreDeepSeek");
  expect(owner.read().status?.modelRoute).toBe("deepseek-flash");
  expect(profile.read()).toEqual(snapshot);
  owner.close();
});
