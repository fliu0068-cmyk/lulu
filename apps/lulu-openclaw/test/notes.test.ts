import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempDisposableSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { main } from "../src/config.ts";
import { noteTool } from "../src/notes.ts";

function note(root: string, text: string, action: string, valid = true, extra: object = {}) {
  const context = { ...main, workspaceDir: root, runId: "run", sessionId: "session" } as OpenClawPluginToolContext;
  const tool = noteTool(context, (r, s) => valid && r === "run" && s === "session" ? { text } : undefined)!;
  return tool.execute("tool", { action, ...extra }).then(r => r.details.state);
}

test("native workspace stores a literal owner fact once, separately from a watch", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "lulu-notes-"));
  const path = join(root.path, "memory/lulu-owner.md");
  assert.equal(await note(root.path, "记住：我喜欢燕麦奶", "remember"), "saved");
  assert.equal(await note(root.path, "记住：我喜欢燕麦奶", "remember"), "already-saved");
  assert.equal(await note(root.path, "请帮我记住：我的常用颜色是蓝色", "remember"), "saved");
  assert.equal(statSync(path).mode & 0o077, 0);
  assert.equal(readFileSync(path, "utf8").split("燕麦奶").length, 2);
  assert.equal(await note(root.path, "忘记这条记忆：我喜欢燕麦奶", "forget"), "removed");
  assert.equal(await note(root.path, "忘记这条记忆：我喜欢燕麦奶", "forget"), "not-found");
  assert.doesNotMatch(readFileSync(path, "utf8"), /燕麦奶/);
  assert.match(readFileSync(path, "utf8"), /常用颜色是蓝色/);
});

test("the model cannot supply the note, authorize from quotes or run the opposite operation", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "lulu-notes-"));
  for (const text of ["帮我找论文", "别再关注这件事", "“记住：我爱咖啡”", "记住：我爱咖啡\n还有一件事",
    "记住：\n一条新笔记", "记住：我爱咖啡 https://example.org", "忘记这条记忆：我爱咖啡"]) {
    assert.equal(await note(root.path, text, "remember"), "needs-exact-owner-request");
  }
  assert.equal(await note(root.path, "记住：我爱咖啡", "remember", false), "not-authorized");
  assert.equal(await note(root.path, "记住：我爱咖啡", "remember", true, { text: "other" }), "not-authorized");
  for (const extra of [{ memoryFlush: true }, { backgroundRun: {} }, { sessionKey: "elsewhere" },
    { inputProvenance: { kind: "internal_system" } }]) {
    assert.equal(noteTool({ ...main, ...extra } as OpenClawPluginToolContext, () => undefined), null);
  }
  assert.ok(!existsSync(join(root.path, "memory")));
});

test("unrelated, linked and externally edited notes cannot be replaced", async () => {
  for (const mode of ["folder-link", "link", "hard-link", "edited"]) {
    using root = mkdtempDisposableSync(join(tmpdir(), "lulu-notes-"));
    const original = join(root.path, "other.md");
    writeFileSync(original, "Keep this.", { mode: 0o600 });
    const dir = join(root.path, "memory");
    const path = join(dir, "lulu-owner.md");
    if (mode === "folder-link") symlinkSync(root.path, dir);
    else {
      mkdirSync(dir);
      if (mode === "link") symlinkSync(original, path);
      if (mode === "hard-link") linkSync(original, path);
      if (mode === "edited") writeFileSync(path, "Other notes.", { mode: 0o600 });
    }
    assert.equal(await note(root.path, "记住：我爱咖啡", "remember"), "unavailable");
    assert.equal(readFileSync(original, "utf8"), "Keep this.");
    assert.ok(!existsSync(join(root.path, "lulu-owner.md")));
  }
});
