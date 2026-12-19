import { createHash, randomUUID } from "node:crypto";
import type { HerderPort, ShadowReport, Task } from "@agentherd/core";
import { redact } from "@agentherd/rules";
import type { ShadowOptions } from "./weixin-shadow.ts";

type Card = NonNullable<ShadowReport["card"]>;
type Decide = NonNullable<HerderPort["chooseWeixin"]>;
type Snapshot = NonNullable<ReturnType<NonNullable<ShadowOptions["currentOffer"]>>>;
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const labels: Record<string, string> = {
  send: "发送",
  approve: "批准",
  deny: "驳回",
  stop: "暂停",
  resume: "恢复",
};
const displayable = (v: unknown) =>
  typeof v === "string" &&
  !!v.trim() &&
  v.length <= 256 &&
  !/[\p{Cc}\p{Cf}]/u.test(v) &&
  redact(v, process.env as Record<string, string>) === v;

// Only the authenticated host UI may call choose. No text, model output or tool
// can create a click. No transaction stays open during model inference.
export function cardStore(opts: ShadowOptions, read: () => Task[], stopped: () => boolean) {
  const { owner, binding, state: db } = opts;
  const scope = hash([owner, binding]);
  db.exec(
    "CREATE TABLE IF NOT EXISTS shadow_card(scope TEXT PRIMARY KEY,nonce TEXT,seq INTEGER,proof TEXT)",
  );
  const current = (seq: number) =>
    db.prepare("SELECT seq FROM shadow_context WHERE scope=?").get(scope)?.seq === seq;
  function snapshot() {
    const p = opts.currentOffer?.();
    if (
      stopped() ||
      !p ||
      p.owner !== owner ||
      p.binding !== binding ||
      p.revoked !== false ||
      p.ambiguous !== false ||
      p.delivered !== true ||
      !Object.hasOwn(labels, p.op) ||
      !Number.isSafeInteger(p.epoch) ||
      p.epoch < 1 ||
      !Number.isSafeInteger(p.issued) ||
      p.issued < 0 ||
      p.issued >= Date.now() ||
      Date.now() - p.issued >= 300000
    )
      return;
    const tasks = read().filter(
      (t) => opts.visible(t) && t.id === p.task && t.updatedAt === p.version,
    );
    if (tasks.length !== 1) return;
    const t = tasks[0];
    if (
      ![t.title, p.id, p.task, p.version, p.recipient, p.scope, p.digest, p.artifact].every(
        displayable,
      )
    )
      return;
    return { p, task: { title: t.title, stage: t.stage } };
  }
  function issue(seq: number, original: Snapshot): Card | undefined {
    const s = snapshot();
    if (!s || hash(original) !== hash(s.p) || !current(seq)) return;
    const { p, task } = s;
    const card: Card = {
      nonce: randomUUID(),
      task: p.task,
      title: task.title,
      version: p.version,
      operation: p.op,
      label: labels[p.op],
      artifact: p.artifact ?? "",
      recipient: p.recipient,
      scope: p.scope,
      digest: p.digest,
      expires: p.issued + 300000,
      choices: ["confirm", "edit", "cancel"],
    };
    db.prepare("INSERT OR REPLACE INTO shadow_card VALUES(?,?,?,?)").run(
      scope,
      hash(card.nonce),
      seq,
      hash([s, card]),
    );
    return card;
  }
  const choose: Decide = (event) => {
    const invalid = { mode: "read-only", status: "invalid", confirmationMatched: false } as const;
    try {
      if (
        event.owner !== owner ||
        event.binding !== binding ||
        event.authenticated !== true ||
        event.delivered !== true ||
        event.source !== "owner-ui" ||
        typeof event.card?.nonce !== "string"
      )
        return invalid;
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db
          .prepare("DELETE FROM shadow_card WHERE scope=? AND nonce=? RETURNING seq,proof")
          .get(scope, hash(event.card.nonce));
        const s = snapshot();
        const ok =
          row &&
          s &&
          current(Number(row.seq)) &&
          row.proof === hash([s, event.card]) &&
          Date.now() < event.card.expires;
        db.exec("COMMIT");
        if (!ok || !s) return invalid;
        if (event.choice === "edit" || event.choice === "cancel")
          return { ...invalid, status: event.choice };
        if (event.choice !== "confirm") return invalid;
        return {
          mode: "read-only",
          status: "confirmed",
          confirmationMatched: true,
          operation: s.p.op,
          task: s.p.task,
        };
      } catch {
        db.exec("ROLLBACK");
        return invalid;
      }
    } catch {
      return invalid;
    }
  };
  return { issue, choose };
}
