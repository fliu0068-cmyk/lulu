// Never invoke a production title read here. Only the fixture build can
// accept synthetic fields. A shipping helper must reject fixture commands.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
const candidate = process.env.LULU_TEST_CANDIDATE;
const source = fileURLToPath(new URL("../../../apps/agentherd/apps/desktop/native/LuluTitles.swift", import.meta.url));
function compile(t, flags = []) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lulu-ax-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = join(dir, "LuluTitles");
  execFileSync("/usr/bin/xcrun", ["swiftc", "-parse-as-library", ...flags, source, "-o", binary]);
  return binary;
}

test("the panel can check accessibility without launching another operation", {
  skip: process.platform !== "darwin",
}, (t) => {
  const runtime = candidate && realpathSync(join(candidate, "Contents/Resources/trial"));
  const binary = runtime ? join(runtime, "LuluTitles") : compile(t);
  if (runtime) {
    assert.equal(realpathSync(binary), binary);
    assert.equal(realpathSync(process.execPath), join(runtime, "node"));
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", binary]);
    execFileSync("/usr/bin/lipo", [binary, "-verify_arch", "arm64"]);
  }
  const status = execFileSync(binary, ["check"], { encoding: "utf8", timeout: 5000 });
  assert.match(status, /^(trusted|denied)\n$/);
  for (const args of [[], ["fixture"], ["check", "titles"], ["titles", "extra"], ["click"],
    ["focus"], ["screenshot"], ["fill"], ["read"], ["open"], ["prompt"]]) {
    const result = spawnSync(binary, args, { encoding: "utf8", timeout: 2000 });
    assert.equal(result.status, 64);
    assert.equal(result.stdout + result.stderr, "");
  }
});
test("the signed-client layout requires a separate matching field on a numeric link", {
  skip: process.platform !== "darwin" || !!candidate,
}, (t) => {
  const binary = compile(t, ["-D", "LULU_TITLE_FIXTURES"]);
  const uri = "chrome://doubao-chat/chat/4703";
  const row = (...fields) => JSON.parse(execFileSync(binary, ["fixture"], {
    input: JSON.stringify(fields) + "\n", encoding: "utf8", timeout: 2000,
  }));
  const good = "合成课表";
  const label = good + " 归档对话 更多";
  assert.deepEqual(row(uri, label, good), { title: good });
  assert.deepEqual(row(uri, "主对话 更多", "主对话"), { title: "主对话" });
  for (const fields of [
    [uri, label], [uri, label, ""], [uri, label, good, "预览"],
    [uri, good + " 合成正文 归档对话 更多", good],
    [uri, "主对话 更多", good], [uri, good, good], [uri, label, "其他"],
    [uri + "#part", label, good], [uri + "/1", label, good],
    ["https://example.invalid/", label, good],
    ...["", " ", "第一行\n第二行", "省略…", "省略...", "a\u202eb", "长".repeat(161)]
      .map((title) => [uri, title + " 归档对话 更多", title]),
  ]) assert.deepEqual(row(...fields), { state: "unsupported" });
});
