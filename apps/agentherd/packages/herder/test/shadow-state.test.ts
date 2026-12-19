import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { remember, shadowState } from "../src/shadow-state.ts";

const input = { owner: "owner", binding: "binding", sequence: 1, messageId: "m1", text: "test" };
it("retains both keys across a crash before inference and isolates bindings", () => {
  const dir = mkdtempSync(join(tmpdir(), "shadow-"));
  const path = join(dir, "replay.db");
  let db = new DatabaseSync(path);
  try {
    const first = shadowState(db, "owner", "binding")(input, "o", ["a"]);
    expect(first).toMatchObject({ fresh: true });
    db.close();
    db = new DatabaseSync(path);
    const again = shadowState(db, "owner", "binding");
    expect(again(input, "o", ["a"])).toBe("duplicate");
    expect(again({ ...input, messageId: "m2", sequence: 2 }, "o", ["a"])).toMatchObject({
      fresh: false,
    });
    expect(shadowState(db, "owner", "other")(input, "o", ["a"])).toMatchObject({ fresh: true });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
it("accumulates constraints, prevents stale writes and resets removed context", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const claim = shadowState(db, "o", "b");
    function next(n: number, list = ["a", "b", "c"]) {
      const r = claim({ ...input, messageId: String(n), sequence: n }, undefined, list);
      if (typeof r === "string") throw Error(r);
      return r;
    }
    const one = next(1);
    remember(one.context, {
      text: "first",
      actions: [{ op: "clarify" }],
      candidates: ["a", "b", "c"],
    });
    expect(one.save()).toBe(true);
    const two = next(2, ["c", "b", "a"]);
    remember(two.context, { text: "second", actions: [{ op: "clarify" }], candidates: ["b", "c"] });
    expect(two.context.pending).toEqual({
      constraints: ["first", "second"],
      candidates: ["b", "c"],
    });
    expect(two.save()).toBe(true);
    const three = next(3);
    remember(three.context, { text: "third", actions: [{ op: "query", id: "b" }] });
    expect(three.context.focus).toBe("b");
    expect(three.context.pending).toBeUndefined();
    expect(three.save()).toBe(true);
    expect(two.save()).toBe(false);
    expect(next(4, ["a"]).context).toEqual({ history: [] });
  } finally {
    db.close();
  }
});
