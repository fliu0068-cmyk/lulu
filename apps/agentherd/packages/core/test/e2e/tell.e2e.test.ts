// E2E-DOCS (ADR 0108): the host tells the owner about a finished document without a model call;
// the line reaches the channel and stays in the Herder's lines, so the pet shows it.

import { FakeChannel } from "@agentherd/channel-fake";
import type { TextView } from "@agentherd/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Herd } from "../../src/herd.ts";
import { Store } from "../../src/store.ts";

let herds: Herd[] = [];

afterEach(async () => {
  await Promise.all(herds.map((h) => h.stop()));
  herds = [];
});

describe("Herd.tell (ADR 0108)", () => {
  it("sends a line to the owner and keeps it with the Herder's lines", async () => {
    const store = Store.open(":memory:");
    const channel = new FakeChannel("owner");
    let added = 0;
    const herd = new Herd({
      home: "/tmp/agentherd-tell",
      userHome: "/Users/me",
      channel,
      binding: { channelId: "fake", ownerId: "owner", data: {} },
      mode: "assist",
      profiles: [],
      store,
      closeStaleTasks: false,
      herderTurnAdded: () => {
        added += 1;
      },
    });
    herds.push(herd);
    await herd.start();
    await herd.tell("📄 文档写好了：「清单」");
    await channel.waitFor((m) => (m.view as TextView).text?.includes("文档写好了") === true);
    const turns = store.herderTurns(10);
    expect(turns.map((t) => [t.role, t.text])).toEqual([["herder", "📄 文档写好了：「清单」"]]);
    expect(added).toBe(1);
  });
});
