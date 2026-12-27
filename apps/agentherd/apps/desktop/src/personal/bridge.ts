import type { Message } from "../../../../packages/personal-service/src/types.ts";
import type {
  OriginalSaveResult,
  OriginalSummary,
  PersonalClient,
  PersonalIdentity,
  PersonalIpcEvent,
} from "../shared/personal.ts";

type Submission = Parameters<PersonalClient["send"]>[0];
export type DeviceCall =
  | { type: "identity" }
  | { type: "typing"; active: boolean }
  | { type: "originals" }
  | { type: "saveOriginal"; artifactId: string; version: number }
  | { type: "history"; after: number }
  | { type: "send"; input: Submission }
  | { type: "stop"; id: string };
interface Values {
  identity: PersonalIdentity;
  typing: undefined;
  originals: readonly OriginalSummary[];
  saveOriginal: OriginalSaveResult;
  history: { messages: readonly Message[]; latest: number };
  send: undefined;
  stop: undefined;
}
export type BridgeReply =
  | { ok: true; value: Values[keyof Values] }
  | { ok: false; reason: "revoked" | "offline" };

export async function dispatchDevice(
  client: PersonalClient & { captureDisconnect?: () => (allowRelist: boolean) => void },
  input: DeviceCall,
): Promise<BridgeReply> {
  // A failed chat request takes the renderer offline before the next device poll.
  const disconnect = ["history", "send", "stop"].includes(input?.type)
    ? client.captureDisconnect?.()
    : undefined;
  try {
    switch (input.type) {
      case "identity":
        return { ok: true, value: await client.identity() };
      case "typing":
        if (!client.typing || typeof input.active !== "boolean" || Object.keys(input).length !== 2)
          return { ok: false, reason: "offline" };
        await client.typing(input.active);
        return { ok: true, value: undefined };
      case "originals":
        if (!client.originals || !client.saveOriginal || Object.keys(input).length !== 1)
          return { ok: false, reason: "offline" };
        return { ok: true, value: await client.originals() };
      case "saveOriginal":
        if (
          !client.saveOriginal ||
          Object.keys(input).length !== 3 ||
          typeof input.artifactId !== "string" ||
          !input.artifactId.trim() ||
          input.artifactId.length > 256 ||
          !Number.isSafeInteger(input.version) ||
          input.version < 1
        )
          return { ok: false, reason: "offline" };
        return { ok: true, value: await client.saveOriginal(input.artifactId, input.version) };
      case "history":
        return { ok: true, value: await client.history(input.after) };
      case "send": {
        const { requestId, text, replyTo } = input.input;
        await client.send({ requestId, text, replyTo });
        return { ok: true, value: undefined };
      }
      case "stop":
        await client.stop(input.id);
        return { ok: true, value: undefined };
      default:
        return { ok: false, reason: "revoked" };
    }
  } catch (error) {
    const reason = error instanceof Error && error.message === "revoked" ? "revoked" : "offline";
    // A newer owner turn can supersede a stop while the conversation stays online.
    disconnect?.(input.type === "stop" && reason === "offline");
    return { ok: false, reason };
  }
}

export function rendererClient(
  invoke: (call: DeviceCall) => Promise<BridgeReply>,
  subscribe: (fn: (event: PersonalIpcEvent) => void, onHealthyPoll?: () => void) => () => void,
): PersonalClient {
  async function call<T extends DeviceCall>(request: T): Promise<Values[T["type"]]> {
    let response: BridgeReply;
    try {
      response = await invoke(request);
    } catch {
      throw Error("offline");
    }
    if (!response.ok) throw Error(response.reason);
    return response.value as Values[T["type"]];
  }
  return Object.freeze({
    identity: () => call({ type: "identity" }),
    typing: (active: boolean) => call({ type: "typing", active }),
    originals: () => call({ type: "originals" }),
    saveOriginal: (artifactId: string, version: number) =>
      call({ type: "saveOriginal", artifactId, version }),
    history: (after: number) => call({ type: "history", after }),
    send: (input: Submission) => call({ type: "send", input }),
    stop: (id: string) => call({ type: "stop", id }),
    subscribe(listener, onHealthyPoll) {
      return subscribe((event) => {
        if (event === "healthy-poll") onHealthyPoll?.();
        else listener(event);
      }, onHealthyPoll);
    },
  } satisfies PersonalClient);
}
