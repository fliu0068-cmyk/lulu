import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentTools,
  normalizeContext,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { createConversation, createProviderStream } from "../src/conversation.ts";
import { PersonalStore } from "../src/store.ts";
import { Timeline } from "../src/timeline.ts";
import type { Message } from "../src/types.ts";

// A new process launcher or runtime import must fail the offline startup check.
vi.mock("node:child_process", () => {
  throw new Error("Unexpected process launcher");
});
vi.mock("electron", () => {
  throw new Error("Unexpected desktop runtime");
});

const question: Message = {
  id: "question",
  owner: "owner",
  role: "owner",
  seq: 7,
  version: 1,
  text: "What did I ask for?",
  at: 7,
  source: "weixin",
};

describe("personal conversation startup", () => {
  it.each([false, true])("runs offline with legacy history = %s", async (legacy) => {
    const model = createFauxCore({});
    const tools: string[][] = [];
    const lookup = vi.fn(() => []);
    const history: Message[] = legacy
      ? [
          { ...question, id: "card", seq: 1, source: "history", text: "Start the old task" },
          {
            ...question,
            id: "pr",
            seq: 3,
            source: "history",
            role: "assistant",
            text: "PR updated",
          },
        ]
      : [];
    model.setResponses([
      (context) => {
        tools.push(getCurrentTools(context.messages).map((tool) => tool.name));
        return fauxAssistantMessage("What would you like to work on?");
      },
    ]);
    const converse = createConversation({
      model: model.getModel(),
      streamFn: model.streamSimple,
      lookup,
    });
    const answer = await converse({
      input: question,
      history: [...history, question],
      signal: new AbortController().signal,
    });
    expect(answer).toBe("What would you like to work on?");
    expect(tools).toEqual([["lookup_history"]]);
    expect(lookup).not.toHaveBeenCalled();
    expect(model.state.callCount).toBe(1);
  });

  it("runs the loop through a read-only lookup and cites the result", async () => {
    const model = createFauxCore({});
    const lookup = vi.fn(() => [
      { ...question, seq: 2, id: "old", text: "A three-part outline" },
      { ...question, owner: "other", seq: 3, text: "wrong owner" },
      { ...question, seq: 8, text: "future" },
      { ...question, seq: 4, kind: "deleted" as const, text: "removed" },
    ]);
    let evidence = "";
    model.setResponses([
      fauxAssistantMessage(fauxToolCall("lookup_history", { query: "outline" }), {
        stopReason: "toolUse",
      }),
      (context) => {
        const result = context.messages.at(-1);
        if (result?.role === "toolResult" && result.content[0]?.type === "text") {
          evidence = result.content[0].text;
        }
        return fauxAssistantMessage("A three-part outline [M2v1]");
      },
    ]);
    const converse = createConversation({
      model: model.getModel(),
      streamFn: model.streamSimple,
      lookup,
    });
    expect(
      await converse({
        input: question,
        history: [question],
        signal: new AbortController().signal,
      }),
    ).toBe("A three-part outline [M2v1]");
    expect(lookup).toHaveBeenCalledExactlyOnceWith({
      owner: "owner",
      through: 7,
      query: "outline",
      signal: expect.any(AbortSignal),
    });
    expect(JSON.parse(evidence).evidence).toEqual([
      expect.objectContaining({ citation: "[M2v1]", text: "A three-part outline" }),
    ]);
    expect(model.state.callCount).toBe(2);
  });

  it("searches a real isolated timeline without holding a writer open during the provider call", async () => {
    const store = new PersonalStore({ path: ":memory:" });
    try {
      const timeline = new Timeline(store);
      const owner = "fixture";
      timeline.append(owner, {
        source: "history",
        role: "owner",
        eventKey: "import",
        text: "An outline",
      });
      const input = timeline.append(owner, {
        source: "desktop",
        role: "owner",
        eventKey: "question",
        text: "What did I ask for?",
      });
      const fake = createFauxCore({});
      const transactions: boolean[] = [];
      fake.setResponses([
        () => {
          transactions.push(store.db.isTransaction);
          return fauxAssistantMessage(fauxToolCall("lookup_history", { query: "outline" }), {
            stopReason: "toolUse",
          });
        },
        () => {
          transactions.push(store.db.isTransaction);
          return fauxAssistantMessage("An outline [M1v1]");
        },
      ]);
      const converse = createConversation({
        model: fake.getModel(),
        streamFn: fake.streamSimple,
        lookup: ({ owner, query, through }) => timeline.search(owner, query, through),
      });
      const result = await converse({
        history: timeline.recent(owner, input.seq),
        input,
        signal: new AbortController().signal,
      });
      expect(result).toBe("An outline [M1v1]");
      expect(transactions).toEqual([false, false]);
      expect(store.head(owner).seq).toBe(input.seq);
    } finally {
      store.close();
    }
  });

  it("does not discover credentials or fall back to provider defaults", async () => {
    const read = vi.fn(() => "");
    const stream = createProviderStream(read);
    expect(read).not.toHaveBeenCalled();
    const request = await stream(createFauxCore({}).getModel(), normalizeContext({ messages: [] }));
    expect((await request.result()).stopReason).toBe("error");
    expect(read).toHaveBeenCalledTimes(1);
  });
});
