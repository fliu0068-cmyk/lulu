import { personalClient } from "../../../../packages/personal-service/src/device-transport.ts";
import type { Message, PersonalIdentity, PersonalIpcEvent } from "../shared/personal.ts";
import { type DeviceCall, dispatchDevice } from "./bridge.ts";
import { createOriginalPickup } from "./originals.ts";

export type Port = (request: Request) => Promise<Response>;
export type SaveDialog = Parameters<typeof createOriginalPickup>[1];

// Scope every IPC reply and don't expose provider-side owner or device identifiers.
export function ownerDevice(
  auth: { origin: string; token: string; deviceId?: string },
  port: Port,
  choose: SaveDialog,
  publish: (event: PersonalIpcEvent) => void,
) {
  const client = personalClient(auth.origin, auth.token, port, 3500);
  const pickup = createOriginalPickup(client, choose);
  let identity: PersonalIdentity | undefined;
  let live = true;
  function display(message: Message): Message {
    if (!identity || identity.ownerId !== message.owner) throw Error("revoked");
    const { id, seq, at, version, role, source, text, replyTo, kind } = message;
    return { id, seq, at, version, role, source, text, replyTo, kind, owner: "owner" };
  }
  const bridge = {
    ...client,
    ...pickup,
    async identity() {
      const next = await pickup.identity();
      if (
        !next.ownerId ||
        !next.deviceId ||
        !Number.isSafeInteger(next.generation) ||
        (auth.deviceId && next.deviceId !== auth.deviceId) ||
        (identity &&
          (identity.ownerId !== next.ownerId ||
            identity.deviceId !== next.deviceId ||
            identity.generation !== next.generation))
      )
        throw Error("revoked");
      identity = next;
      return { ownerId: "owner", deviceId: "mac", generation: next.generation };
    },
    async history(after: number) {
      const { messages, latest } = await client.history(after);
      return { messages: messages.map(display), latest };
    },
  };
  const off = client.subscribe(
    (event) => {
      if (!live) return;
      if (typeof event === "string") {
        pickup.invalidate();
        publish(event);
      } else if (identity) {
        try {
          publish(display(event));
        } catch {
          publish("revoked");
        }
      }
    },
    () => publish("healthy-poll"),
  );
  return {
    request: async (call: DeviceCall) => {
      if (!live || (call?.type !== "identity" && !identity))
        return { ok: false, reason: "offline" } as const;
      return dispatchDevice(bridge, call);
    },
    invalidate: pickup.invalidate,
    close() {
      live = false;
      off();
      pickup.invalidate();
    },
  };
}
