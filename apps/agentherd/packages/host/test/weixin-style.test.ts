import { Store } from "@agentherd/core";
import { luluPreference, sharedStyle } from "@agentherd/herder";
import { expect, it } from "vitest";
import type { WeixinStyleEdit } from "../src/api.ts";
import { weixinStyle } from "../src/weixin-style.ts";

it("checks only the reply style, including deletion and an ABA change", () => {
  const store = Store.open(":memory:");
  try {
    const m = store.memory;
    const call = (edit?: WeixinStyleEdit) => weixinStyle(m, () => "binding", edit);
    const base = call();
    if (base.state !== "current") throw Error();
    luluPreference(m, "以后叫我小林");
    expect(call()).toEqual(base);
    const changed = call({ revision: base.revision, value: "先说结论" });
    if (changed.state !== "applied") throw Error();
    expect(sharedStyle(m)).toBe("先说结论");
    expect(call({ revision: base.revision, value: "详细" }).state).toBe("conflict");
    expect(call({ revision: changed.revision, value: null })).toMatchObject({
      state: "applied",
      value: null,
    });
    expect(call({ revision: base.revision, value: "详细" }).state).toBe("conflict");
    expect(sharedStyle(m)).toBeUndefined();
    expect(JSON.stringify(call())).not.toContain("小林");
    expect(
      call({ revision: base.revision, value: "untrusted" } as unknown as WeixinStyleEdit),
    ).toEqual({ state: "denied" });
    m.write([{ op: "add", kind: "profile", abstract: "回答方式：private text" }], {
      source: "owner_edit",
      actor: "owner",
    });
    expect(call()).toEqual({ state: "private" });
    expect(call({ revision: base.revision, value: null })).toEqual({ state: "private" });
    expect(m.list().some((r) => r.abstract.includes("private text"))).toBe(true);
  } finally {
    store.close();
  }
});

it("rolls back a binding change between snapshot and transactional comparison", () => {
  const store = Store.open(":memory:");
  try {
    const m = store.memory;
    const base = weixinStyle(m, () => "one");
    if (base.state !== "current") throw Error();
    let checks = 0;
    const result = weixinStyle(m, () => (++checks === 1 ? "one" : "two"), {
      revision: base.revision,
      value: "分点",
    });
    expect(result.state).toBe("conflict");
    expect(m.list()).toEqual([]);
    expect(m.revisions()).toEqual([]);
    expect(weixinStyle(m, () => "one", { revision: base.revision, value: "详细" }).state).toBe(
      "applied",
    );
  } finally {
    store.close();
  }
});
