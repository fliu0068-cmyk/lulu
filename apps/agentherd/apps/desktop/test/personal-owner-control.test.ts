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
