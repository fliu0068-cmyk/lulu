import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
  ControlBook,
  type ControlCatalog,
  type ControlProposalInput,
  type ControlPurpose,
} from "../index.ts";
import { newStore } from "./store-support.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function setup(t: TestContext) {
  const env = newStore(t);
  const book = new ControlBook(env.store, { now: env.now });
  const seed = (target: string, purpose: ControlPurpose, days = 45) => {
    const result = book.grant({
      target, purpose,
      evidence: { eventId: "seed:" + target + ":" + purpose, quote: "授权 " + target + " " + purpose },
      expiresAt: env.clock.at + days * DAY,
    });
    assert.equal(result.result, "applied", JSON.stringify(result));
    return result;
  };
  const observe = (
    id: string,
    text: string,
    controls: ControlProposalInput[],
    extra: {
      contentKey?: string;
      catalog?: ControlCatalog;
      unresolved?: { targets: string[]; purpose: ControlPurpose; quote: string; reason: string }[];
      question?: {
        action: "close" | "skip" | "clarify";
        yesMeaning?: "apply" | "keep" | "clarify";
        noMeaning?: "apply" | "keep" | "clarify";
        contentKey?: string;
        expiresAt?: number;
      };
      materialImpact?: boolean;
    } = {},
  ) => {
    return book.observe({
      sourceNamespace: "pet", sourceMessageId: id, contentFingerprint: sha(text),
      receivedAt: env.clock.at, text, incidentId: "incident." + id, controls,
      contentKey: extra.contentKey, catalog: extra.catalog, unresolved: extra.unresolved,
      question: extra.question, materialImpact: extra.materialImpact,
    });
  };
  return { ...env, book, seed, observe };
}

const catalog: ControlCatalog = {
  targets: [{ id: "A" }, { id: "B" }],
  globalTargets: ["global_all"],
  newSlots: [],
};

test("PRB-03 P1: global forget holds, keeps global restrictions/grants and still allows explicit targets", (t) => {
  const env = setup(t);
  env.seed("A", "all");
  env.seed("B", "opening");

  const paused = env.observe("g-pause", "全局暂停开口", [
    { kind: "pause", target: "global_all", purpose: "opening", quote: "全局暂停开口" },
  ], { catalog });
  assert.equal(paused.outcome, "applied");
  assert.equal(paused.results[0]!.result, "applied");
  assert.equal(env.book.evaluate({ target: "A", purpose: "opening", now: env.clock.at }).reason, "restricted:pause");
  assert.equal(env.book.evaluate({ target: "B", purpose: "opening", now: env.clock.at }).reason, "restricted:pause");
  assert.equal(env.book.evaluate({ target: "A", purpose: "research", now: env.clock.at }).allowed, true,
    "a global pause of opening does not suppress the independent research purpose");

  const grantsBefore = env.book.grants().map((row) => [row.targetId, row.purpose, row.state]);
  const restrictionsBefore = env.book.restrictions().map((row) => [row.targetId, row.purpose, row.kind, row.state]);
  const forgot = env.observe("g-forget", "忘记全局开口", [
    { kind: "forget", target: "global_all", purpose: "opening", quote: "忘记全局开口" },
  ], { catalog });
  assert.equal(forgot.outcome, "applied");
  assert.equal(forgot.results[0]!.result, "held");
  assert.equal(forgot.results[0]!.reason, "forget_global_requires_explicit_targets");
  assert.deepEqual(env.book.grants().map((row) => [row.targetId, row.purpose, row.state]), grantsBefore,
    "an unbounded forget does not bulk-delete named-target grants");
  assert.deepEqual(
    env.book.restrictions().map((row) => [row.targetId, row.purpose, row.kind, row.state]),
    restrictionsBefore,
    "the wildcard pause remains active",
  );
  assert.ok(env.book.restrictions().some((row) =>
    row.targetId === "*" && row.purpose === "opening" && row.kind === "pause" && row.state === "active"));
  let deniedA = env.book.evaluate({ target: "A", purpose: "opening", now: env.clock.at });
  let deniedB = env.book.evaluate({ target: "B", purpose: "opening", now: env.clock.at });
  assert.equal(deniedA.allowed, false);
  assert.equal(deniedB.allowed, false);
  assert.equal(deniedA.reason, "hold:forget_global_requires_explicit_targets");
  assert.equal(deniedB.reason, "hold:forget_global_requires_explicit_targets");
  assert.equal(env.book.evaluate({ target: "A", purpose: "research", now: env.clock.at }).allowed, true);

  env.store.close();
  const reopened = env.open({ create: false });
  try {
    const restarted = new ControlBook(reopened, { now: env.now });
    const replay = restarted.observe({
      sourceNamespace: "pet", sourceMessageId: "g-forget", contentFingerprint: sha("忘记全局开口"),
      receivedAt: env.clock.at, text: "忘记全局开口", incidentId: "incident.g-forget", catalog,
      controls: [{ kind: "forget", target: "global_all", purpose: "opening", quote: "忘记全局开口" }],
    });
    assert.equal(replay.outcome, "duplicate");
    assert.equal(replay.results.length, 0);
    assert.deepEqual(restarted.grants().map((row) => [row.targetId, row.purpose, row.state]), grantsBefore);
    assert.ok(restarted.restrictions().some((row) =>
      row.targetId === "*" && row.purpose === "opening" && row.state === "active"));
    assert.equal(restarted.evaluate({ target: "A", purpose: "opening", now: env.clock.at }).reason,
      "hold:forget_global_requires_explicit_targets");

    const specific = restarted.observe({
      sourceNamespace: "pet", sourceMessageId: "g-specific", contentFingerprint: sha("忘记 B 的开口"),
      receivedAt: env.clock.at, text: "忘记 B 的开口", incidentId: "incident.g-specific", catalog,
      controls: [{ kind: "forget", target: "B", purpose: "opening", quote: "忘记 B 的开口" }],
    });
    assert.equal(specific.results[0]!.result, "applied");
    assert.equal(restarted.grants().some((row) =>
      row.targetId === "B" && row.purpose === "opening" && row.state === "active"), false);
    assert.equal(restarted.grants().some((row) =>
      row.targetId === "A" && row.purpose === "all" && row.state === "active"), true,
      "an explicit forget does not erase another target's grant");
    assert.ok(restarted.restrictions().some((row) =>
      row.targetId === "*" && row.purpose === "opening" && row.kind === "pause" && row.state === "active"),
    "the existing global pause is not released by a target-specific forget");
    assert.equal(restarted.evaluate({ target: "A", purpose: "opening", now: env.clock.at }).allowed, false);
    assert.equal(restarted.evaluate({ target: "A", purpose: "research", now: env.clock.at }).allowed, true);
  } finally {
    reopened.close();
  }
});

test("PRB-03 P1: conflicting global proposals hold the wildcard scope, not the raw catalog id", (t) => {
  const env = setup(t);
  env.seed("A", "all");
  env.seed("B", "opening");

  const conflict = env.observe("g-conflict", "全球停推，继续关注", [
    { kind: "stop", target: "global_all", purpose: "opening", quote: "全球停推" },
    { kind: "resume", target: "global_all", purpose: "opening", quote: "继续关注" },
  ], { catalog });
  assert.equal(conflict.outcome, "applied");
  assert.equal(conflict.results.length, 2);
  assert.ok(conflict.results.every((row) => row.result === "held" &&
    row.reason === "conflicting_control_proposals"));
  assert.ok(conflict.results.every((row) => row.target === "*"));
  const holds = env.book.status().activeHolds.filter((row) => row.reason === "conflicting_control_proposals");
  assert.equal(holds.length, 1);
  assert.equal(holds[0]!.targetId, "*");
  assert.equal(holds[0]!.purpose, "opening");
  assert.equal(env.book.status().activeHolds.some((row) => row.targetId === "global_all"), false);

  assert.equal(env.book.evaluate({ target: "A", purpose: "opening", now: env.clock.at }).reason,
    "hold:conflicting_control_proposals");
  assert.equal(env.book.evaluate({ target: "B", purpose: "opening", now: env.clock.at }).reason,
    "hold:conflicting_control_proposals");
  assert.equal(env.book.evaluate({ target: "A", purpose: "research", now: env.clock.at }).allowed, true,
    "the conflict holds only the affected purpose");
  assert.equal(env.book.grants().filter((row) => row.state === "active").length, 2);

  env.store.close();
  const reopened = env.open({ create: false });
  try {
    const restarted = new ControlBook(reopened, { now: env.now });
    assert.equal(restarted.evaluate({ target: "A", purpose: "opening", now: env.clock.at }).reason,
      "hold:conflicting_control_proposals");
    assert.equal(restarted.evaluate({ target: "B", purpose: "opening", now: env.clock.at }).reason,
      "hold:conflicting_control_proposals");
    const replay = restarted.observe({
      sourceNamespace: "pet", sourceMessageId: "g-conflict", contentFingerprint: sha("全球停推，继续关注"),
      receivedAt: env.clock.at, text: "全球停推，继续关注", incidentId: "incident.g-conflict", catalog,
      controls: [
        { kind: "stop", target: "global_all", purpose: "opening", quote: "全球停推" },
        { kind: "resume", target: "global_all", purpose: "opening", quote: "继续关注" },
      ],
    });
    assert.equal(replay.outcome, "duplicate");
    assert.equal(restarted.evaluate({ target: "A", purpose: "opening", now: env.clock.at }).allowed, false);
  } finally {
    reopened.close();
  }
});

test("PRB-03 P2: whole-purpose and global pauses invalidate matching content and drafts at any expiry", (t) => {
  const env = setup(t);
  env.seed("A", "opening");
  env.seed("A", "research");
  env.book.registerContent({ target: "A", purpose: "opening", contentKey: "A:issue-1" });
  env.book.registerContent({ target: "A", purpose: "research", contentKey: "A:research-1" });
  env.store.createDraft({ contentEventId: "A:issue-1", effectiveVersion: "v1" });
  env.store.createDraft({ contentEventId: "A:research-1", effectiveVersion: "v1" });
  const untilAll = env.clock.at + HOUR;
  const pauseAll = env.observe("p-all", "全都暂停", [
    { kind: "pause", target: "A", purpose: "all", quote: "全都暂停", until: untilAll },
  ]);
  assert.equal(pauseAll.results[0]!.result, "applied");
  const allContent = env.book.content().filter((row) => row.targetId === "A");
  assert.deepEqual(allContent.map((row) => [row.purpose, row.state]),
    [["opening", "invalidated"], ["research", "invalidated"]]);
  assert.deepEqual(env.store.drafts().map((row) => row.state), ["invalidated", "invalidated"]);
  env.clock.at = untilAll + 1;
  assert.equal(env.book.evaluate({
    target: "A", purpose: "opening", contentKey: "A:issue-1", now: env.clock.at,
  }).reason, "content_invalidated");
  assert.equal(env.book.evaluate({
    target: "A", purpose: "research", contentKey: "A:research-1", now: env.clock.at,
  }).reason, "content_invalidated");

  const env2 = setup(t);
  env2.seed("B", "opening");
  env2.seed("B", "research");
  env2.book.registerContent({ target: "B", purpose: "opening", contentKey: "B:issue-1" });
  env2.book.registerContent({ target: "B", purpose: "research", contentKey: "B:research-1" });
  const untilGlobal = env2.clock.at + HOUR;
  const pauseGlobal = env2.observe("p-global", "全局暂停开口", [
    { kind: "pause", target: "global_all", purpose: "opening", quote: "全局暂停开口", until: untilGlobal },
  ], { catalog });
  assert.equal(pauseGlobal.results[0]!.result, "applied");
  assert.deepEqual(
    env2.book.content().filter((row) => row.targetId === "B").map((row) => [row.purpose, row.state]),
    [["opening", "invalidated"], ["research", "current"]],
    "a global pause of opening does not invalidate an unrelated research content purpose",
  );
  env2.clock.at = untilGlobal + 1;
  assert.equal(env2.book.evaluate({
    target: "B", purpose: "opening", contentKey: "B:issue-1", now: env2.clock.at,
  }).reason, "content_invalidated");
  assert.equal(env2.book.evaluate({
    target: "B", purpose: "research", contentKey: "B:research-1", now: env2.clock.at,
  }).allowed, true);
  env2.book.registerContent({ target: "B", purpose: "opening", contentKey: "B:issue-2" });
  assert.equal(env2.book.evaluate({
    target: "B", purpose: "opening", contentKey: "B:issue-2", now: env2.clock.at,
  }).allowed, true, "a fresh content instance is unaffected by the older instance's revocation");
});

test("PRB-03 P2: a re-mentioned ambiguity after question expiry reuses the stale row without a UNIQUE failure", (t) => {
  const env = setup(t);
  env.seed("A", "opening");
  const first = env.observe("m-exp-1", "别了", [], {
    unresolved: [{ targets: ["A"], purpose: "opening", quote: "别了", reason: "direction" }],
    question: { action: "clarify", expiresAt: env.clock.at + HOUR },
  });
  assert.equal(first.results[0]!.result, "held");
  let asked = env.book.requestClarification({
    incidentId: "incident.m-exp-1", targetId: "A", purpose: "opening", materialImpact: true,
  });
  assert.equal(asked.result, "applied");
  assert.equal(env.book.questions()[0]!.state, "asked");
  env.clock.at += 2 * HOUR;
  const expired = env.book.answerQuestion({
    questionId: env.book.questions()[0]!.id, choice: "yes", ownerEventId: "m-exp-answer",
    quote: "好", ownerText: "好", now: env.clock.at,
  });
  assert.equal(expired.result, "denied");
  assert.equal(expired.reason, "question_expired");
  assert.equal(env.book.questions()[0]!.state, "expired");

  const again = env.observe("m-exp-2", "还是别了", [], {
    unresolved: [{ targets: ["A"], purpose: "opening", quote: "还是别了", reason: "direction" }],
    question: { action: "clarify", expiresAt: env.clock.at + HOUR },
  });
  assert.equal(again.outcome, "applied");
  assert.equal(again.results[0]!.result, "held");
  assert.equal(env.book.questions().length, 1);
  assert.equal(env.book.questions()[0]!.state, "expired");
  assert.equal(env.book.status().activeHolds.filter((row) => row.targetId === "A" &&
    row.purpose === "opening").length, 1);

  asked = env.book.requestClarification({
    incidentId: "incident.m-exp-1", targetId: "A", purpose: "opening", materialImpact: true,
  });
  assert.equal(asked.result, "denied");
  assert.equal(asked.reason, "question_closed");
  assert.equal(env.book.questions().length, 1);
  assert.equal(env.book.questions()[0]!.state, "expired");
  assert.equal(env.book.evaluate({ target: "A", purpose: "opening", now: env.clock.at }).reason,
    "hold:unresolved:direction");
});

test("PRB-03 P2: lost-original repair of a later input is retryable and mutates nothing", (t) => {
  const env = setup(t);
  env.seed("A", "opening");
  env.seed("B", "research");
  const watched = env.observe("sub-b", "关注 B 研究", [
    { kind: "watch", target: "B", purpose: "research", quote: "关注 B 研究" },
  ]);
  assert.equal(watched.results[0]!.result, "applied");
  assert.equal(env.book.subscriptions()[0]!.state, "active");

  const first = env.store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: "m-lost-1", contentFingerprint: sha("第一条丢失"),
    receivedAt: env.clock.at,
  });
  const second = env.store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: "m-lost-2", contentFingerprint: sha("第二条丢失"),
    receivedAt: env.clock.at,
  });
  assert.ok(first.event && second.event);
  assert.equal(env.store.setInboundStatus(first.event.id, first.event.revision, "unverified", "context_lost").outcome,
    "applied");
  assert.equal(env.store.setInboundStatus(second.event.id, second.event.revision, "unverified", "context_lost").outcome,
    "applied");
  env.store.putHold({ incidentId: "ctx.lost", targetId: "*", purpose: "all", reason: "context_lost" });

  const grantsBefore = env.book.grants().map((row) => [row.targetId, row.purpose, row.state]);
  const subscriptionsBefore = env.book.subscriptions().map((row) => [row.targetId, row.purpose, row.kind, row.state]);
  const holdsBefore = env.book.status().activeHolds.map((row) => [row.incidentId, row.targetId, row.purpose, row.reason]);
  const laterRepair = {
    eventId: second.event.id, ownerEventId: "m-repair-2", quote: "新的决定，全部停止", ownerText: "新的决定，全部停止",
    scopeShown: true,
    decision: {
      target: "A", purpose: "research" as const,
      evidence: { eventId: "m-repair-2", quote: "新的决定，全部停止" },
      expiresAt: env.clock.at + 45 * DAY,
    },
  };
  let retry = env.book.resolveLostOriginal(laterRepair);
  assert.equal(retry.result, "stale");
  assert.equal(retry.reason, "earlier_unprocessed");
  assert.deepEqual(env.book.grants().map((row) => [row.targetId, row.purpose, row.state]), grantsBefore);
  assert.deepEqual(
    env.book.subscriptions().map((row) => [row.targetId, row.purpose, row.kind, row.state]),
    subscriptionsBefore,
  );
  assert.deepEqual(env.book.status().activeHolds.map((row) => [row.incidentId, row.targetId, row.purpose, row.reason]),
    holdsBefore);
  assert.equal(env.store.inboundEvents().find((row) => row.id === second.event!.id)!.status, "unverified",
    "the rejected later repair is still retryable");

  const firstRepair = env.book.resolveLostOriginal({
    eventId: first.event.id, ownerEventId: "m-repair-1", quote: "旧的丢失内容，全部停止",
    ownerText: "旧的丢失内容，全部停止", scopeShown: true, now: env.clock.at,
  });
  assert.equal(firstRepair.result, "applied");
  assert.equal(env.store.inboundEvents().find((row) => row.id === first.event!.id)!.status, "applied");
  retry = env.book.resolveLostOriginal(laterRepair);
  assert.equal(retry.result, "applied");
  assert.equal(env.store.inboundEvents().find((row) => row.id === second.event!.id)!.status, "applied");
  assert.equal(env.book.grants().some((row) =>
    row.targetId === "A" && row.purpose === "research" && row.state === "active"), true);
});

test("PRB-03 P2: skip clarification holds the shown content key and can be claimed", (t) => {
  const env = setup(t);
  env.seed("A", "opening");
  env.book.registerContent({ target: "A", purpose: "opening", contentKey: "A:issue-1" });
  const observed = env.observe("m-skip", "这期不用", [], {
    contentKey: "A:issue-1",
    unresolved: [{ targets: ["A"], purpose: "opening", quote: "这期不用", reason: "direction" }],
    question: { action: "skip", contentKey: "A:issue-1" },
  });
  assert.equal(observed.results[0]!.result, "held");
  assert.ok(env.book.status().activeHolds.some((row) =>
    row.targetId === "A:issue-1" && row.purpose === "opening"));
  assert.equal(env.book.status().activeHolds.some((row) => row.targetId === "A"), false);
  let asked = env.book.requestClarification({
    incidentId: "incident.m-skip", targetId: "A", purpose: "opening", materialImpact: true,
  });
  assert.equal(asked.result, "applied", JSON.stringify(asked));
  assert.equal(env.book.questions()[0]!.state, "asked");
  assert.equal(env.book.questions()[0]!.action, "skip");
  assert.equal(env.book.evaluate({
    target: "A", purpose: "opening", contentKey: "A:issue-1", now: env.clock.at,
  }).reason, "hold:unresolved:direction");
  asked = env.book.requestClarification({
    incidentId: "incident.m-skip", targetId: "A", purpose: "opening", materialImpact: true,
  });
  assert.equal(asked.result, "denied");
  assert.equal(asked.reason, "clarification_already_claimed");
});

test("PRB-03 P2: an expired timed restriction no longer stops a newly watched subscription", (t) => {
  const env = setup(t);
  env.seed("B", "research");
  const until = env.clock.at + HOUR;
  const pause = env.observe("sub-pause", "先暂停研究", [
    { kind: "pause", target: "B", purpose: "research", quote: "先暂停研究", until },
  ]);
  assert.equal(pause.results[0]!.result, "applied");
  const before = env.observe("sub-before", "关注 B 研究", [
    { kind: "watch", target: "B", purpose: "research", quote: "关注 B 研究" },
  ]);
  assert.equal(before.results[0]!.result, "applied");
  assert.equal(env.book.subscriptions()[0]!.state, "stopped");
  env.clock.at = until + 1;
  const after = env.observe("sub-after", "继续关注 B 研究", [
    { kind: "followup", target: "B", purpose: "research", quote: "继续关注 B 研究" },
  ]);
  assert.equal(after.results[0]!.result, "applied");
  assert.equal(env.book.subscriptions().length, 2);
  assert.equal(env.book.subscriptions().find((row) => row.kind === "followup")!.state, "active",
    "a restriction whose expires_at passed is not active for a new watch/followup");
  assert.equal(env.book.evaluate({ target: "B", purpose: "research", now: env.clock.at }).allowed, true);
});
