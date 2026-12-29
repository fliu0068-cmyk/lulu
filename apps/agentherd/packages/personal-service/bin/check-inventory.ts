import assert from "node:assert/strict";
import { inventoryHistory } from "../src/data-inventory.ts";
import { snapshot } from "../test/migration/snapshot.ts";

// No input paths or account arguments. These two archives exist only in memory.
const first = snapshot("synthetic");
const second = { ...first, profile: "other-archive" };
const report = inventoryHistory("synthetic", [first, second]);
assert(report.complete);
const totals = { rows: 0, duplicates: 0, unique: 0, ready: 0, deleted: 0 };
for (const counts of Object.values(report.ledger)) {
  for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += counts[key];
}
assert.deepEqual(totals, { rows: 46, duplicates: 2, unique: 44, ready: 42, deleted: 2 });
assert.equal(report.capacity.originalBytes, 72);
assert.equal(report.capacity.deduplicatedBytes, 31);
assert.equal(report.capacity.totalBytes, null);
console.log(
  JSON.stringify(
    {
      synthetic: true,
      profiles: 2,
      totals,
      ledger: report.ledger,
      unresolved: report.gaps.length,
      capacity: report.capacity,
    },
    null,
    2,
  ),
);
