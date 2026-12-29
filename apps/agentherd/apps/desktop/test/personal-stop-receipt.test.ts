import { expect, it, onTestFinished } from "vitest";
import {
  deviceHandler,
  PersonalService,
  personalClient,
} from "../../../packages/personal-service/src/run.ts";
import { createPersonalStore } from "../src/renderer/src/personal-store.ts";

it("recovers a committed stop through authenticated pages without replaying it", async () => {
  const service = new PersonalService({ path: ":memory:" });
  onTestFinished(() => service.close());
  const owner = "fixture";
  const origin = "https://personal.example";
  const { token } = service.devices.pair(service.devices.invite(owner));
  const handle = deviceHandler(origin, service.devices);
  const requests: string[] = [];
  let id = "";
  const client = personalClient(origin, token, async (request) => {
    const endpoint = new URL(request.url).pathname.slice(4);
    requests.push(endpoint);
    if (endpoint === "stop") id = (await request.clone().json()).requestId;
    const response = await handle(request);
    if (endpoint === "stop" && response.ok) throw Error("reply lost after commit");
    return response;
  });
  const first = service.timeline.publish(owner, "seed", "Original answer", "status");
  const window = createPersonalStore(client);
  await window.reconnect();
  window.edit("Keep this draft");
  window.reply(first.id);
  await window.stop();
  expect(window.getState()).toMatchObject({ phase: "offline", notice: "stop-unknown" });
  const event = service.timeline.findEvent(owner, `desktop:${id}`);
  expect(event?.id).toBeTruthy();
  expect(service.timeline.findEvent(owner, `assistant:stop:${event?.id}`)).toBeDefined();
  const before = requests.length;
  await window.reconnect();
  expect(requests.slice(before, before + 2)).toEqual(["identity", "history"]);
  const state = window.getState();
  expect(state).toMatchObject({
    phase: "online",
    sequence: 3,
    draft: "Keep this draft",
    replyTo: first.id,
  });
  expect(state.notice).toBeUndefined();
  expect(state.messages.at(-1)).toMatchObject({ kind: "status", replyTo: event?.id });
  await window.reconnect();
  expect(window.getState().messages).toEqual(state.messages);
  expect(requests.filter((op) => op === "stop")).toHaveLength(1);
  expect(requests).not.toContain("send");
});
