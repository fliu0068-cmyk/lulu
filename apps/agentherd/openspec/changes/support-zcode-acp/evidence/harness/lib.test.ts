import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { collectStderr, evidenceError, evidenceJson, evidencePreview, HOME, TEMP } from "./lib.ts";

test("keeps permission diagnostics structured while masking credential fields", () => {
  const input = {
    toolCallId: "c1",
    decision: "deny",
    options: [{ optionId: "reject", kind: "reject_once" }],
    outcome: { outcome: "selected", optionId: "reject" },
    rawInput: { file_path: `${TEMP}/probe.txt`, accessToken: "fixture-only" },
  };
  assert.deepEqual(JSON.parse(evidenceJson(input)), {
    ...input,
    rawInput: { file_path: "%TEMP%/probe.txt", accessToken: "<redacted>" },
  });
});

test("masks raw, escaped and slash-normalized paths and trims after redacting", () => {
  const path = String.raw`D:\Develop\Agent\Zcode`;
  for (const form of [path, JSON.stringify(path).slice(1, -1), path.replaceAll("\\", "/")]) {
    assert.equal(evidencePreview(`${form}/probe.txt`), "%ZCODE_DESKTOP%/probe.txt");
  }
  assert.equal(evidencePreview(`${HOME}/.t3/private/fixture`), "~\\.t3/<redacted>");
  assert.equal(
    evidencePreview(`${TEMP}/probe.txt ${"x".repeat(600)}`, 16),
    "%TEMP%/probe.txt…<trimmed>",
  );
});

test("sanitizes error previews and reassembles stderr before redacting", async () => {
  const stderr = new PassThrough();
  const lines = collectStderr(stderr, 2);
  const ended = once(stderr, "end");
  stderr.write("old line\r\nAuthorization: Bear");
  stderr.end("er fixture-only\r\nbackend exit\n");
  await ended;
  assert.deepEqual(JSON.parse(evidenceJson(lines)), ["Authorization: <redacted>", "backend exit"]);
  const diagnostic = evidenceError(new Error("startup failed for sample@example.com"));
  assert.match(diagnostic, /startup failed for <email>/);
  assert.equal(diagnostic.includes("sample@example.com"), false);
});
