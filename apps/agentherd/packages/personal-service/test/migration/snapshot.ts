import { createHash } from "node:crypto";
import type { ImportSnapshot, SourceRecord, SourceRef } from "../../src/import.ts";

export function ref(type: SourceRef["type"], id: string, version = 1): SourceRef {
  return { type, id, version };
}

export function file(
  type: "document" | "attachment" | "html",
  id: string,
  bytes: Uint8Array,
  version = 1,
): SourceRecord {
  return {
    ...ref(type, id, version),
    at: 10 + version,
    title: "Weekly",
    sourceMessage: ref("message", "M1"),
    digest: createHash("sha256").update(bytes).digest("hex"),
    length: bytes.byteLength,
    bytes,
  };
}

export function snapshot(owner: string): ImportSnapshot {
  const first = file("document", "D1", Buffer.from("Draft"));
  return {
    profile: `profile-${owner}`,
    verifiedOwner: owner,
    binding: 1,
    position: 1,
    rows: [
      {
        ...ref("message", "M1"),
        at: 10,
        role: "owner",
        text: "Please keep this draft.",
        links: [ref("document", "D1")],
      },
      {
        ...ref("message", "M2"),
        at: 20,
        role: "assistant",
        text: "The first draft is here.",
        replyTo: ref("message", "M1"),
        links: [ref("document", "D1")],
      },
      {
        ...ref("message", "M3"),
        at: 30,
        role: "owner",
        text: "Keep the second draft separately.",
        links: [ref("document", "D2")],
      },
      { ...ref("trace", "T1"), at: 30, text: "Archived tool note" },
      { ...ref("topic", "topic"), at: 31, state: "stopped" },
      { ...ref("memory", "old"), at: 32, deleted: true },
      { ...ref("notice", "N1"), at: 33, state: "unpublished" },
      { ...ref("subscription", "S1"), at: 34, state: "paused" },
      { ...ref("pickup", "old-pickup"), at: 35, state: "expired", links: [ref("html", "report")] },
      first,
      { ...first },
      file("document", "D2", Buffer.from("Draft")),
      file("attachment", "A1", Uint8Array.of(0, 255, 0, 1)),
      file("html", "report", Buffer.from("<p>Archived result</p>")),
      { ...ref("action", "sent"), at: 36, state: "sent" },
      { ...ref("action", "unknown"), at: 37, state: "unknown" },
      { ...ref("action", "later"), at: 38, state: "pending" },
      { ...ref("decision", "no"), at: 39, state: "denied" },
      { ...ref("binding", "old"), at: 40, state: "inactive" },
      { ...ref("cursor", "C1"), at: 41, state: "saved" },
      { ...ref("dedup", "R1"), at: 42, state: "saved" },
      { ...ref("setting", "timezone"), at: 43, text: "UTC" },
      { ...ref("backup", "B1"), at: 44, state: "saved" },
    ],
  };
}
