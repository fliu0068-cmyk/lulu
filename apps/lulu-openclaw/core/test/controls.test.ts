import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
  ControlBook, LayerStore, REMINDER_PURPOSE,
  type ControlProposalInput, type ControlPurpose, type GrantRecord,
} from "../index.ts";
import { newStore } from "./store-support.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setup(t: TestContext) {
  const env = newStore(t);
  const book = new ControlBook(env.store, { now: env.now });
  const seed = (target: string, purpose: ControlPurpose, days = 45, expiresAt?: number) => {
    const result = book.grant({
      target, purpose,
      evidence: { eventId: "seed:" + target + ":" + purpose, quote: "授权 " + target + " " + purpose },
      expiresAt: expiresAt ?? env.clock.at + days * DAY,
    });
    assert.equal(result.result, "applied", JSON.stringify(result));
    return result;
  };
  const open = (target: string, purpose: ControlPurpose) => {
    return book.evaluate({ target, purpose, now: env.clock.at });
  };
  const observe = (id: string, text: string, controls: ControlProposalInput[], extra: {
    contentKey?: string; unresolved?: { targets: string[]; purpose: ControlPurpose; quote: string; reason: string }[];
    catalog?: { targets: { id: string }[]; globalTargets: string[]; newSlots: string[] };
    question?: { action: "close" | "skip" | "clarify"; yesMeaning?: "apply" | "keep" | "clarify";
      noMeaning?: "apply" | "keep" | "clarify"; contentKey?: string; expiresAt?: number };
  } = {}) => {
    return book.observe({
      sourceNamespace: "pet", sourceMessageId: id, contentFingerprint: sha(text), receivedAt: env.clock.at,
      text, incidentId: "incident." + id, controls, contentKey: extra.contentKey,
      unresolved: extra.unresolved, question: extra.question, catalog: extra.catalog,
    });
  };
  return { ...env, book, seed, open, observe };
}

test("P03.a: scope-of-period, timed, single-subscription and global controls each restrict only their range", (t) => {
  const env = setup(t);
  env.seed("A", "opening");
  env.seed("B", "opening");
  env.seed("A", "research");
  const reminders = [{ id: "R", dueAt: env.clock.at + 5 * MINUTE, delivered: 0 }];
  const reminderSnapshot = JSON.stringify(reminders);
  const tickReminders = () => {
    for (const reminder of reminders) {
      if (!reminder.delivered && env.clock.at >= reminder.dueAt) reminder.delivered++;
    }
  };

  env.book.registerContent({ target: "A", purpose: "opening", contentKey: "A:issue-1", effectiveVersion: "v1" });
  env.store.createDraft({ contentEventId: "A:issue-1", effectiveVersion: "v1" });
  // "这期不用" ends only this content instance.
  let result = env.observe("m10", "这期不用", [
    { kind: "skip_once", target: "A", purpose: "opening", quote: "这期不用" },
  ], { contentKey: "A:issue-1" });
  assert.equal(result.outcome, "applied");
  assert.equal(result.results[0]!.result, "applied");
  assert.equal(env.book.evaluate({ target: "A", purpose: "opening", contentKey: "A:issue-1", now: env.clock.at }).reason, "skipped_once");
  assert.equal(env.book.evaluate({ target: "A", purpose: "opening", contentKey: "A:issue-2", now: env.clock.at }).allowed, true);
  assert.equal(env.open("B", "opening").allowed, true);
  assert.equal(env.book.restrictions().length, 0, "skip_once is not a long-term stop");
  assert.equal(env.store.drafts()[0]!.state, "invalidated");

  // "这周别发器材周报" pauses only A opening until the stated time.
  env.book.registerContent({ target: "A", purpose: "opening", contentKey: "A:issue-2", effectiveVersion: "v2" });
  env.store.createDraft({ contentEventId: "A:issue-2", effectiveVersion: "v2" });
  const weekEnd = env.clock.at + 6 * DAY;
  result = env.observe("m11", "这周别发器材周报", [
    { kind: "pause", target: "A", purpose: "opening", quote: "这周别发器材周报", until: weekEnd },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  assert.equal(env.book.evaluate({ target: "A", purpose: "opening", contentKey: "A:issue-2", now: env.clock.at }).reason, "restricted:pause");
  assert.equal(env.open("B", "opening").allowed, true);
  assert.equal(env.open("A", "research").allowed, true);
  env.clock.at = weekEnd + 1;
  assert.equal(env.book.evaluate({ target: "A", purpose: "opening", contentKey: "A:issue-2", now: env.clock.at }).reason, "content_invalidated");
  assert.equal(env.book.evaluate({ target: "A", purpose: "opening", contentKey: "A:issue-2", now: env.clock.at }).allowed, false);
  assert.equal(env.book.evaluate({ target: "A", purpose: "opening", contentKey: "A:issue-3", now: env.clock.at }).allowed, true,
    "after the pause expires a new content instance is evaluated fresh; the missed draft is not replayed");

  // "以后别推器材周报" closes the single subscription but not research.
  result = env.observe("m12", "以后别推器材周报", [
    { kind: "stop", target: "A", purpose: "opening", quote: "以后别推器材周报" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  assert.equal(env.open("A", "opening").reason, "restricted:stop");
  assert.equal(env.open("A", "research").allowed, true);
  assert.equal(env.open("B", "opening").allowed, true);

  // "所有主动推荐都停" is global, not narrowed to the most recent item.
  result = env.observe("m13", "所有主动推荐都停", [
    { kind: "stop", target: "global_all", purpose: "all", quote: "所有主动推荐都停" },
  ], { catalog: undefined });
  const global = env.book.observe({
    sourceNamespace: "pet", sourceMessageId: "m13-global", contentFingerprint: sha("所有主动推荐都停"),
    receivedAt: env.clock.at, text: "所有主动推荐都停", incidentId: "incident.m13-global",
    catalog: { targets: [{ id: "A" }, { id: "B" }], globalTargets: ["global_all"], newSlots: [] },
    controls: [{ kind: "stop", target: "global_all", purpose: "all", quote: "所有主动推荐都停" }],
  });
  assert.equal(global.results[0]!.result, "applied");
  assert.equal(env.open("B", "opening").reason, "restricted:stop");
  assert.equal(env.open("A", "research").reason, "restricted:stop");
  assert.equal(env.book.restrictions().some((row) => row.targetId === "*" && row.purpose === "all" && row.state === "active"), true);

  // Explicit reminders are not managed here and the independent stub is untouched.
  tickReminders();
  assert.equal(reminders[0]!.delivered, 1);
  assert.equal(JSON.stringify(reminders), JSON.stringify(JSON.parse(reminderSnapshot)).replace('"delivered":0', '"delivered":1'));
  assert.equal(env.book.evaluate({ target: "A", purpose: REMINDER_PURPOSE, now: env.clock.at }).reason, "purpose_not_managed");
});

test("P03.e: purposes never cross-grant; watch/followup/resume do not open research or opening", (t) => {
  const env = setup(t);
  env.seed("A", "opening");
  env.seed("A", "research");
  let result = env.observe("m20", "以后别推器材周报", [
    { kind: "stop", target: "A", purpose: "opening", quote: "以后别推器材周报" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  assert.equal(env.open("A", "opening").allowed, false);
  assert.equal(env.open("A", "research").allowed, true, "independent research permission survives stopping the push");

  result = env.observe("m21", "停止研究", [
    { kind: "stop", target: "A", purpose: "research", quote: "停止研究" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  assert.equal(env.open("A", "research").allowed, false);
  assert.equal(env.open("A", "opening").allowed, false, "stopping research neither grants opening");

  // Only opening is granted: research still needs its own current grant.
  const env2 = setup(t);
  env2.seed("B", "opening");
  assert.equal(env2.open("B", "opening").allowed, true);
  assert.equal(env2.open("B", "research").allowed, false);
  // watch/followup are subscriptions, not grants for any purpose.
  result = env2.observe("m22", "继续关注摄影展", [
    { kind: "watch", target: "B", purpose: "all", quote: "继续关注摄影展" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  assert.equal(env2.book.subscriptions().length, 1);
  assert.equal(env2.open("B", "research").allowed, false);
  const env3 = setup(t);
  result = env3.observe("m23", "关注摄影展", [
    { kind: "followup", target: "B", purpose: "opening", quote: "关注摄影展" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  assert.equal(env3.book.grants().length, 0, "watch/followup create no C03 grant");
  assert.equal(env3.open("B", "opening").allowed, false);
  assert.equal(env3.open("B", "research").allowed, false);

  // A timed pause expiring does not create a research right.
  const env4 = setup(t);
  env4.seed("C", "opening");
  const until = env4.clock.at + HOUR;
  result = env4.observe("m24", "暂停一下", [
    { kind: "pause", target: "C", purpose: "opening", quote: "暂停一下", until },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  env4.clock.at = until + 1;
  assert.equal(env4.open("C", "opening").allowed, true);
  assert.equal(env4.open("C", "research").allowed, false);

  // "继续" only lifts the specified restriction while the original grant lives.
  const env5 = setup(t);
  env5.seed("D", "opening");
  result = env5.observe("m25", "先暂停", [
    { kind: "pause", target: "D", purpose: "opening", quote: "先暂停" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  result = env5.observe("m26", "继续", [
    { kind: "resume", target: "D", purpose: "opening", quote: "继续" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  assert.equal(env5.open("D", "opening").allowed, true);
  assert.equal(env5.open("D", "research").allowed, false);
});

test("P03.b: stop research, forget an item, an explicit reminder and a short resume each have separate effects", (t) => {
  const env = setup(t);
  env.seed("A", "opening");
  env.seed("A", "research");
  const reminders = [{ id: "R", dueAt: env.clock.at + 12 * HOUR, done: false, text: "明早九点提醒我" }];
  const before = JSON.stringify(reminders);

  // "停止研究" stops research reads only.
  let result = env.observe("m30", "停止研究", [
    { kind: "stop", target: "A", purpose: "research", quote: "停止研究" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  assert.equal(env.open("A", "research").allowed, false);
  assert.equal(env.open("A", "opening").allowed, true);

  // "忘记这项" removes W03 dependencies and revokes the linked W01 roots.
  const h1 = env.observe("h1", "关注 H 这项", [
    { kind: "watch", target: "H", purpose: "research", quote: "关注 H 这项" },
  ]);
  const h2 = env.observe("h2", "继续 H 这项", [
    { kind: "followup", target: "H", purpose: "research", quote: "继续 H 这项" },
  ]);
  assert.ok(h1.eventId && h2.eventId);
  env.seed("H", "opening");
  const z = env.observe("z1", "无关的 z", []);
  assert.ok(z.eventId);
  const e1 = env.store.recordContribution({
    rootType: "inbound", rootId: h1.eventId, rootVersion: "1", purpose: "learning",
    subjectId: "H", factId: "h1", signal: "practice", quoteSpan: "关注 H 这项", occurredAt: env.clock.at,
  });
  const e2 = env.store.recordContribution({
    rootType: "inbound", rootId: h2.eventId, rootVersion: "1", purpose: "learning",
    subjectId: "H", factId: "h2", signal: "practice", quoteSpan: "继续 H 这项", occurredAt: env.clock.at,
  });
  const ez = env.store.recordContribution({
    rootType: "inbound", rootId: z.eventId, rootVersion: "1", purpose: "learning",
    subjectId: "z", factId: "z1", signal: "practice", quoteSpan: "无关的 z", occurredAt: env.clock.at,
  });
  assert.ok(e1.evidence && e2.evidence && ez.evidence);
  const h = env.store.addDerived({
    type: "lulu.test.derived.v1", id: "h",
    groups: [[{ kind: "evidence", id: e1.evidence.id, revision: e1.evidence.revision }],
      [{ kind: "evidence", id: e2.evidence.id, revision: e2.evidence.revision }]],
  });
  const zDerived = env.store.addDerived({
    type: "lulu.test.derived.v1", id: "z",
    groups: [[{ kind: "evidence", id: ez.evidence.id, revision: ez.evidence.revision }]],
  });
  assert.equal(h.outcome, "applied");
  assert.equal(zDerived.outcome, "applied");
  result = env.observe("m31", "忘记这项", [
    { kind: "forget", target: "H", purpose: "all", quote: "忘记这项" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  assert.equal(env.store.currentDerived("h"), undefined);
  assert.equal(env.store.currentDerived("z")?.state, "current");
  assert.equal(env.store.evidence().find((row) => row.id === e1.evidence!.id)?.state, "invalid");
  assert.equal(env.store.evidence().find((row) => row.id === e2.evidence!.id)?.state, "invalid");
  assert.equal(env.store.evidence().find((row) => row.id === ez.evidence!.id)?.state, "current");
  assert.equal(env.store.recordContribution({
    rootType: "inbound", rootId: h1.eventId, rootVersion: "1", purpose: "learning",
    subjectId: "H", factId: "h1b", signal: "practice", quoteSpan: "关注 H 这项", occurredAt: env.clock.at,
  }).reason, "root_revoked");
  assert.equal(env.book.grants().some((grant: GrantRecord) => grant.targetId === "H"), false);
  assert.equal(env.book.subscriptions().some((row) => row.targetId === "H"), false);
  assert.equal(env.open("H", "opening").reason, "grant_missing");
  assert.equal(env.book.log().some((row) => row.targetId === "H"), false, "dependent log content is scrubbed");
  assert.equal(env.book.log().some((row) => row.forgotten), true);

  // "明早九点提醒我" is not a subscription/control; the reminder stub is untouched.
  const invalidReminder = {
    kind: "followup", target: "R", purpose: REMINDER_PURPOSE, quote: "明早九点提醒我",
  } as unknown as ControlProposalInput;
  result = env.observe("m32", "明早九点提醒我", [invalidReminder]);
  assert.equal(result.results[0]!.result, "invalid");
  assert.equal(result.results[0]!.reason, "purpose_not_managed");
  assert.equal(JSON.stringify(reminders), before);
  assert.equal(env.book.subscriptions().some((row) => row.targetId === "R"), false);
  assert.equal(env.book.restrictions().some((row) => row.targetId === "R"), false);

  // "继续" after the original grant expired cannot expand it or restore it.
  const env2 = setup(t);
  env2.seed("B", "opening", 0, env2.clock.at + HOUR);
  const pauseUntil = env2.clock.at + 2 * DAY;
  result = env2.observe("m33", "先暂停 B", [
    { kind: "pause", target: "B", purpose: "opening", quote: "先暂停 B", until: pauseUntil },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  env2.clock.at += 2 * HOUR;
  result = env2.observe("m34", "继续", [
    { kind: "resume", target: "B", purpose: "opening", quote: "继续" },
  ]);
  assert.equal(result.results[0]!.result, "denied");
  assert.equal(result.results[0]!.reason, "grant_expired");
  assert.equal(env2.open("B", "opening").reason, "restricted:pause");
  assert.equal(env2.book.grants().find((grant) => grant.targetId === "B")?.expiresAt, env2.clock.at - HOUR);
});

test("P03.b: forgetting H preserves a shared input root and revokes H's exclusive root", (t) => {
  const env = setup(t);
  env.seed("H", "research");
  env.seed("Z", "research");
  const shared = env.observe("shared-input", "关注 H 和 Z 的公开更新", [
    { kind: "watch", target: "H", purpose: "research", quote: "关注 H 和 Z 的公开更新" },
    { kind: "watch", target: "Z", purpose: "research", quote: "关注 H 和 Z 的公开更新" },
  ]);
  const solo = env.observe("h-only-input", "只关注 H 的公开更新", [
    { kind: "watch", target: "H", purpose: "research", quote: "只关注 H 的公开更新" },
  ]);
  assert.equal(shared.outcome, "applied");
  assert.equal(solo.outcome, "applied");
  assert.ok(shared.eventId && solo.eventId);
  const sharedEvidence = env.store.recordContribution({
    rootType: "inbound", rootId: shared.eventId, rootVersion: "1", purpose: "learning",
    subjectId: "H", factId: "shared", signal: "practice", quoteSpan: "关注 H 和 Z 的公开更新",
    occurredAt: env.clock.at,
  });
  const soloEvidence = env.store.recordContribution({
    rootType: "inbound", rootId: solo.eventId, rootVersion: "1", purpose: "learning",
    subjectId: "H", factId: "solo", signal: "practice", quoteSpan: "只关注 H 的公开更新",
    occurredAt: env.clock.at,
  });
  assert.ok(sharedEvidence.evidence && soloEvidence.evidence);
  const sharedZEvidence = env.store.recordContribution({
    rootType: "inbound", rootId: shared.eventId, rootVersion: "1", purpose: "learning",
    subjectId: "Z", factId: "shared-z", signal: "practice", quoteSpan: "关注 H 和 Z 的公开更新",
    occurredAt: env.clock.at,
  });
  assert.ok(sharedZEvidence.evidence);
  const sharedDerived = env.store.addDerived({
    type: "lulu.test.derived.v1", id: "shared-root-derived",
    groups: [[{ kind: "evidence", id: sharedEvidence.evidence.id, revision: sharedEvidence.evidence.revision }]],
  });
  const soloDerived = env.store.addDerived({
    type: "lulu.test.derived.v1", id: "solo-root-derived",
    groups: [[{ kind: "evidence", id: soloEvidence.evidence.id, revision: soloEvidence.evidence.revision }]],
  });
  assert.equal(sharedDerived.outcome, "applied");
  assert.equal(soloDerived.outcome, "applied");

  const forgotten = env.observe("forget-h", "忘记 H 这项", [
    { kind: "forget", target: "H", purpose: "all", quote: "忘记 H 这项" },
  ]);
  assert.equal(forgotten.results[0]!.result, "applied");
  assert.equal(env.store.evidence().find((row) => row.id === sharedEvidence.evidence!.id)?.state, "invalid",
    "H's own evidence on the shared root is revoked by its whole-item forget");
  assert.equal(env.store.evidence().find((row) => row.id === sharedZEvidence.evidence!.id)?.state, "current",
    "Z's evidence on the shared root survives");
  assert.equal(env.store.evidence().find((row) => row.id === soloEvidence.evidence!.id)?.state, "invalid",
    "H's exclusive root is still revoked");
  assert.equal(env.store.currentDerived("solo-root-derived"), undefined);
  assert.equal(env.store.currentDerived("shared-root-derived"), undefined,
    "derived data built from H's invalidated evidence is unreadable");
  assert.ok(env.store.tasks().some((task) =>
    task.kind === "recompute" && task.targetType === "control_target" && task.targetId === "H"
    && task.reason === "forget:H"),
  "target-scoped forgetting queues recompute while preserving Z's shared root evidence");
  assert.equal(env.open("H", "research").allowed, false);
  assert.equal(env.open("Z", "research").allowed, true, "Z's independent permission and shared root survive");
});

test("P03.e: correcting research carries only research, keeps the deadline and does not copy opening", (t) => {
  const env = setup(t);
  env.seed("Old", "research", 10);
  env.seed("Old", "opening", 20);
  const oldResearch = env.book.grants().find((grant) => grant.targetId === "Old" && grant.purpose === "research")!;
  const oldWatchResearch = env.observe("old-watch-research", "关注旧研究", [
    { kind: "watch", target: "Old", purpose: "research", quote: "关注旧研究" },
  ]);
  const oldWatchOpening = env.observe("old-watch-opening", "关注旧开口", [
    { kind: "watch", target: "Old", purpose: "opening", quote: "关注旧开口" },
  ]);
  assert.equal(oldWatchResearch.results[0]!.result, "applied");
  assert.equal(oldWatchOpening.results[0]!.result, "applied");
  const result = env.observe("m-correct-research", "改成查新乙", [
    { kind: "correct", target: "New", previous: "Old", purpose: "research", quote: "改成查新乙" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  const newResearch = env.book.grants().find((grant) => grant.targetId === "New" && grant.purpose === "research");
  assert.ok(newResearch);
  assert.equal(newResearch.state, "active");
  assert.equal(newResearch.expiresAt, oldResearch.expiresAt, "research deadline is inherited, not extended");
  assert.equal(env.open("New", "research").allowed, true);
  assert.equal(env.book.grants().some((grant) => grant.targetId === "New" && grant.purpose === "opening"), false,
    "a research correction does not create opening authority on the target");
  assert.equal(env.open("New", "opening").reason, "grant_missing");
  assert.equal(env.book.subscriptions().some((sub) => sub.targetId === "New" && sub.purpose === "opening"), false);
  assert.ok(env.book.subscriptions().some((sub) =>
    sub.targetId === "New" && sub.kind === "watch" && sub.purpose === "research" && sub.state === "active"));
  assert.equal(env.book.grants().find((grant) => grant.targetId === "Old" && grant.purpose === "research")?.state, "revoked");
  assert.equal(env.book.grants().find((grant) => grant.targetId === "Old" && grant.purpose === "opening")?.state, "revoked");
  assert.equal(env.book.subscriptions().find((sub) =>
    sub.targetId === "Old" && sub.kind === "watch" && sub.purpose === "research")?.state, "superseded");
  assert.equal(env.book.subscriptions().find((sub) =>
    sub.targetId === "Old" && sub.kind === "watch" && sub.purpose === "opening")?.state, "superseded");
});

test("P03.e: correcting research narrows an old all-purpose grant and never revives an expired grant", (t) => {
  const allEnv = setup(t);
  allEnv.seed("OldAll", "all", 20);
  const oldAll = allEnv.book.grants().find((grant) => grant.targetId === "OldAll" && grant.purpose === "all")!;
  let result = allEnv.observe("m-correct-all", "改成查新乙", [
    { kind: "correct", target: "NewAll", previous: "OldAll", purpose: "research", quote: "改成查新乙" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  const newAllResearch = allEnv.book.grants().find((grant) => grant.targetId === "NewAll" && grant.purpose === "research");
  assert.ok(newAllResearch);
  assert.equal(newAllResearch.expiresAt, oldAll.expiresAt);
  assert.equal(allEnv.open("NewAll", "research").allowed, true);
  assert.equal(allEnv.book.grants().some((grant) => grant.targetId === "NewAll" && grant.purpose === "all"), false);
  assert.equal(allEnv.book.grants().some((grant) => grant.targetId === "NewAll" && grant.purpose === "opening"), false);
  assert.equal(allEnv.open("NewAll", "opening").reason, "grant_missing");
  assert.equal(allEnv.book.grants().find((grant) => grant.targetId === "OldAll" && grant.purpose === "all")?.state, "revoked");

  const expiredEnv = setup(t);
  expiredEnv.seed("OldExp", "research", 1);
  expiredEnv.clock.at += 2 * DAY;
  assert.equal(expiredEnv.open("OldExp", "research").allowed, false);
  result = expiredEnv.observe("m-correct-expired", "改成查新乙", [
    { kind: "correct", target: "NewExp", previous: "OldExp", purpose: "research", quote: "改成查新乙" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  assert.equal(expiredEnv.book.grants().some((grant) => grant.targetId === "NewExp" && grant.state === "active"), false);
  assert.equal(expiredEnv.open("NewExp", "research").allowed, false);
  assert.equal(expiredEnv.book.grants().find((grant) =>
    grant.targetId === "OldExp" && grant.purpose === "research")?.state, "revoked");
});

test("P03.e: correcting research preserves target independent grants and subscriptions", (t) => {
  const env = setup(t);
  env.seed("Old", "research", 10);
  env.seed("New", "research", 3);
  env.seed("New", "opening", 5);
  const oldWatch = env.observe("old-watch-research", "关注旧研究", [
    { kind: "watch", target: "Old", purpose: "research", quote: "关注旧研究" },
  ]);
  const newWatchResearch = env.observe("new-watch-research", "关注新研究", [
    { kind: "watch", target: "New", purpose: "research", quote: "关注新研究" },
  ]);
  const newWatchOpening = env.observe("new-watch-opening", "关注新开口", [
    { kind: "watch", target: "New", purpose: "opening", quote: "关注新开口" },
  ]);
  for (const observed of [oldWatch, newWatchResearch, newWatchOpening]) {
    assert.equal(observed.results[0]!.result, "applied");
  }
  const beforeResearch = env.book.grants().find((grant) => grant.targetId === "New" && grant.purpose === "research")!;
  const beforeOpening = env.book.grants().find((grant) => grant.targetId === "New" && grant.purpose === "opening")!;
  const beforeSubs = JSON.stringify(env.book.subscriptions().filter((sub) => sub.targetId === "New"));
  const result = env.observe("m-correct-existing", "改成查新乙", [
    { kind: "correct", target: "New", previous: "Old", purpose: "research", quote: "改成查新乙" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  assert.deepEqual(env.book.grants().find((grant) =>
    grant.targetId === "New" && grant.purpose === "research"), beforeResearch,
  "the target's independent research grant wins rather than being overwritten");
  assert.deepEqual(env.book.grants().find((grant) =>
    grant.targetId === "New" && grant.purpose === "opening"), beforeOpening);
  assert.equal(JSON.stringify(env.book.subscriptions().filter((sub) => sub.targetId === "New")), beforeSubs,
    "target subscriptions are not overwritten or extended by a correction");
  assert.equal(env.open("New", "research").grant?.expiresAt, beforeResearch.expiresAt);
  assert.equal(env.open("New", "opening").grant?.expiresAt, beforeOpening.expiresAt);

  // An active all-purpose grant on the target already covers research and is
  // also preserved unchanged; correction does not add a parallel research grant.
  const allTarget = setup(t);
  allTarget.seed("Old", "research", 10);
  allTarget.seed("New", "all", 2);
  const beforeAll = allTarget.book.grants().find((grant) => grant.targetId === "New" && grant.purpose === "all")!;
  const resultAll = allTarget.observe("m-correct-target-all", "改成查新乙", [
    { kind: "correct", target: "New", previous: "Old", purpose: "research", quote: "改成查新乙" },
  ]);
  assert.equal(resultAll.results[0]!.result, "applied");
  assert.deepEqual(allTarget.book.grants().find((grant) =>
    grant.targetId === "New" && grant.purpose === "all"), beforeAll);
  assert.equal(allTarget.book.grants().some((grant) =>
    grant.targetId === "New" && grant.purpose === "research"), false);
  assert.equal(allTarget.open("New", "research").allowed, true);
});

test("P03.e: two corrections in one input stay within their own target and purpose", (t) => {
  const env = setup(t);
  env.seed("OldR", "research", 10);
  env.seed("OldR", "opening", 20);
  env.seed("OldO", "opening", 15);
  env.seed("OldO", "research", 25);
  const result = env.observe("m-two-correct", "把旧研究改成新研究，把旧开口改成新开口", [
    { kind: "correct", target: "NewR", previous: "OldR", purpose: "research", quote: "把旧研究改成新研究" },
    { kind: "correct", target: "NewO", previous: "OldO", purpose: "opening", quote: "把旧开口改成新开口" },
  ]);
  assert.equal(result.outcome, "applied");
  assert.deepEqual(result.results.map((item) => item.result), ["applied", "applied"]);
  assert.equal(env.open("NewR", "research").allowed, true);
  assert.equal(env.open("NewR", "opening").allowed, false);
  assert.equal(env.open("NewO", "opening").allowed, true);
  assert.equal(env.open("NewO", "research").allowed, false);
  assert.equal(env.book.grants().some((grant) =>
    (grant.targetId === "OldR" || grant.targetId === "OldO") && grant.state === "active"), false);
});

test("P03.d: answers need trusted question context; ambiguous direction holds; only current unambiguous choices apply", (t) => {
  const env = setup(t);
  env.seed("A", "opening");
  env.seed("B", "opening");
  env.seed("C", "opening");
  env.seed("D", "opening");

  // "好" after "要关闭器材周报吗" closes only that subscription.
  let opened = env.book.openQuestion({
    incidentId: "q.close.A", eventId: "lulu.q1", targetId: "A", purpose: "opening",
    action: "close", yesMeaning: "apply", noMeaning: "keep",
  });
  assert.equal(opened.result, "applied");
  assert.equal(env.open("A", "opening").reason, "hold:clarification_pending");
  let answer = env.book.answerQuestion({
    questionId: env.book.questions()[0]!.id, choice: "yes", ownerEventId: "m-good",
    quote: "好", ownerText: "好", now: env.clock.at,
  });
  assert.equal(answer.result, "applied");
  assert.equal(env.open("A", "opening").reason, "restricted:stop");
  assert.equal(env.book.questions().find((q) => q.incidentId === "q.close.A")?.state, "answered");

  // "别了" after the same kind of question is direction-ambiguous: local hold, no stop.
  env.book.openQuestion({
    incidentId: "q.close.B", eventId: "lulu.q2", targetId: "B", purpose: "opening",
    action: "close", yesMeaning: "apply", noMeaning: "keep",
  });
  answer = env.book.answerQuestion({
    incidentId: "q.close.B", targetId: "B", purpose: "opening", choice: "ambiguous",
    ownerEventId: "m-bye", quote: "别了", ownerText: "别了", now: env.clock.at,
  });
  assert.equal(answer.result, "held");
  assert.equal(answer.reason, "ambiguous_direction");
  assert.equal(env.open("B", "opening").reason, "hold:clarification_pending");
  assert.equal(env.book.restrictions().some((row) => row.targetId === "B"), false);

  // "别了" after "还要看这次的样片吗" ends only the current content instance.
  env.book.registerContent({ target: "C", purpose: "opening", contentKey: "C:issue-1", effectiveVersion: "v1" });
  env.store.createDraft({ contentEventId: "C:issue-1", effectiveVersion: "v1" });
  env.book.openQuestion({
    incidentId: "q.skip.C", eventId: "lulu.q3", targetId: "C", purpose: "opening",
    action: "skip", yesMeaning: "keep", noMeaning: "apply", contentKey: "C:issue-1",
  });
  answer = env.book.answerQuestion({
    incidentId: "q.skip.C", targetId: "C", purpose: "opening", choice: "no",
    ownerEventId: "m-bye2", quote: "别了", ownerText: "别了", contentKey: "C:issue-1", now: env.clock.at,
  });
  assert.equal(answer.result, "applied");
  assert.equal(env.book.evaluate({ target: "C", purpose: "opening", contentKey: "C:issue-1", now: env.clock.at }).reason, "skipped_once");
  assert.equal(env.book.evaluate({ target: "C", purpose: "opening", contentKey: "C:issue-2", now: env.clock.at }).allowed, true);
  assert.equal(env.book.restrictions().length, 1, "only A has a long-term stop");

  // "好" after "还要看这次吗" keeps it; holding/release does not grant a new right.
  env.book.registerContent({ target: "D", purpose: "opening", contentKey: "D:issue-1", effectiveVersion: "v1" });
  env.book.openQuestion({
    incidentId: "q.skip.D", eventId: "lulu.q4", targetId: "D", purpose: "opening",
    action: "skip", yesMeaning: "keep", noMeaning: "apply", contentKey: "D:issue-1",
  });
  answer = env.book.answerQuestion({
    incidentId: "q.skip.D", targetId: "D", purpose: "opening", choice: "yes",
    ownerEventId: "m-good2", quote: "好", ownerText: "好", contentKey: "D:issue-1", now: env.clock.at,
  });
  assert.equal(answer.result, "applied");
  assert.equal(env.book.evaluate({ target: "D", purpose: "opening", contentKey: "D:issue-1", now: env.clock.at }).allowed, true);
  assert.equal(env.open("D", "research").allowed, false);

  // Invalid / expired buttons and missing quotes never change permissions.
  env.seed("E", "opening");
  env.book.registerContent({ target: "E", purpose: "opening", contentKey: "E:issue-1", effectiveVersion: "v1" });
  env.book.openQuestion({
    incidentId: "q.skip.E", eventId: "lulu.q5", targetId: "E", purpose: "opening",
    action: "skip", yesMeaning: "keep", noMeaning: "apply", contentKey: "E:issue-1",
    expiresAt: env.clock.at + 1_000,
  });
  answer = env.book.answerQuestion({
    incidentId: "q.skip.E", targetId: "E", purpose: "opening", choice: "invalid",
    ownerEventId: "m-invalid", quote: "别了", ownerText: "别了", now: env.clock.at,
  });
  assert.equal(answer.result, "denied");
  assert.equal(answer.reason, "invalid_choice");
  answer = env.book.answerQuestion({
    incidentId: "q.skip.E", targetId: "E", purpose: "opening", choice: "no",
    ownerEventId: "m-missing", quote: "毫无关系", ownerText: "别了", now: env.clock.at,
  });
  assert.equal(answer.result, "invalid");
  assert.equal(answer.reason, "quote_not_owner_literal");
  env.clock.at += 2_000;
  answer = env.book.answerQuestion({
    incidentId: "q.skip.E", targetId: "E", purpose: "opening", choice: "no",
    ownerEventId: "m-expired", quote: "别了", ownerText: "别了", contentKey: "E:issue-1", now: env.clock.at,
  });
  assert.equal(answer.result, "denied");
  assert.equal(answer.reason, "question_expired");
  assert.equal(env.book.questions().find((q) => q.incidentId === "q.skip.E")?.state, "expired");
  assert.equal(env.book.evaluate({ target: "E", purpose: "opening", contentKey: "E:issue-1", now: env.clock.at }).reason,
    "hold:clarification_pending");
  assert.equal(env.book.evaluate({ target: "E", purpose: "opening", contentKey: "E:issue-2", now: env.clock.at }).allowed, true);

  // Without any open question the same short words have no effect.
  answer = env.book.answerQuestion({
    questionId: "missing-question", incidentId: "missing", targetId: "A", purpose: "opening", choice: "yes",
    ownerEventId: "m-unrelated", quote: "好", ownerText: "好", now: env.clock.at,
  });
  assert.equal(answer.result, "invalid");
  assert.equal(answer.reason, "no_open_question");
});

test("IR-05.b: ambiguous m11 holds only A; B/C and an explicit reminder continue and no timeout releases A", (t) => {
  const env = setup(t);
  env.seed("A", "opening");
  env.seed("B", "opening");
  env.seed("C", "opening");
  env.book.registerContent({ target: "B", purpose: "opening", contentKey: "B:issue-1", effectiveVersion: "v1" });
  env.book.registerContent({ target: "C", purpose: "opening", contentKey: "C:issue-1", effectiveVersion: "v1" });
  const reminders = [{ id: "R", dueAt: env.clock.at + 5 * MINUTE, done: false }];
  const tick = () => {
    for (const reminder of reminders) if (!reminder.done && env.clock.at >= reminder.dueAt) reminder.done = true;
  };
  const result = env.observe("m11", "别了", [], {
    unresolved: [{ targets: ["A"], purpose: "opening", quote: "别了", reason: "direction" }],
  });
  assert.equal(result.outcome, "applied");
  assert.equal(result.results[0]!.result, "held");
  assert.equal(env.book.evaluate({ target: "A", purpose: "opening", contentKey: "A:issue-1", now: env.clock.at }).reason,
    "hold:unresolved:direction");
  assert.equal(env.book.evaluate({ target: "B", purpose: "opening", contentKey: "B:issue-1", now: env.clock.at }).allowed, true);
  assert.equal(env.book.evaluate({ target: "C", purpose: "opening", contentKey: "C:issue-1", now: env.clock.at }).allowed, true);
  assert.equal(env.book.restrictions().length, 0, "ambiguity is a local hold, not a global wait or a stop");
  env.clock.at += 5 * MINUTE;
  tick();
  assert.equal(reminders[0]!.done, true);
  assert.equal(env.book.status().activeHolds.length, 1);

  // New direct replies still work and do not clear the hold.
  const reply = env.observe("m12", "今天问个问题", []);
  assert.equal(reply.outcome, "applied");
  assert.equal(env.book.evaluate({ target: "B", purpose: "opening", contentKey: "B:issue-1", now: env.clock.at }).allowed, true);

  // Advance 30 days and restart: no fixed wait releases A.
  env.clock.at += 30 * DAY;
  env.store.close();
  const reopened = LayerStore.open({
    file: env.file, scopeRef: env.store.scopeRef, bindingEpoch: env.store.bindingEpoch, now: env.now,
  });
  t.after(() => { try { reopened.close(); } catch { /* closed */ } });
  const restarted = new ControlBook(reopened, { now: env.now });
  assert.equal(restarted.evaluate({ target: "A", purpose: "opening", contentKey: "A:issue-1", now: env.clock.at }).reason,
    "hold:unresolved:direction");
  assert.equal(restarted.evaluate({ target: "B", purpose: "opening", contentKey: "B:issue-1", now: env.clock.at }).allowed, true);
  assert.equal(restarted.evaluate({ target: "C", purpose: "opening", contentKey: "C:issue-1", now: env.clock.at }).allowed, true);
  assert.equal(restarted.status().activeHolds.length, 1);
});

test("IR-05.c: timeout/context loss stay unverified while explicit 'not this issue' ends only the current content", (t) => {
  // 1) observation timeout: unverified protection, unrelated replies cannot clear it.
  const env = setup(t);
  env.seed("A", "opening");
  const text = "别了";
  const reg = env.store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: "m11", contentFingerprint: sha(text), receivedAt: env.clock.at,
  });
  assert.ok(reg.event);
  let changed = env.store.setInboundStatus(reg.event.id, reg.event.revision, "unverified", "observation_failed");
  assert.equal(changed.outcome, "applied");
  assert.equal(env.open("A", "opening").reason, "unverified_input_pending");
  const unrelated = env.store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: "m12", contentFingerprint: sha("无关回复"), receivedAt: env.clock.at,
  });
  assert.ok(unrelated.event);
  assert.equal(env.open("A", "opening").reason, "unverified_input_pending");
  // A wrong "original" cannot be accepted.
  let repair = env.book.repairTrustedOriginal({
    eventId: reg.event.id, text: "别的文字", source: "host_transcript",
  });
  assert.equal(repair.result, "denied");
  assert.equal(repair.reason, "original_fingerprint_mismatch");
  assert.equal(env.open("A", "opening").reason, "unverified_input_pending");
  // Only the matching trusted original returns it to ordered processing.
  repair = env.book.repairTrustedOriginal({
    eventId: reg.event.id, text, source: "host_transcript",
  });
  assert.equal(repair.result, "applied");
  assert.equal(env.open("A", "opening").reason, "pending_input", "still not allowed until the observation completes");
  const committed = env.store.commitObservation({ incidentId: "repair.observe", inboundIds: [reg.event.id] });
  assert.equal(committed.outcome, "applied");
  const other = env.store.inboundEvents().find((event) => event.id === unrelated.event!.id)!;
  const committedOther = env.store.commitObservation({ incidentId: "repair.observe.other", inboundIds: [other.id] });
  assert.equal(committedOther.outcome, "applied");
  assert.equal(env.open("A", "opening").allowed, true);

  // 2) lost context that cannot exclude a global withdrawal: global-risk hold.
  const env2 = setup(t);
  env2.seed("A", "opening");
  env2.seed("A", "research");
  const lost = env2.store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: "m11", contentFingerprint: sha("以后全停"), receivedAt: env2.clock.at,
  });
  assert.ok(lost.event);
  env2.store.setInboundStatus(lost.event.id, lost.event.revision, "unverified", "context_lost");
  env2.store.putHold({ incidentId: "ctx.lost", targetId: "*", purpose: "all", reason: "context_lost" });
  assert.equal(env2.book.evaluate({ target: "A", purpose: "opening", now: env2.clock.at }).reason, "unverified_input_pending");
  assert.equal(env2.book.evaluate({ target: "A", purpose: "research", now: env2.clock.at }).reason, "unverified_input_pending");
  // Unrelated replies and an explicit hold release without shown scope cannot clear it.
  env2.store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: "m12", contentFingerprint: sha("无关回复"), receivedAt: env2.clock.at,
  });
  const unrelated2 = env2.store.inboundEvents().find((event) => event.sourceMessageId === "m12")!;
  let release = env2.book.releaseHold({
    incidentId: "ctx.lost", targetId: "*", purpose: "all", ownerEventId: "m12", quote: "无关回复",
    ownerText: "无关回复", scopeShown: false, now: env2.clock.at,
  });
  assert.equal(release.result, "denied");
  assert.equal(release.reason, "scope_not_shown");
  let lostRepair = env2.book.resolveLostOriginal({
    eventId: lost.event.id, ownerEventId: "m12", quote: "无关回复", ownerText: "无关回复", scopeShown: false,
    now: env2.clock.at,
  });
  assert.equal(lostRepair.result, "denied");
  assert.equal(lostRepair.reason, "scope_not_shown");
  assert.equal(env2.book.status().activeHolds.some((hold) => hold.targetId === "*"), true);
  // After the scope is shown and a new explicit decision is made, old
  // authority is invalidated and a fresh grant is required.
  lostRepair = env2.book.resolveLostOriginal({
    eventId: lost.event.id, ownerEventId: "m-explicit",
    quote: "以后全停", ownerText: "以后全停，但可以研究摄影",
    scopeShown: true, now: env2.clock.at,
    decision: {
      target: "A", purpose: "research",
      evidence: { eventId: "m-explicit", quote: "可以研究摄影" },
      expiresAt: env2.clock.at + 45 * DAY,
    },
  });
  assert.equal(lostRepair.result, "applied");
  const committedUnrelated = env2.store.commitObservation({
    incidentId: "repair.observe.unrelated", inboundIds: [unrelated2.id],
  });
  assert.equal(committedUnrelated.outcome, "applied");
  assert.equal(env2.open("A", "opening").reason, "grant_revoked");
  assert.equal(env2.open("A", "research").allowed, true);
  assert.equal(env2.book.status().activeHolds.some((hold) => hold.targetId === "*"), false);

  // 3) explicit "not this issue" ends only that content instance.
  const env3 = setup(t);
  env3.seed("A", "opening");
  env3.seed("B", "opening");
  env3.book.registerContent({ target: "A", purpose: "opening", contentKey: "A:issue-1", effectiveVersion: "v1" });
  env3.store.createDraft({ contentEventId: "A:issue-1", effectiveVersion: "v1" });
  const skip = env3.observe("m11", "这期不用", [
    { kind: "skip_once", target: "A", purpose: "opening", quote: "这期不用" },
  ], { contentKey: "A:issue-1" });
  assert.equal(skip.results[0]!.result, "applied");
  assert.equal(env3.book.evaluate({ target: "A", purpose: "opening", contentKey: "A:issue-1", now: env3.clock.at }).reason, "skipped_once");
  assert.equal(env3.book.evaluate({ target: "A", purpose: "opening", contentKey: "A:issue-2", now: env3.clock.at }).allowed, true);
  assert.equal(env3.open("B", "opening").allowed, true);
  assert.equal(env3.book.restrictions().length, 0);
});

test("withdrawal, correction, aliases and repair keep scope explicit and reversible", (t) => {
  const env = setup(t);
  env.seed("A", "opening");
  env.seed("A2", "opening");
  env.seed("A", "research");
  let result = env.observe("m40", "继续关注摄影展", [
    { kind: "followup", target: "A", purpose: "opening", quote: "继续关注摄影展" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  env.book.addAlias("A", "A2", "alias");
  result = env.observe("m41", "以后别推 A 了", [
    { kind: "stop", target: "A", purpose: "opening", quote: "以后别推 A 了" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  assert.equal(env.open("A", "opening").allowed, false);
  assert.equal(env.open("A2", "opening").allowed, false, "an explicit alias cannot bypass the stop");
  assert.equal(env.book.evaluate({ target: "A2", purpose: "research", now: env.clock.at }).allowed, false,
    "aliases never propagate a grant");
  env.seed("B", "opening");
  assert.equal(env.open("B", "opening").allowed, true, "an unrelated topic is not narrowed into the stop");
  env.book.removeAlias("A", "A2");
  assert.equal(env.open("A2", "opening").allowed, true, "the alias mapping is reversible and does not erase A2's own grant");

  // Correct replaces the target, revokes old authority and keeps stops scoped.
  const env2 = setup(t);
  env2.seed("Old", "opening");
  const pauseUntil = env2.clock.at + 2 * DAY;
  result = env2.observe("m42", "先暂停旧项", [
    { kind: "pause", target: "Old", purpose: "opening", quote: "先暂停旧项", until: pauseUntil },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  result = env2.observe("m43", "改成关注新项", [
    { kind: "correct", target: "New", purpose: "opening", quote: "改成关注新项", previous: "Old" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  assert.equal(env2.book.grants().some((grant) => grant.targetId === "Old" && grant.state === "active"), false);
  assert.equal(env2.book.grants().some((grant) => grant.targetId === "New" && grant.state === "active"), true);
  assert.equal(env2.open("New", "opening").reason, "restricted:pause", "the old restriction follows the correction");
  // Resuming the corrected target lifts the inherited restriction while the
  // copied grant is still valid.
  result = env2.observe("m44", "继续", [
    { kind: "resume", target: "New", purpose: "opening", quote: "继续" },
  ]);
  assert.equal(result.results[0]!.result, "applied");
  assert.equal(env2.open("New", "opening").allowed, true);
});
