import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { documentEvidence } from "../src/evidence.ts";
import { PersonalService } from "../src/run.ts";

test("pin versions at admission, even if the provider edits a document while generating", async () => {
  const fake = createFauxCore({});
  const s = new PersonalService({
    path: ":memory:",
    model: { model: fake.getModel(), streamFn: fake.streamSimple },
  });
  try {
    const source = s.timeline.publish("o", "p", "source");
    const save = { title: "Report", sourceMessage: source.id, kind: "document" as const };
    const v1 = s.artifacts.save("o", { ...save, requestId: "one", bytes: Buffer.from("first") });
    let payload = "";
    fake.setResponses([
      () => {
        s.artifacts.save("o", {
          ...save,
          requestId: "two",
          artifactId: v1.artifactId,
          baseVersion: 1,
          bytes: Buffer.from("future"),
        });
        return fauxAssistantMessage(
          fauxToolCall("lookup_artifacts", { title: "Report", version: 2 }),
          { stopReason: "toolUse" },
        );
      },
      (context) => {
        const value = context.messages.at(-1);
        if (value?.role === "toolResult" && value.content[0]?.type === "text")
          payload = value.content[0].text;
        return fauxAssistantMessage("No matching version was available.");
      },
    ]);
    const { token } = s.devices.pair(s.devices.invite("o"));
    s.devices.send(token, { requestId: "question", text: "Which version?" });
    await s.idle("o");
    expect(JSON.parse(payload).evidence).toEqual([]);
    expect(s.artifacts.list("o")).toHaveLength(2);
  } finally {
    s.close();
  }
});

test("all seven matches, omitted oversized data, and no missing or withdrawn source", () => {
  const s = new PersonalService({ path: ":memory:" });
  try {
    const origin = s.timeline.publish("o", "source", "body");
    for (let i = 0; i < 9; i++)
      s.artifacts.save("o", {
        title: "Report",
        sourceMessage: i === 7 ? "missing" : origin.id,
        requestId: String(i),
        kind: "document",
        bytes: Buffer.from(i === 8 ? "x".repeat(14000) : "line"),
      });
    const q = s.inbox.desktop("o", "ask", "search");
    if (!q) throw Error("missing input");
    const find = () =>
      documentEvidence(s.store, s.artifacts, {
        owner: "o",
        through: q.seq,
        signal: new AbortController().signal,
        title: "Report",
      });
    expect(find().rows).toHaveLength(7);
    expect(find().omitted).toBe(true);
    s.timeline.append("o", {
      eventKey: "delete",
      text: "",
      kind: "deleted",
      role: "owner",
      source: "desktop",
      replyTo: origin.id,
    });
    expect(find().rows).toEqual([]);
  } finally {
    s.close();
  }
});
