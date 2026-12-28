import { expect, test } from "vitest";
import { PersonalService } from "../src/run.ts";

test("an explicit project command with no extension is unavailable and never reaches the model", async () => {
  const seen: string[] = [];
  const service = new PersonalService({
    path: ":memory:",
    conversation: async ({ input }) => {
      seen.push(input.text);
      return "chat";
    },
  });
  try {
    service.inbox.desktop("owner", "request", "/project demo run preview");
    service.schedule("owner");
    await service.idle("owner");
    expect(seen).toEqual([]);
    expect(service.timeline.recent("owner", 100).at(-1)?.text).toContain("未连接");
    service.inbox.desktop("owner", "follow", "Let's talk about the demo project");
    service.schedule("owner");
    await service.idle("owner");
    expect(seen).toEqual(["Let's talk about the demo project"]);
  } finally {
    service.close();
  }
});
