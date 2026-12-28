import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as settle } from "node:timers/promises";
import { expect, onTestFinished, test, vi } from "vitest";
import { type HostChannel, managedHost } from "../src/host.ts";
import { type ManagedAdapters, profileBinding } from "../src/managed-capabilities.ts";
import type { PersonalService } from "../src/run.ts";

// Exercise host shutdown and real SQLite recovery without opening a socket or loading TLS files.
vi.mock("../src/https.ts", () => ({
  personalHttps: () =>
    Object.assign(new EventEmitter(), {
      listen(_port: number, _address: string, ready: () => void) {
        ready();
      },
      close() {},
    }),
}));
vi.mock("../src/host-files.ts", async (load) => ({
  ...(await load<typeof import("../src/host-files.ts")>()),
  hostFiles: (root: string) => ({
    root,
    capabilities: true,
    unchanged: () => true,
    owner: "owner",
    database: join(root, "service.sqlite"),
    tls: {},
    limits: { requests: 1, output: 128 },
  }),
}));

const owner = "owner";
const binding = { sender: "phone", bot: "bot", generation: 1 };
const account = { ...binding, owner };

test.each(["before transport", "accepted", "unknown", "timed out"])(
  "managed shutdown interrupts mail %s and never repeats a durable claim",
  async (phase) => {
    const root = mkdtempSync(join(tmpdir(), "managed-mail-stop-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(
      join(root, "capabilities.json"),
      JSON.stringify({
        version: 1,
        binding: profileBinding(account),
        zone: "UTC",
        enable: ["mail"],
      }),
      { mode: 0o600 },
    );
    const key = randomBytes(24).toString("hex");
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(Error("Unexpected transport"));
    onTestFinished(() => {
      network.mockRestore();
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => {
      entered = resolve;
    });
    const effects: string[] = [];
    const send = vi.fn<NonNullable<ManagedAdapters["mail"]>["send"]>(async ({ id }, signal) => {
      if (phase !== "before transport") effects.push(id);
      entered(signal);
      await gate;
      if (phase === "before transport") {
        signal.throwIfAborted();
        effects.push(id);
      }
      if (phase === "unknown") throw Error("No receipt");
      return { state: "accepted", receipt: "ack" };
    });
    let writer: PersonalService | undefined;
    const channel: HostChannel = {
      managedReadOnly: true,
      binding,
      attach(service) {
        writer = service;
        return { done: new Promise<void>(() => {}), stop: async () => {} };
      },
      adapters: {
        mail: {
          timeoutMs: phase === "timed out" ? 50 : undefined,
          account: () => ({ owner, id: "fixture", verified: true, canSendBody: true }),
          contacts: () => [
            {
              owner,
              id: "db",
              name: "王老师",
              qualifier: "数据库",
              address: "db@example.invalid",
              verified: true,
            },
          ],
          classify: async ({ input }) => ({
            op: "compose-send",
            recipient: { name: "王老师" },
            draft: "Local body",
            source: input.id,
            text: input.text,
          }),
          send,
        },
      },
    };
    await managedHost("init", root, key, channel);
    const open = async () => {
      writer = undefined;
      const host = await managedHost("serve", root, key, channel);
      if (!host || !writer) throw Error("Host did not attach");
      onTestFinished(() => host.stop());
      return { host, service: writer as PersonalService };
    };
    const { host, service: s } = await open();
    s.receive({ ...account, previous: "", next: "drain", continuous: true, messages: [] });
    const [request] = s.receive({
      ...account,
      previous: "drain",
      next: "received",
      continuous: true,
      messages: [{ ...account, id: "1", at: Date.now(), direct: true, text: "写好就发给王老师。" }],
    });
    const signal = await started;
    const [step] = s.actions.list(owner);
    expect(step.state).toBe("submitting");
    const closing = host.stop();
    const aborted = signal.aborted;
    // Let the listener stop first. An adapter may still confirm a pre-stop acceptance.
    await settle();
    if (phase === "timed out") await closing;
    release();
    await closing;
    expect(effects).toEqual(phase === "before transport" ? [] : [step.id]);
    const expected = {
      id: step.id,
      stopped: false,
      state: phase === "accepted" ? "accepted" : "unknown",
      receipt: phase === "accepted" ? "ack" : null,
    };
    const { service: restarted } = await open();
    restarted.receive({
      ...account,
      previous: "received",
      next: "recovered",
      continuous: true,
      messages: [],
    });
    await restarted.idle(owner);
    await restarted.mail?.submit(owner, request.id);
    expect(restarted.actions.list(owner)).toMatchObject([expected]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(network).not.toHaveBeenCalled();
    expect(aborted).toBe(true);
  },
);
