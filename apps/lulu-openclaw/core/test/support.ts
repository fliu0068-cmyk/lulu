import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  Initiative, type Change, type Host, type Opening, type Original, type Policy, type Turn,
} from "../index.ts";

export const start = Date.parse("2026-07-13T04:00:00Z");
export const hour = 3_600_000;
export const scope = { owner: "owner-A", sessionKey: "agent:lulu:main" };
export const watch: Change = { action: "watch", topic: "可解释性", excerpt: "请关注语言模型的可解释性" };
export const first: Turn = { ...scope, source: "owner", id: "one", at: start, text: watch.excerpt + "。" };

export function privateFile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "lulu-initiative-test-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return join(dir, "initiative.sqlite");
}

export function example(t: TestContext, policy: Partial<Policy> = {}, file = ":memory:") {
  const clock = { at: start + hour };
  const now = () => clock.at;
  const options = { ...scope, file, now, policy };
  const open = () => {
    const engine = new Initiative(options);
    t.after(() => engine.close());
    return engine;
  };
  const engine = open();
  const sent: Opening[] = [];
  const reads: string[] = [];
  const source = (): Original => ({
    url: "https://publisher.example/paper/42", version: "v2", title: "研究进展",
    excerpt: "论文已发布第二版", fetchedAt: now(),
  });
  const host: Host = {
    attention: () => "idle",
    research: (interest) => {
      reads.push(interest.topic);
      return source();
    },
    recheck: (original) => {
      reads.push(original.url);
      return source();
    },
    decide: (view) => ({ action: "say", text: view.kind === "update" ? "论文出了新版" : "想接着聊吗？" }),
    verify: () => true,
    publish: (opening) => { sent.push(opening); return "accepted"; },
  };
  function control(action: Change["action"], topic = watch.topic) {
    const text = action + " " + topic;
    const turn = { ...first, id: String(++clock.at), text, at: clock.at };
    assert.equal(engine.observe(turn, [{ action, topic, excerpt: text }]), "applied");
    return turn;
  }
  return { clock, engine, options, sent, reads, source, host, control, open };
}
