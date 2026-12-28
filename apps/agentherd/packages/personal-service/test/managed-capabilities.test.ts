import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { expect, onTestFinished, test, vi } from "vitest";
import { managedCapabilities, profileBinding } from "../src/managed-capabilities.ts";
import { PersonalService } from "../src/run.ts";

const account = { owner: "owner", sender: "sender", bot: "bot", generation: 1 };
const zone = "Asia/Shanghai";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "capability-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "capabilities.json");
  const write = (enable: string[], extra = {}) =>
    writeFileSync(
      file,
      JSON.stringify({ version: 1, binding: profileBinding(account), zone, enable, ...extra }),
      { mode: 0o600 },
    );
  const fake = createFauxCore({});
  const model = { model: fake.getModel(), streamFn: fake.streamSimple };
  return { root, file, write, model, fake };
}
test("requires an exact protected selection bound to one account and generation", () => {
  const { root, file, write, model } = fixture();
  const select = () => managedCapabilities(root, account, model);
  expect(select).toThrow();
  for (const enable of [[], ["mail"], ["shell"], ["research"], ["reminders", "reminders"]]) {
    write(enable);
    expect(select).toThrow();
  }
  write(["reminders"], { plugin: "outside" });
  expect(select).toThrow();
  write(["reminders"]);
  for (const changed of [
    { owner: "other" },
    { sender: "other" },
    { bot: "other" },
    { generation: 2 },
  ])
    expect(() => managedCapabilities(root, { ...account, ...changed }, model)).toThrow();
  chmodSync(file, 0o644);
  expect(select).toThrow();
  chmodSync(file, 0o600);
  const lease = select();
  expect(lease.current()).toBe(true);
  write(["save"]);
  expect(lease.current()).toBe(false);
  write(["reminders"]);
  expect(lease.current()).toBe(false);
});
test("the appointment interpreter receives no tools or credential and cannot enroll an extra provider", async () => {
  const { root, write, model, fake } = fixture();
  write(["reminders"]);
  const text = "At noon remind me to drink water";
  const now = Date.parse("2026-12-28T00:00:00Z");
  const interpret = vi.fn();
  fake.setResponses([
    (context) => {
      expect(getCurrentTools(context.messages)).toEqual([]);
      expect(JSON.stringify(context.messages)).not.toContain(account.sender);
      return fauxAssistantMessage(
        JSON.stringify({
          op: "schedule",
          span: [0, text.length],
          body: [text.indexOf("drink"), text.length],
          due: now + 14400000,
        }),
      );
    },
  ]);
  const capabilities = managedCapabilities(root, account, model, { interpret });
  const s = new PersonalService({ path: ":memory:", now: () => now, model, capabilities });
  onTestFinished(() => s.close());
  s.inbox.bind(account, now - 10);
  s.receive({ ...account, previous: "", next: "first", continuous: true, messages: [] });
  const { token } = s.devices.pair(s.devices.invite(account.owner));
  s.devices.send(token, { requestId: "r1", text });
  await s.idle(account.owner);
  expect(s.reminders?.list()).toHaveLength(1);
  expect(s.mail).toBeUndefined();
  expect(s.proactive).toBeUndefined();
  expect(interpret).not.toHaveBeenCalled();
  s.devices.stop(token, "s1");
  expect(s.reminders?.list()[0].reason).toBe("stopped");
});
