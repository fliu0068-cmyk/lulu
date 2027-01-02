import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
  ControlBook, InterestBook, recentInterestExperiences,
  type FeedbackProposalInput, type InterestProposalInput, type ObservationInterestResult,
} from "../index.ts";
import { newStore } from "./store-support.ts";

const DAY = 86_400_000;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function observe(env: ReturnType<typeof newStore>, book: InterestBook, input: {
  id: string; text: string; at?: number;
  interests?: readonly InterestProposalInput[]; feedback?: readonly FeedbackProposalInput[];
}): { eventId: string; result: ObservationInterestResult } {
  const at = input.at ?? env.clock.at;
  const registered = env.store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: input.id, contentFingerprint: sha(input.text), receivedAt: at,
  });
  assert.ok(registered.event && registered.outcome !== "invalid");
  let event = registered.event;
  if (event.status === "registered") event = env.store.setInboundStatus(event.id, event.revision, "ready").event!;
  let result: ObservationInterestResult | undefined;
  const committed = env.store.commitObservation({
    incidentId: "incident." + input.id, inboundIds: [event.id],
    apply: (tx) => {
      result = book.ingest(tx, {
        incidentId: "incident." + input.id, eventId: event.id, text: input.text,
        interests: input.interests ?? [], feedback: input.feedback ?? [],
      });
    },
  });
  assert.equal(committed.outcome, "applied");
  return { eventId: event.id, result: result! };
}

function ownerTopic(book: InterestBook, label = "摄影"): string {
  return book.topics({ subject: "owner" }).find((row) => row.label === label)!.topicId;
}

test("PRB-04 W06: a cross-midnight supplement continues the same experience and does not add a promotion date", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  env.clock.at = Date.parse("2027-01-04T15:59:00Z"); // 23:59 Asia/Shanghai
  const first = observe(env, book, {
    id: "m-moon", text: "昨晚拍了月亮，为什么糊？",
    interests: [{ label: "摄影", signal: "practice", quote: "昨晚拍了月亮", experience: { mode: "new" } }],
  });
  const experienceId = first.result.interests[0]!.experienceId;
  assert.ok(experienceId);
  env.clock.at += 2 * 60_000; // 00:01 next local date
  const supplement = observe(env, book, {
    id: "m-params", text: "这就是昨天那张，我把参数也发你",
    interests: [{
      label: "摄影", signal: "mention", quote: "这就是昨天那张",
      experience: { mode: "continue", ref: experienceId },
    }],
  });
  assert.equal(supplement.result.interests[0]!.outcome, "applied");
  assert.equal(supplement.result.interests[0]!.experienceId, experienceId);
  const detail = book.interestDetail({ topicId: ownerTopic(book) })!;
  assert.equal(detail.state, "tentative");
  assert.equal(detail.supportCount, 1, "a continuation adds no independent date");
  assert.equal(detail.supportDates.length, 1);
  assert.equal(detail.supports.length, 2);
  assert.equal(detail.supports.every((row) => row.localDate === detail.supportDates[0]), true);
});

test("PRB-04 W06: same-image new practice promotes, while a parameter-only continuation does not", (t) => {
  const firstAt = Date.parse("2027-01-04T02:00:00Z"); // 10:00 Asia/Shanghai
  const newPractice = (() => {
    const env = newStore(t);
    const book = new InterestBook(env.store, { now: env.now });
    env.clock.at = firstAt;
    const first = observe(env, book, {
      id: "m-moon-new", text: "昨晚拍了月亮，为什么糊？",
      interests: [{ label: "摄影", signal: "practice", quote: "昨晚拍了月亮", experience: { mode: "new" } }],
    });
    assert.equal(first.result.interests[0]!.outcome, "applied");
    env.clock.at = firstAt + DAY;
    const second = observe(env, book, {
      id: "m-moon-practice", text: "还是那张月亮，今天专门练构图，陪我比较三种裁法",
      interests: [{
        label: "摄影", signal: "practice", quote: "今天专门练构图",
        experience: { mode: "new" },
      }],
    });
    assert.equal(second.result.interests[0]!.outcome, "applied");
    return book.interestDetail({ topicId: ownerTopic(book) })!;
  })();
  assert.equal(newPractice.state, "active");
  assert.equal(newPractice.supportCount, 2);
  assert.deepEqual(newPractice.supportDates, ["2027-01-04", "2027-01-05"]);

  const supplement = (() => {
    const env = newStore(t);
    const book = new InterestBook(env.store, { now: env.now });
    env.clock.at = firstAt;
    const first = observe(env, book, {
      id: "m-moon-again", text: "昨晚拍了月亮，为什么糊？",
      interests: [{ label: "摄影", signal: "practice", quote: "昨晚拍了月亮", experience: { mode: "new" } }],
    });
    const experienceId = first.result.interests[0]!.experienceId;
    assert.ok(experienceId);
    env.clock.at = firstAt + DAY;
    const second = observe(env, book, {
      id: "m-moon-supplement", text: "还是那张月亮，参数也发你",
      interests: [{
        label: "摄影", signal: "mention", quote: "还是那张月亮",
        experience: { mode: "continue", ref: experienceId },
      }],
    });
    assert.equal(second.result.interests[0]!.outcome, "applied");
    return book.interestDetail({ topicId: ownerTopic(book) })!;
  })();
  assert.equal(supplement.state, "tentative");
  assert.equal(supplement.supportCount, 1);
});

test("PRB-04 W06: one event can carry two distinct same-topic practices but only one local date", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const observed = observe(env, book, {
    id: "m-two-practices", text: "今早拍了鸟，晚上又架脚架拍星轨",
    interests: [
      { label: "摄影", signal: "practice", quote: "今早拍了鸟", experience: { mode: "new" } },
      { label: "摄影", signal: "practice", quote: "晚上又架脚架拍星轨", experience: { mode: "new" } },
    ],
  });
  assert.equal(observed.result.interests[0]!.outcome, "applied");
  assert.equal(observed.result.interests[1]!.outcome, "applied");
  assert.notEqual(observed.result.interests[0]!.experienceId, observed.result.interests[1]!.experienceId);
  const topicId = ownerTopic(book);
  const detail = book.interestDetail({ topicId })!;
  assert.equal(detail.supports.filter((row) => row.counted).length, 2);
  assert.equal(detail.state, "tentative");
  assert.equal(detail.supportCount, 1, "two same-day practices still give one promotion date");
  assert.equal(detail.supportRootIds.length, 1);
});

test("PRB-04 W06: quoted third-party interest stays a clue while the owner's own practice is a separate experience", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const observed = observe(env, book, {
    id: "m-friend-self", text: "我朋友喜欢观鸟，帮他挑个镜头。我自己这周又去拍鸟了。",
    interests: [
      { label: "摄影", signal: "mention", quote: "我朋友喜欢观鸟", experience: { mode: "new" } },
      { label: "摄影", signal: "practice", quote: "我自己这周又去拍鸟了", experience: { mode: "new" } },
    ],
  });
  assert.equal(observed.result.interests[0]!.attribution, "clue");
  assert.equal(observed.result.interests[0]!.counted, false);
  assert.equal(observed.result.interests[1]!.attribution, "owner");
  assert.equal(observed.result.interests[1]!.counted, true);
  const detail = book.interestDetail({ topicId: ownerTopic(book) })!;
  assert.equal(detail.supports.filter((row) => row.counted).length, 1);
  assert.equal(detail.state, "tentative");
  assert.equal(recentInterestExperiences(env.store).length, 1);
});

test("PRB-04 W06: an explicit correction can merge a mistaken experience back and split it out again", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  env.clock.at = Date.parse("2027-01-04T02:00:00Z");
  const first = observe(env, book, {
    id: "m-merge-a", text: "昨晚拍了月亮",
    interests: [{ label: "摄影", signal: "practice", quote: "昨晚拍了月亮", experience: { mode: "new" } }],
  });
  const a = first.result.interests[0]!.experienceId!;
  env.clock.at += DAY;
  const second = observe(env, book, {
    id: "m-merge-b", text: "今天又拿那张月亮练构图",
    interests: [{ label: "摄影", signal: "practice", quote: "今天又拿那张月亮练构图", experience: { mode: "new" } }],
  });
  const b = second.result.interests[0]!.experienceId!;
  assert.notEqual(a, b);
  assert.equal(book.interestDetail({ topicId: ownerTopic(book) })!.state, "active");

  env.clock.at += DAY;
  const merged = observe(env, book, {
    id: "m-correct-merge", text: "其实昨天那张只是补参数，不是新练习",
    interests: [{
      label: "摄影", signal: "mention", quote: "其实昨天那张只是补参数",
      experience: { mode: "merge", ref: a, corrects: b },
    }],
  });
  assert.equal(merged.result.interests[0]!.outcome, "applied");
  assert.equal(merged.result.interests[0]!.reason, "experience_merged");
  let detail = book.interestDetail({ topicId: ownerTopic(book) })!;
  assert.equal(detail.state, "fading", "the corrected single date is below promotion; active decays to fading");
  assert.equal(detail.supportCount, 1);
  assert.equal(detail.supports.length, 2, "the correction itself does not add another practice");
  assert.ok(recentInterestExperiences(env.store).some((row) => row.experienceId === b && row.state === "merged"));

  env.clock.at += DAY;
  const split = observe(env, book, {
    id: "m-correct-split", text: "不对，昨天那次确实是另练构图",
    interests: [{
      label: "摄影", signal: "mention", quote: "不对，昨天那次确实是另练构图",
      experience: { mode: "split", ref: a, corrects: b },
    }],
  });
  assert.equal(split.result.interests[0]!.outcome, "applied");
  assert.equal(split.result.interests[0]!.reason, "experience_split");
  detail = book.interestDetail({ topicId: ownerTopic(book) })!;
  assert.equal(detail.state, "active");
  assert.equal(detail.supportCount, 2);
  assert.ok(recentInterestExperiences(env.store).some((row) => row.experienceId === b && row.state === "current"));
});

test("PRB-04 W06: unknown experience candidates stay conservative and forget invalidates the topic experiences", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const controls = new ControlBook(env.store, { now: env.now });
  const first = observe(env, book, {
    id: "m-forget-exp", text: "昨晚拍了月亮",
    interests: [{ label: "摄影", signal: "practice", quote: "昨晚拍了月亮", experience: { mode: "new" } }],
  });
  assert.equal(first.result.interests[0]!.outcome, "applied");
  const oldExperienceId = first.result.interests[0]!.experienceId;
  assert.ok(oldExperienceId);
  const unknown = observe(env, book, {
    id: "m-unknown-ref", text: "这就是昨天那张",
    interests: [{
      label: "摄影", signal: "mention", quote: "这就是昨天那张",
      experience: { mode: "continue", ref: "model-invented-id" },
    }],
  });
  assert.equal(unknown.result.interests[0]!.outcome, "held");
  assert.equal(unknown.result.interests[0]!.reason, "experience_ref_unknown");
  assert.equal(book.interestDetail({ topicId: ownerTopic(book) })!.supportCount, 1);

  const topicId = ownerTopic(book);
  const forgot = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m-forget-topic",
    contentFingerprint: sha("忘记摄影"), receivedAt: env.clock.at, text: "忘记摄影",
    incidentId: "incident.forget-topic", catalog: { targets: [{ id: topicId }], globalTargets: [], newSlots: [] },
    controls: [{ kind: "forget", target: topicId, purpose: "learning", quote: "忘记摄影" }],
  });
  assert.equal(forgot.results[0]!.result, "applied");
  assert.equal(book.interestDetail({ topicId }), undefined, "forgotten topic/state is no longer readable");
  assert.equal(book.contributions({ subject: "owner", topicId })[0]!.state, "invalid");
  assert.deepEqual(recentInterestExperiences(env.store, { subject: "owner" })
    .filter((row) => row.topicId === topicId), []);

  // A genuinely new explicit statement recreates the deterministic topic. The
  // old experience rows must stay invalid rather than resurfacing through the
  // recreated topic join.
  env.clock.at += 1_000;
  const relearned = observe(env, book, {
    id: "m-relearn-exp", text: "还是喜欢摄影。",
    interests: [{ label: "摄影", signal: "explicit", quote: "还是喜欢摄影。" }],
  });
  assert.equal(relearned.result.interests[0]!.outcome, "applied");
  const recreatedTopic = ownerTopic(book);
  assert.equal(recreatedTopic, topicId, "the deterministic topic id is recreated by the new statement");
  const oldExperience = env.store.db.prepare("SELECT state FROM interest_experience WHERE experience_id = ?")
    .get(oldExperienceId) as { state: string } | undefined;
  assert.equal(oldExperience?.state, "invalid", "the forgotten W06 experience row stays invalid");
  assert.equal(recentInterestExperiences(env.store, { subject: "owner" })
    .some((row) => row.experienceId === oldExperienceId), false, "old experience ids/dates never become visible again");
});
