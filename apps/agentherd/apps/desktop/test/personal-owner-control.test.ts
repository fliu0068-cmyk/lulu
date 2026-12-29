import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { expect, it } from "vitest";
import { exchange, statusOf } from "../src/personal/owner-control.ts";
import { nextStep, replyStatusAt, windowLabel } from "../src/personal/owner-guidance.ts";

function actor(line: string) {
  return () =>
    spawn(
      process.execPath,
      [
        "-e",
        `
    const send = (f) => process.stdout.write(JSON.stringify(f)+"\\n");
    require("node:readline").createInterface({input:process.stdin}).on("line",text=>{
      const frame=JSON.parse(text);
      ${line}
    });
  `,
      ],
      { stdio: "pipe", env: {} },
    );
}
const signal = new AbortController().signal;

it("keeps the scan duplex open, including leading zeroes and more than one challenge", async () => {
  const remote = actor(`
    if(frame.op==="login"){send({event:"qr",png:"data:image/png;base64,AAAA"});send({event:"verify"});}
    else if(frame.op==="verify"&&frame.code==="012") {
      if(!global.sent) {global.sent=true;send({event:"verify"});}
      else send({ok:true});
    }else process.exit(1);
  `);
  const local = actor('if(frame.event==="verify") send({code:"012"});');
  expect(await exchange(remote, { op: "login" }, signal, local)).toEqual({ ok: true });
  expect(
    await exchange(
      actor('send({ok:frame.op==="model" && frame.key==="x".repeat(16)})'),
      { op: "model" },
      signal,
      actor('send({key:"x".repeat(16)})'),
    ),
  ).toEqual({ ok: true });
});
it("stops both ends on cancellation and rejects unbounded or unexpected replies", async () => {
  const children: ChildProcessWithoutNullStreams[] = [];
  const track = (code: string) => () => {
    const c = actor(code)();
    children.push(c);
    return c;
  };
  await expect(
    exchange(
      track('send({event:"qr",png:"data:image/png;base64,AAAA"})'),
      { op: "login" },
      signal,
      track('send({op:"cancel"})'),
    ),
  ).rejects.toMatchObject({ code: "cancelled" });
  expect(children.every((c) => c.killed || c.exitCode !== null)).toBe(true);
  for (const code of [
    "send({ok:true});send({ok:true})",
    'send({unexpected:"x".repeat(71000)})',
    'send({event:"verify"})',
    "send({ok:true,extra:true})",
    "process.exit(1)",
  ]) {
    await expect(exchange(actor(code), { op: "start" }, signal)).rejects.toThrow("unavailable");
  }
  await expect(
    exchange(actor('send({ok:false,error:"unexpected private output"})'), { op: "status" }, signal),
  ).rejects.toThrow("unavailable");
  await expect(exchange(actor(""), { op: "login" }, AbortSignal.timeout(100))).rejects.toThrow(
    "cancelled",
  );
});
it("projects public fields only and rejects inconsistent send readiness", () => {
  const state = {
    service: "running",
    model: "configured",
    weixin: "offline",
    canSend: false,
    attempts: null,
    limit: 100,
    remainingSends: 6,
  };
  expect(statusOf({ ...state, extra: "private" })).toEqual(state);
  expect(() => statusOf({ ...state, canSend: true })).toThrow();
  expect(() => statusOf({ ...state, model: "unrecognized" })).toThrow();
  expect(() => statusOf({ ...state, attempts: -1 })).toThrow();
});

it("accepts a checked ongoing signal without granting a legacy allowance", () => {
  const legacy = {
    service: "running",
    model: "configured",
    weixin: "polling",
    canSend: false,
    attempts: 9,
    limit: null,
    remainingSends: null,
  };
  // This is the exact field subset understood by pre-policy clients.
  expect(statusOf(legacy)).toEqual(legacy);
  const ongoing = {
    ...legacy,
    usagePolicy: "ongoing",
    ongoingCanSend: true,
    submissions: 12,
  };
  expect(statusOf(ongoing)).toEqual({
    ...legacy,
    canSend: true,
    usagePolicy: "ongoing",
    submissions: 12,
  });
  expect(statusOf({ ...ongoing, service: "stopped", ongoingCanSend: false }).canSend).toBe(false);
  for (const change of [
    { usagePolicy: "unknown" },
    { usagePolicy: undefined },
    { usagePolicy: "pilot" },
    { canSend: true },
    { limit: 9 },
    { remainingSends: 1 },
    { ongoingCanSend: "yes" },
    { ongoingCanSend: undefined },
    { submissions: -1 },
    { submissions: null },
    { submissions: Number.MAX_SAFE_INTEGER },
    { submissions: Number.MAX_SAFE_INTEGER + 1 },
    { attempts: null },
    { service: "stopped" },
    { weixin: "recovering" },
  ])
    expect(() => statusOf({ ...ongoing, ...change })).toThrow();
  const pilot = { ...legacy, limit: 10, remainingSends: 2, canSend: true };
  expect(statusOf(pilot)).toEqual(pilot);
  for (const change of [{ limit: null }, { attempts: null }, { remainingSends: 7 }])
    expect(() => statusOf({ ...pilot, ...change })).toThrow();
  const current = { ...pilot, usagePolicy: "pilot", submissions: 4, ongoingCanSend: false };
  expect(statusOf(current).canSend).toBe(true);
  expect(() => statusOf({ ...current, submissions: 6 })).toThrow();
  expect(() => statusOf({ ...current, ongoingCanSend: true })).toThrow();
  expect(() => statusOf({ ...current, usagePolicy: "unavailable" })).toThrow();
});

it("keeps the reply window separate from usage and rejects misleading availability", () => {
  const lastInboundAt = Date.UTC(2026, 11, 28, 2);
  const expiresAt = lastInboundAt + 86_400_000;
  const window = {
    state: "open",
    asOf: expiresAt - 1,
    lastInboundAt,
    expiresAt,
    accepted: 10,
    uncertain: 1,
  };
  const frame = {
    service: "running",
    model: "configured",
    weixin: "polling",
    canSend: false,
    remainingSends: null,
    attempts: 4,
    limit: null,
    usagePolicy: "ongoing",
    ongoingCanSend: true,
    submissions: 40,
  };
  const status = statusOf({ ...frame, replyWindow: { ...window, extra: "private" } });
  expect(status.replyWindow).toEqual(window);
  expect(status.canSend).toBe(true);
  expect(status.remainingSends).toBeNull();
  const disabled = { ...frame, ongoingCanSend: false };
  for (const replyWindow of [
    { ...window, state: "limited" },
    { ...window, state: "elapsed", asOf: expiresAt },
    { ...window, state: "unknown" },
    {
      ...window,
      state: "waiting",
      lastInboundAt: null,
      expiresAt: null,
      accepted: 0,
      uncertain: 0,
    },
  ]) {
    expect(statusOf({ ...disabled, replyWindow }).replyWindow).toEqual(replyWindow);
    expect(() => statusOf({ ...frame, replyWindow })).toThrow("invalid");
  }
  for (const replyWindow of [
    null,
    false,
    [],
    {},
    { ...window, state: "expired" },
    { ...window, state: "elapsed" },
    { ...window, state: "waiting" },
    { ...window, state: "waiting", lastInboundAt: null, expiresAt: null },
    { ...window, state: "limited", asOf: expiresAt },
    { ...window, state: "limited", asOf: lastInboundAt - 1 },
    { ...window, lastInboundAt: null },
    { ...window, expiresAt: null },
    { ...window, expiresAt: expiresAt + 1 },
    { ...window, asOf: expiresAt },
    { ...window, asOf: lastInboundAt - 1 },
    { ...window, asOf: Number.MAX_SAFE_INTEGER },
    { ...window, accepted: -1 },
    { ...window, accepted: null },
    { ...window, uncertain: 1.5 },
    { ...window, uncertain: "0" },
  ])
    expect(() => statusOf({ ...disabled, replyWindow })).toThrow("invalid");
});

it("expires the display on service time and never upgrades a restricted or offline report", () => {
  const lastInboundAt = Date.UTC(2026, 11, 28, 2);
  const expiresAt = lastInboundAt + 86_400_000;
  const checked = Date.UTC(2026, 11, 31);
  const replyWindow = {
    state: "open" as const,
    asOf: expiresAt - 60_000,
    lastInboundAt,
    expiresAt,
    accepted: 2,
    uncertain: 0,
  };
  const status = statusOf({
    service: "running",
    model: "configured",
    weixin: "polling",
    canSend: true,
    limit: 20,
    attempts: 4,
    remainingSends: 4,
    replyWindow,
  });
  const owner = { revision: 2, scope: 1, configured: true, paired: true, checked, status };
  expect(windowLabel({ ...replyWindow, asOf: lastInboundAt })).toBe("预计还剩 24 小时");
  expect(windowLabel({ ...replyWindow, asOf: expiresAt - 4_620_000 })).toBe(
    "预计还剩 1 小时 17 分钟",
  );
  expect(windowLabel(replyWindow)).toBe("预计还剩 1 分钟");
  const before = replyStatusAt(owner, checked + 59_999);
  expect(before?.canSend).toBe(true);
  expect(before?.replyWindow && windowLabel(before.replyWindow)).toBe("预计不足 1 分钟");
  expect(replyStatusAt(owner, checked + 60_000)).toMatchObject({
    canSend: false,
    replyWindow: { state: "elapsed" },
  });
  expect(nextStep(owner, checked + 60_000)[3]).toContain("预计已结束");
  expect(replyStatusAt(owner, checked - 1)).toMatchObject({
    canSend: false,
    replyWindow: { state: "unknown" },
  });
  expect(status.canSend).toBe(true);
  const unavailable = { ...owner, status: { ...status, canSend: false } };
  expect(replyStatusAt(unavailable, checked)?.canSend).toBe(false);
  expect(nextStep(unavailable, checked)[3]).toContain("暂时不能发送");
  for (const weixin of ["offline", "recovering", "expired"] as const) {
    const blocked = { ...owner, status: { ...status, weixin, canSend: false } };
    expect(nextStep(blocked, checked + 60_000)[3]).not.toContain("回复窗口");
    expect(nextStep(blocked, checked)[0]).toBe(weixin === "expired" ? "pause" : "refresh");
  }
});

it("offers the plan only on an advertised route and submits its key only on the private link", async () => {
  const base = {
    service: "stopped",
    model: "configured",
    weixin: "offline",
    canSend: false,
    attempts: 2,
    limit: 8,
    remainingSends: 5,
  };
  expect(statusOf(base).modelRoute).toBeUndefined();
  const modelRoute = "deepseek-v4.1-flash-1214";
  expect(statusOf({ ...base, modelRoute, secret: "hidden" })).toEqual({ ...base, modelRoute });
  expect(() => statusOf({ ...base, modelRoute: "unknown" })).toThrow();
  const remote = actor(
    'send({ok:frame.op==="tokenPlan" && frame.key==="sk-sp-"+"x".repeat(16) && Object.keys(frame).length===2})',
  );
  await expect(
    exchange(
      remote,
      { op: "tokenPlan" },
      signal,
      actor('if(frame.op==="model") send({key:"sk-sp-"+"x".repeat(16)})'),
    ),
  ).resolves.toEqual({ ok: true });
  let opened = false;
  await expect(
    exchange(
      () => {
        opened = true;
        return remote();
      },
      { op: "tokenPlan" },
      signal,
      actor('send({key:"sk-"+"x".repeat(16)})'),
    ),
  ).rejects.toThrow();
  expect(opened).toBe(false);
});
