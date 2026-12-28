import { expect, test, vi } from "vitest";
import {
  deviceHandler,
  PersonalService,
  pairDevice,
  personalClient,
} from "../../../packages/personal-service/src/run.ts";
import { dispatchDevice, rendererClient } from "../src/personal/bridge.ts";

test("the privileged bridge exposes only the device surface, without bearer data or host APIs", async () => {
  const s = new PersonalService({ path: ":memory:", conversation: async () => "hello" });
  try {
    const origin = "https://personal.example";
    const port = deviceHandler(origin, s.devices);
    const session = await pairDevice(origin, s.devices.invite("owner"), port);
    const connection = personalClient(origin, session.token, port);
    const client = rendererClient(
      (call) => dispatchDevice(connection, call),
      (fn) => connection.subscribe(fn),
    );
    expect(Object.keys(client).sort()).toEqual([
      "history",
      "identity",
      "originals",
      "saveOriginal",
      "send",
      "stop",
      "subscribe",
      "typing",
    ]);
    expect(JSON.stringify(await client.identity())).not.toContain(session.token);
    await client.send({ requestId: "1", text: "hi" });
    await s.idle("owner");
    expect((await client.history(0)).messages.map((m) => m.text)).toEqual(["hi", "hello"]);
    s.devices.revoke("owner", session.deviceId);
    await expect(client.history(0)).rejects.toThrow("revoked");
    await expect(client.stop("2")).rejects.toThrow("revoked");
  } finally {
    s.close();
  }
});

test("only a boolean crosses the activity bridge, including on the real device route", async () => {
  const s = new PersonalService({ path: ":memory:" });
  try {
    const origin = "https://personal.example";
    const session = s.devices.pair(s.devices.invite("owner"));
    const handle = deviceHandler(origin, s.devices);
    const seen: unknown[] = [];
    const connection = personalClient(origin, session.token, async (request) => {
      seen.push(await request.clone().json());
      return handle(request);
    });
    const client = rendererClient((call) => dispatchDevice(connection, call), connection.subscribe);
    await client.typing?.(true);
    await client.typing?.(false);
    for (const call of [
      { type: "typing", active: "draft" },
      { type: "typing", active: true, owner: "other", time: 1 },
    ]) {
      expect((await dispatchDevice(connection, call as never)).ok).toBe(false);
    }
    expect(seen).toEqual([{ active: true }, { active: false }]);
    s.devices.revoke("owner", session.deviceId);
    await expect(client.typing?.(true)).rejects.toThrow("revoked");
  } finally {
    s.close();
  }
});

test("a rejected IPC call never relays the error text to the renderer", async () => {
  const client = rendererClient(
    vi.fn().mockRejectedValue(Error("transport detail")),
    () => () => {},
  );
  await expect(client.originals?.()).rejects.toThrow(/^offline$/u);
});
