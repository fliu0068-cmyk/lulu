import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { journey } from "../bin/journey.ts";

test("A6: one real loop with a synthetic model, original, file-backed restart and two catch-ups", async () => {
  const root = mkdtempSync(join(tmpdir(), "personal-journey-"));
  try {
    const result = await journey(join(root, "personal.sqlite"));
    expect(result).toMatchObject({
      reopened: true,
      externalActions: 0,
      extraNotificationsOnReconnect: 0,
      expired: true,
      search: { queries: 1, reads: 2 },
      documents: { saved: 1, version: 1, identicalBytes: true },
    });
    expect(result.messages.map((m) => m.seq)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
