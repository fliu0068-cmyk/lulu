import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { HistoryImport, type ImportSnapshot, type SourceRecord } from "../src/import.ts";
import { file, ref } from "./migration/snapshot.ts";

const owner = "owner";
const profile = "source";
const first: SourceRecord = { ...ref("message", "X", 1), at: 1, role: "owner", text: "First" };
const second: SourceRecord = { ...ref("message", "X", 2), at: 2, role: "owner", text: "Second" };
const reply: SourceRecord = {
  ...ref("message", "Y"),
  at: 3,
  role: "assistant",
  text: "Reply to first",
  replyTo: ref("message", "X", 1),
};
const nextReply: SourceRecord = {
  ...ref("message", "Z"),
  at: 4,
  role: "assistant",
  text: "Reply to second",
  replyTo: ref("message", "X", 2),
};
const olderFile = {
  ...file("document", "D", Buffer.from("A")),
  sourceMessage: ref("message", "X", 1),
};
const newerFile = {
  ...file("document", "D", Buffer.from("B"), 2),
  sourceMessage: ref("message", "X", 2),
};
const all = [first, second, reply, nextReply, olderFile, newerFile];

function batch(rows: SourceRecord[]): ImportSnapshot {
  return { profile, verifiedOwner: owner, binding: 1, rows };
}

const legacyId = `history-${createHash("sha256")
  .update(JSON.stringify([owner, profile, "X"]))
  .digest("hex")}`;

for (const mode of ["snapshot", "incremental", "out-of-order"] as const) {
  it(`binds both replies and originals to exact historical revisions on ${mode} import`, () => {
    const db = new DatabaseSync(":memory:");
    const archive = new HistoryImport(db);
    if (mode === "snapshot") archive.run(owner, batch([...all].reverse()));
    if (mode === "incremental") {
      archive.run(owner, batch([first, reply, olderFile]));
      expect(archive.history(owner)[0].id).toBe(legacyId);
      archive.run(owner, batch([second, nextReply, newerFile]));
    }
    if (mode === "out-of-order") {
      const partial = archive.run(owner, batch([second, reply, nextReply, newerFile, olderFile]));
      expect(partial.complete).toBe(false);
      expect(partial.gaps).toEqual([
        expect.objectContaining({ reason: "missing-reference", type: "message" }),
      ]);
      expect(
        archive.history(owner).find((row) => row.text === reply.text)?.replyTo,
      ).toBeUndefined();
      expect(archive.resolve(owner, profile, "document", "D", 1)?.sourceMessage).toBe(legacyId);
      expect(archive.run(owner, batch([first])).complete).toBe(true);
    }
    const history = archive.history(owner);
    expect(history.map((row) => row.text)).toEqual(all.slice(0, 4).map((row) => row.text));
    const [a, b, y, z] = history;
    expect(a.id).toBe(legacyId);
    expect(b.id).not.toBe(a.id);
    expect(y.replyTo).toBe(a.id);
    expect(z.replyTo).toBe(b.id);
    expect(archive.resolve(owner, profile, "document", "D", 1)?.sourceMessage).toBe(a.id);
    expect(archive.resolve(owner, profile, "document", "D", 2)?.sourceMessage).toBe(b.id);
    const audit = archive.audit(owner, profile);
    const v1 = audit.find((row) => row.target === a.id);
    const v2 = audit.find((row) => row.target === b.id);
    expect(v1?.targetVersion).toBe(1);
    expect(v2?.targetVersion).toBe(2);
    expect(audit.find((row) => row.target === y.id)?.references).toEqual([v1?.source]);
    expect(audit.find((row) => row.target === z.id)?.references).toEqual([v2?.source]);
    expect(archive.run(owner, batch(all)).added).toEqual({ records: 0, messages: 0, versions: 0 });
    expect(archive.history(owner)).toEqual(history);
    archive.run(owner, batch([{ ...ref("message", "X", 2), deleted: true, at: 5 }]));
    expect(new Set(archive.removed(owner))).toEqual(new Set([a.id, b.id]));
    expect(archive.removed("other")).toEqual([]);
    archive.run(owner, batch(all));
    expect(archive.history(owner).map((row) => row.id)).toEqual([y.id, z.id]);
    expect(archive.history(owner).every((row) => !row.replyTo)).toBe(true);
    expect(archive.current(owner, profile, "message", "X")?.deleted).toBe(true);
    db.close();
  });
}
