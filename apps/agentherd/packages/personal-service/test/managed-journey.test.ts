import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { managedJourney } from "../bin/managed-journey.ts";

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

test("a drained managed host follows new evidence, later saves a phone reply and catches up once", async () => {
  const complete = await managedJourney(directory(), subject, "complete");
  const missing = await managedJourney(directory(), subject, "gap");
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
