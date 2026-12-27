// The private SSH child is replaced with a pipe to the isolated manager's loopback listener.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Duplex } from "node:stream";
import { pinnedTransport } from "../../../apps/desktop/src/personal/owner-https.ts";
import { createPersonalStore } from "../../../apps/desktop/src/renderer/src/personal-store.ts";
import { pairDevice, personalClient } from "../src/device-transport.ts";

const relay = `
const socket = require("node:net").connect(Number(process.argv[1]), "127.0.0.1");
socket.on("error", () => process.exit(1));
socket.on("close", () => process.exit());
process.stdin.pipe(socket).pipe(process.stdout);
`;

export async function continuity({ op, pass, until, count, events, halt, startDaemon, port }) {
  const invite = await op("invite");
  assert.ok(invite.ok && invite.origin === `https://127.0.0.1:${port}`);
  const lifetime = new AbortController();
  const active = new Set();
  function tunnel() {
    const child = spawn(process.execPath, ["-e", relay, String(port)], {
      env: {},
      stdio: ["pipe", "pipe", "ignore"],
    });
    const done = once(child, "close");
    active.add(done);
    done.then(() => active.delete(done));
    const pipe = Duplex.from({ readable: child.stdout, writable: child.stdin });
    pipe.once("close", () => child.kill());
    return pipe;
  }

  const transport = pinnedTransport(invite.origin, invite.cert, tunnel, lifetime.signal);
  let closeView;
  let notifications = 0;
  const notification = Object.getOwnPropertyDescriptor(globalThis, "Notification");
  Object.defineProperty(globalThis, "Notification", {
    configurable: true,
    value: class {
      constructor() {
        notifications++;
      }
    },
  });
  try {
    const session = await pairDevice(invite.origin, invite.invite, transport);
    const client = personalClient(invite.origin, session.token, transport, 3500);
    const identity = await client.identity();
    const view = createPersonalStore(client);
    closeView = view.start();
    const state = view.getState;
    await until(() => state().phase === "online" && state().sequence === 2, "Mac catch-up");
    const first = state().messages.map(({ id }) => id);
    const rows = () => state().messages.map(({ seq, source, text }) => [seq, source, text]);
    const start = [
      [1, "weixin", "合成提问"],
      [2, "service", "合成回答"],
    ];
    assert.deepEqual(rows(), start);
    await view.reconnect();
    assert.deepEqual(
      state().messages.map(({ id }) => id),
      first,
    );
    assert.deepEqual((await client.history(2)).messages, []);
    assert.equal(count("send"), 1);
    assert.equal(notifications, 0);

    view.edit("合成电脑追问");
    await view.send();
    await until(() => count("send") === 3, "phone synchronization");
    await view.reconnect();
    const complete = [...start, [3, "desktop", "合成电脑追问"], [4, "service", "合成接续回答"]];
    assert.deepEqual(rows(), complete);
    const ids = state().messages.map(({ id }) => id);
    assert.equal(new Set(ids).size, 4);
    const verify = () => {
      assert.equal(count("qr"), 1);
      assert.equal(count("phone"), 1);
      assert.equal(count("model"), 2);
      assert.equal(count("send"), 3);
      assert.deepEqual(
        events().filter((line) => line.startsWith("wire ")),
        ["wire first reply", "wire Mac turn", "wire second reply"],
      );
      assert.equal(count("unsafe"), 0);
      assert.equal(count("redirect permitted"), 0);
      assert.equal(notifications, 0);
    };
    verify();
    await pass("stop");
    await view.reconnect();
    assert.equal(state().phase, "offline");
    assert.deepEqual(rows(), complete);
    await halt();
    await startDaemon();
    assert.equal((await op("status")).service, "stopped");
    await pass("start");
    await until(async () => (await op("status")).canSend, "bound context after restart");
    await view.reconnect();
    assert.deepEqual(await client.identity(), identity);
    assert.equal(state().phase, "online");
    assert.deepEqual(
      state().messages.map(({ id }) => id),
      ids,
    );
    assert.deepEqual(rows(), complete);
    assert.deepEqual(
      (await client.history(0)).messages.map(({ id }) => id),
      ids,
    );
    assert.deepEqual((await client.history(4)).messages, []);
    await pass("revoke", { device: session.deviceId });
    await view.reconnect();
    assert.equal(state().phase, "revoked");
    assert.equal(state().messages.length, 0);
    // Reconnect can fail on identity, and client.history() can fail on the later ack.
    const revokedHistory = await transport(
      new Request(`${invite.origin}/v1/history`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${session.token}` },
        body: JSON.stringify({ after: 0 }),
      }),
    );
    assert.equal(revokedHistory.status, 401);
    assert.deepEqual(await revokedHistory.json(), { error: "revoked" });
    await assert.rejects(client.send({ requestId: "revoked", text: "已撤销" }), /revoked/);
    await pass("stop");
    verify();
    const status = await op("status");
    assert.equal(status.attempts, 2);
    assert.equal(status.remainingSends, 3);
  } finally {
    closeView?.();
    lifetime.abort();
    await Promise.allSettled([...active]);
    if (notification) Object.defineProperty(globalThis, "Notification", notification);
    else delete globalThis.Notification;
  }
}
