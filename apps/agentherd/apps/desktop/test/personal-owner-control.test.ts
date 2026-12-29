import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { expect, it } from "vitest";
import { exchange, statusOf } from "../src/personal/owner-control.ts";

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
