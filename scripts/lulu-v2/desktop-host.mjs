// Use the production utility-process entry with a test-only, cross-restart request budget.
import { appendFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { limitTransport } from "./model-limit.mjs";
const counter = join(process.env.HOME, "calls");
await limitTransport(() => {
  if (existsSync(counter) && statSync(counter).size >= 10) return false;
  appendFileSync(counter, "1");
  return true;
});
await import("../../apps/agentherd/packages/host/bin/host.ts");
