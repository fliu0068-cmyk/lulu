import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "@agentherd/core";
import { sharedNotes } from "./lulu-shared.ts";
import { topic } from "./lulu-topic.ts";

// The host owns one binding at a time. Identity comes from verified transport metadata,
// never from command text. Synchronous handlers cannot interleave read/check/write.
export function openLuluHost(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(join(root, "host.lock.sqlite"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
  } catch (e) {
    lock.close();
    throw e;
  }
  let active: Store | undefined;
  let closed = false;
  function unbind() {
    const old = active;
    active = undefined;
    old?.close();
  }
  return {
    bind(owner: string, bot: string) {
      if (closed) throw Error("host closed");
      unbind();
      if (typeof owner !== "string" || !owner.trim() || typeof bot !== "string" || !bot.trim())
        throw Error("missing identity");
      const id = createHash("sha256")
        .update(JSON.stringify([owner, bot]))
        .digest("hex");
      const dir = join(root, id);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      const db = Store.open(join(dir, "shared.sqlite"));
      active = db;
      const desktop = sharedNotes(db.memory, "desktop");
      const phone = sharedNotes(db.memory, "weixin");
      return {
        topic(text: string, complete: Parameters<typeof topic>[2], valid: () => boolean) {
          if (active !== db) throw Error("binding changed");
          return topic(db.memory, text, complete, () => active === db && valid());
        },
        desktop(text: string) {
          return active === db ? desktop(text) : undefined;
        },
        weixin(sender: string, recipient: string, text: string) {
          return active === db && sender === owner && recipient === bot ? phone(text) : undefined;
        },
      };
    },
    unbind,
    close() {
      if (closed) return;
      closed = true;
      try {
        unbind();
      } finally {
        lock.close();
      }
    },
  };
}
