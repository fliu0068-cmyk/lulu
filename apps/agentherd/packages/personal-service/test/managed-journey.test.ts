import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { managedJourney } from "../bin/managed-journey.ts";
import { DeviceApi } from "../src/device-api.ts";

// Generate alphabetic study labels separately from the numbered source references.
function nonce() {
  return randomUUID()
    .slice(0, 7)
    .replace(/\d/gu, (d) => String.fromCharCode(103 + Number(d)));
}
function directory() {
  const path = mkdtempSync(join(tmpdir(), "journey-host-"));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
const subject = `Study-${nonce()}`;
async function observedJourney(variant: "complete" | "gap") {
  const result = await managedJourney(directory(), subject, variant);
  if (!("catchUp" in result)) throw Error("Missing catch-up observation");
  return result;
}

test("a drained managed host follows new evidence, later saves a phone reply and catches up once", async () => {
  const complete = await observedJourney("complete");
  const missing = await observedJourney("gap");
  for (const result of [complete, missing]) {
    expect(result).toMatchObject({
      mode: "offline",
      subject,
      openings: 1,
      accepted: 1,
      extra: 0,
      busy: 0,
      stored: 1,
      identical: true,
      remembered: true,
      stopped: true,
      exclusions: ["预印本"],
      unexpected: 0,
      firstSync: true,
      secondSync: 0,
      externalActions: 0,
      wrongOwner: 0,
      continued: true,
    });
    expect(result.catchUp.before).toBeGreaterThan(0);
    expect(result.catchUp.received).toBe(result.catchUp.head);
    expect(result.catchUp.acknowledged).toBe(result.catchUp.head);
    expect(result.version).toEqual("v2");
    expect(result.order).toEqual(["judge", "compose", "verify", "recheck", "publish"]);
  }
  expect(complete.queries).toEqual([subject]);
  expect(missing.queries).toEqual([subject, missing.clue]);
  expect(missing.clue).not.toBe(complete.clue);
});
test.each(["no-owner", "title", "withdraw", "revision", "policy"] as const)(
  "no late opening or echo in %s",
  async (mode) => {
    const result = await managedJourney(directory(), subject, mode);
    expect(result.openings).toBe(0);
    expect(result.accepted).toBe(0);
    expect(result.stored).toBe(0);
    expect(result.unexpected).toBe(0);
    expect(result.enabled).toBe(mode !== "policy");
    if (mode === "no-owner") {
      expect(result.queries).toEqual([]);
      expect(result.researchState).toBeUndefined();
    } else {
      expect(result.queries.length).toBeGreaterThan(0);
      expect(result.reads.length).toBeGreaterThan(0);
      expect(result.researchState).toBe(mode === "withdraw" ? "stopped" : "active");
    }
    if (mode === "revision")
      expect(result.order).toEqual(["judge", "compose", "verify", "recheck"]);
    else expect(result.order).toEqual([]);
  },
);

test.each(["short page", "wrong ID"] as const)(
  "a %s cannot establish desktop catch-up despite a matching advertised head",
  async (fault) => {
    const history = DeviceApi.prototype.history;
    let injected = false;
    const spy = vi.spyOn(DeviceApi.prototype, "history").mockImplementation(function (
      this: DeviceApi,
      token,
      after,
    ) {
      const page = history.call(this, token, after);
      const cut = page.messages.findIndex((message) => message.text.startsWith("以后排除 "));
      if (!injected && after > 0 && cut > 0) {
        injected = true;
        if (fault === "short page") return { ...page, messages: page.messages.slice(0, cut) };
        page.messages[cut].id = page.messages[cut - 1].id;
      }
      return page;
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
    const result = await observedJourney("complete");
    expect(injected).toBe(true);
    expect(result.firstSync).toBe(false);
    const cursors = result.catchUp;
    if (fault === "short page") {
      expect(cursors.received).toBeLessThan(cursors.head);
      expect(cursors.acknowledged).toBe(cursors.received);
      expect(result.secondSync).toBe(cursors.head - cursors.received);
    } else {
      expect(cursors.acknowledged).toBe(cursors.head);
      expect(result.secondSync).toBe(0);
    }
  },
);

test("a complete page with an unrecorded acknowledgement leaves the first sync incomplete", async () => {
  const acknowledge = DeviceApi.prototype.acknowledge;
  const spy = vi.spyOn(DeviceApi.prototype, "acknowledge").mockImplementation(function (
    this: DeviceApi,
    token,
    after,
    through,
  ) {
    return after === 0 && acknowledge.call(this, token, after, through);
  });
  onTestFinished(() => {
    spy.mockRestore();
  });
  const result = await observedJourney("complete");
  expect(result.catchUp.received).toBe(result.catchUp.head);
  expect(result.catchUp.acknowledged).toBe(result.catchUp.before);
  expect(result.firstSync).toBe(false);
});
