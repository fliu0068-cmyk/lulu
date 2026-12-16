// T4 fixture. Perform one fixed write in the temporary cwd only on actual ACP approval.
import { appendFileSync, readFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { createMockAgent, parseScript } from "../../src/index.ts";

const path = process.argv[2];
if (!path) throw Error("missing fixture script");
const script = parseScript(readFileSync(path, "utf8"));
const agent = createMockAgent(script, {
  log(line) {
    if (line.startsWith("permission ") && JSON.parse(line.slice(11)).outcome === "allow") {
      appendFileSync("log.txt", "entry\n");
    }
  },
});
const stream = ndJsonStream(
  Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
  Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
);
await agent.connect(stream).closed;
