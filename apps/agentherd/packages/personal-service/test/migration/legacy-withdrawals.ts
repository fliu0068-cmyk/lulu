import { digest } from "../../src/artifact-storage.ts";
import { PersonalService } from "../../src/run.ts";
import { file, ref } from "./snapshot.ts";

/** Reproduce the old writer's stored record, digest and already projected body.
 * The new importer must never receive a withdrawal to trigger this upgrade. */
export function legacyWithdrawals(path: string, owner: string) {
  const s = new PersonalService({ path });
  const profile = "legacy";
  try {
    const { token } = s.devices.pair(s.devices.invite(owner));
    const message = {
      ...ref("message", "M1"),
      at: 1,
      role: "owner" as const,
      text: "hidden first",
      links: [ref("document", "original")],
    };
    const source = {
      profile,
      verifiedOwner: owner,
      binding: 1,
      rows: [
        message,
        { ...message, version: 2, at: 2, text: "hidden second" },
        {
          ...ref("message", "other"),
          at: 3,
          role: "assistant" as const,
          text: "keep",
          replyTo: ref("message", "M1"),
        },
        file("document", "original", Buffer.from("first")),
        file("document", "original", Buffer.from("second"), 2),
        { ...ref("action", "receipt"), at: 4, state: "withdrawn" as const },
      ],
    };
    s.importHistory(owner, source);
    const { db } = s.store;
    for (const row of db.prepare("SELECT object,item FROM pi_records WHERE version=2").all()) {
      const { type, id, version, at, ...fields } = JSON.parse(String(row.item));
      const item = JSON.stringify({ type, id, version, at, state: "withdrawn", ...fields });
      db.prepare("UPDATE pi_records SET item=?,proof=? WHERE object=?").run(
        item,
        digest(item),
        row.object,
      );
    }
    const [original] = s.artifacts.list(owner);
    return { token, profile, artifactId: original.artifactId };
  } finally {
    s.close();
  }
}
