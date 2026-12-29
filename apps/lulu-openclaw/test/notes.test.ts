import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, statSync,
  symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { main } from "../src/config.ts";
import { noteTool } from "../src/notes.ts";
import { Service } from "../src/service.ts";

function note(root: string, text: string, action: string, valid = true, extra: object = {}, id: string = randomUUID()) {
  const context = { ...main, workspaceDir: root, runId: "run", sessionId: "session" } as OpenClawPluginToolContext;
  const tool = noteTool(context, (r, s) => valid && r === "run" && s === "session" ? { id, text } : undefined)!;
  return tool.execute("tool", { action, ...extra }).then(r => r.details.state);
}

// Construct a fresh foreground-only service for every input. Nothing in its
// in-memory admission cache can deduplicate an earlier process's delivery.
async function restart(root: string, id: string, action: "remember" | "forget") {
  const unused = () => { throw Error("Unexpected background work"); };
  const service = new Service({ enabled: true, ownerId: "owner", deviceId: "pet", sessionKey: main.sessionKey,
    proactive: false }, { directory: root, signal: new AbortController().signal, now: Date.now,
    schedule: unused, log: unused, capture: unused, post: unused, session: unused, model: unused });
  const context = { ...main, workspaceDir: root, requesterDeviceId: "pet", trigger: "user",
    runId: randomUUID(), sessionId: "session" };
  try {
    const text = (action === "remember" ? "记住：" : "忘记这条记忆：") + "我喜欢燕麦奶";
    service.prepare({ currentUserMessageId: id, currentUserMessage: text }, context);
    const tool = noteTool(context, (run, session) => service.reminderTurn(run, session))!;
    return (await tool.execute(randomUUID(), { action })).details.state;
  } finally { service.close(); }
}

test("a restarted foreground cannot replay an old save or removal against a later owner decision", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "lulu-notes-"));
  const path = join(root.path, "memory/lulu-owner.md");
  assert.equal(await restart(root.path, "b1", "remember"), "saved");
  assert.equal(await restart(root.path, "b2", "forget"), "removed");
  assert.equal(await restart(root.path, "b1", "remember"), "already-consumed");
  assert.doesNotMatch(readFileSync(path, "utf8"), /燕麦奶/);
  assert.equal(await restart(root.path, "b3", "remember"), "saved");
  assert.equal(await restart(root.path, "b2", "forget"), "already-consumed");
  assert.match(readFileSync(path, "utf8"), /燕麦奶/);
});

test("one input grants at most one effect, including no-ops, with only a digest kept outside memory", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "lulu-notes-"));
  const id = "private-id-" + randomUUID();
  const save = () => note(root.path, "记住：我喜欢燕麦奶", "remember", true, {}, id);
  const forget = () => note(root.path, "忘记这条记忆：我喜欢燕麦奶", "forget", true, {}, "old-remove");
  assert.equal(await forget(), "not-found");
  assert.deepEqual(await Promise.all([save(), save()]), ["saved", "already-consumed"]);
  assert.equal(await forget(), "already-consumed");
  assert.equal(await note(root.path, "忘记这条记忆：我喜欢燕麦奶", "forget", true, {}, id), "already-consumed");
  assert.equal(await note(root.path, "记住：我爱咖啡", "remember", true, {}, id), "already-consumed");
  const dir = join(root.path, ".lulu-note-state");
  const file = join(dir, "turns.db");
  assert.equal(statSync(dir).mode & 0o077, 0);
  assert.equal(statSync(file).mode & 0o077, 0);
  assert.deepEqual(readdirSync(dir), ["turns.db"]);
  assert.deepEqual(readdirSync(join(root.path, "memory")), ["lulu-owner.md"]);
  const ledger = readFileSync(file);
  for (const text of [id, "old-remove", "燕麦奶", "我爱咖啡"]) assert.equal(ledger.includes(text), false);
  const notes = readFileSync(join(root.path, "memory/lulu-owner.md"), "utf8");
  assert.match(notes, /燕麦奶/);
  assert.doesNotMatch(notes, /咖啡/);
});

test("an unavailable mutation is never retried when the note becomes writable again", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "lulu-notes-"));
  const memory = join(root.path, "memory");
  symlinkSync(root.path, memory);
  assert.equal(await restart(root.path, "uncertain", "remember"), "unavailable");
  unlinkSync(memory);
  assert.equal(await restart(root.path, "uncertain", "remember"), "already-consumed");
  assert.ok(!existsSync(memory));
  assert.equal(await restart(root.path, "fresh", "remember"), "saved");
});

test("untrusted, missing and unresolved state never grants a mutation or resets prior receipts", async () => {
  for (const mode of ["folder-link", "link", "hard-link", "shared", "truncated", "missing", "journal-link"]) {
    using root = mkdtempDisposableSync(join(tmpdir(), "lulu-notes-"));
    const dir = join(root.path, ".lulu-note-state");
    const file = join(dir, "turns.db");
    const other = join(root.path, "other");
    if (mode === "folder-link") symlinkSync(root.path, dir);
    else {
      assert.equal(await restart(root.path, "first", "forget"), "not-found");
      if (mode === "hard-link") linkSync(file, other);
      if (mode === "shared") chmodSync(file, 0o644);
      if (mode === "truncated") writeFileSync(file, "");
      if (mode === "missing" || mode === "link") unlinkSync(file);
      if (mode === "link" || mode === "journal-link") {
        writeFileSync(other, "Do not touch.", { mode: 0o600 });
        symlinkSync(other, mode === "link" ? file : file + "-journal");
      }
    }
    const original = existsSync(other) ? readFileSync(other) : undefined;
    assert.equal(await restart(root.path, "new", "remember"), "unavailable", mode);
    assert.ok(!existsSync(join(root.path, "memory")));
    if (original) assert.deepEqual(readFileSync(other), original);
  }
});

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
  assert.equal(await note(root.path, "记住：我爱咖啡", "remember", true, {}, ""), "not-authorized");
  assert.equal(await note(root.path, "记住：我爱咖啡", "remember", true, { text: "other" }), "not-authorized");
  for (const extra of [{ memoryFlush: true }, { backgroundRun: {} }, { sessionKey: "elsewhere" },
    { inputProvenance: { kind: "internal_system" } }]) {
    assert.equal(noteTool({ ...main, ...extra } as OpenClawPluginToolContext, () => undefined), null);
  }
  assert.deepEqual(readdirSync(root.path), []);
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
