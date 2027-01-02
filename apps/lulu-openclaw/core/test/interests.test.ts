import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  ControlBook, InterestBook, resetInterestSession,
  type FeedbackProposalInput, type InterestProposalInput, type ObservationInterestResult,
} from "../index.ts";
import { ensureBudget, reserve, settle, start, usage } from "../budget/index.ts";
import { newStore, startAt } from "./store-support.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

type Env = ReturnType<typeof newStore>;

interface ObserveInput {
  id: string;
  text: string;
  at?: number;
  interests?: readonly InterestProposalInput[];
  feedback?: readonly FeedbackProposalInput[];
}

function observe(env: Env, book: InterestBook, input: ObserveInput): {
  eventId: string; duplicate: boolean; result: ObservationInterestResult | null;
} {
  const at = input.at ?? env.clock.at;
  const registered = env.store.registerInbound({
    sourceNamespace: "pet", sourceMessageId: input.id, contentFingerprint: sha(input.text), receivedAt: at,
  });
  if (!registered.event || registered.outcome === "invalid") throw Error("test inbound registration failed");
  if (registered.outcome === "duplicate") {
    return { eventId: registered.event.id, duplicate: true, result: null };
  }
  let event = registered.event;
  if (event.status === "registered") {
    const ready = env.store.setInboundStatus(event.id, event.revision, "ready");
    if (!ready.event) throw Error("test inbound ready failed");
    event = ready.event;
  }
  let result: ObservationInterestResult | undefined;
  const committed = env.store.commitObservation({
    incidentId: "incident." + input.id,
    inboundIds: [event.id],
    apply: (tx) => {
      result = book.ingest(tx, {
        incidentId: "incident." + input.id, eventId: event.id, text: input.text,
        interests: input.interests ?? [], feedback: input.feedback ?? [],
      });
    },
  });
  assert.equal(committed.outcome, "applied");
  return { eventId: event.id, duplicate: false, result: result! };
}

function ownerTopic(book: InterestBook, label: string): string {
  const topic = book.topics({ subject: "owner" }).find((item) => item.label === label);
  assert.ok(topic, "expected owner topic " + label);
  return topic.topicId;
}

test("IR-02.a: third-party quotes and assistant restatements stay clues; practice adds one owner root; Lulu stays separate", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });

  const friend = observe(env, book, {
    id: "m-friend", text: "我朋友最近迷上摄影",
    interests: [{ label: "摄影", signal: "mention", quote: "我朋友最近迷上摄影" }],
  });
  assert.equal(friend.result!.interests[0]!.outcome, "applied");
  assert.equal(friend.result!.interests[0]!.counted, false);
  assert.equal(friend.result!.interests[0]!.attribution, "clue");
  assert.equal(book.currentInterests({ includeTentative: true }).length, 0);
  assert.equal(book.clues().length, 1);
  assert.equal(book.clues()[0]!.excerpt, "我朋友最近迷上摄影");

  const restatement = observe(env, book, {
    id: "m-assistant", text: "你刚才说我喜欢摄影",
    interests: [{ label: "摄影", signal: "mention", quote: "你刚才说我喜欢摄影" }],
  });
  assert.equal(restatement.result!.interests[0]!.outcome, "applied");
  assert.equal(restatement.result!.interests[0]!.attribution, "clue");
  assert.equal(book.currentInterests({ includeTentative: true }).length, 0);
  assert.equal(book.clues().length, 2, "the clue is kept for audit but is not an owner fact");

  const practice = observe(env, book, {
    id: "m-practice", text: "今天去拍日落了，我想认真学摄影",
    interests: [{ label: "摄影", signal: "practice", quote: "今天去拍日落了" }],
  });
  assert.equal(practice.result!.interests[0]!.outcome, "applied");
  assert.equal(practice.result!.interests[0]!.counted, true);
  assert.equal(practice.result!.interests[0]!.attribution, "owner");
  const topicId = ownerTopic(book, "摄影");
  let detail = book.interestDetail({ topicId })!;
  assert.equal(detail.state, "tentative");
  assert.equal(detail.supportCount, 1);
  assert.deepEqual(detail.supportRootIds, [practice.eventId]);
  assert.equal(detail.supports.length, 3, "two clue rows and one owner practice row are auditable");
  assert.equal(detail.supports.filter((item) => item.counted).length, 1);
  const ownerSupport = detail.supports.find((item) => item.counted)!;
  assert.equal(ownerSupport.excerpt, "今天去拍日落了");
  const evidenceBefore = ownerSupport.evidenceExpiresAt;

  // Repeated delivery of the same root is a duplicate, never extra support.
  const replay = observe(env, book, {
    id: "m-practice", text: "今天去拍日落了，我想认真学摄影",
    interests: [{ label: "摄影", signal: "practice", quote: "今天去拍日落了" }],
  });
  assert.equal(replay.duplicate, true);
  detail = book.interestDetail({ topicId })!;
  assert.equal(detail.supportCount, 1);
  assert.deepEqual(detail.supportRootIds, [practice.eventId]);
  assert.equal(detail.supportRootIds.length, 1);
  assert.equal(detail.supports.find((item) => item.counted)!.evidenceExpiresAt, evidenceBefore);

  // Lulu's own idea with the same label is another subject and grants nothing.
  const idea = book.recordOwnIdea({
    label: "摄影", origin: "lulu.curiosity", novelty: 0.8, support: ["idea-root-1"],
    expiresAt: env.clock.at + 10 * DAY,
  });
  assert.equal(idea.outcome, "applied");
  assert.equal(book.currentOwnIdeas({ now: env.clock.at }).length, 1);
  assert.equal(book.currentInterests({ subject: "lulu", includeTentative: true }).length, 1);
  assert.equal(book.currentInterests({ subject: "owner", includeTentative: true }).length, 1);
  const luluTopic = book.currentInterests({ subject: "lulu", includeTentative: true })[0]!.topicId;
  assert.notEqual(luluTopic, topicId);
  const crossSubject = book.mergeSynonyms({ primaryTopicId: topicId, aliasTopicId: luluTopic });
  assert.equal(crossSubject.outcome, "invalid");
  assert.equal(crossSubject.reason, "subject_mismatch");
  const controls = new ControlBook(env.store, { now: env.now });
  assert.equal(controls.evaluate({
    target: topicId, purpose: "research", now: env.clock.at,
  }).allowed, false, "an owner interest or Lulu idea never grants research");
  assert.equal(controls.grants().length, 0);
  env.clock.at = startAt + 11 * DAY;
  assert.equal(book.currentOwnIdeas({ now: env.clock.at }).length, 0, "expired own ideas are no longer returned");
  assert.equal(book.currentInterests({ subject: "lulu", includeTentative: true, now: env.clock.at }).length, 0);
});

test("IR-02.b: same-day questions are one experience; cross-day practice promotes; the trial window exits; explicit control remains", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const controls = new ControlBook(env.store, { now: env.now });
  const topicId = book.ensureTopic({ subject: "owner", label: "摄影" }).topic!.topicId;
  assert.equal(book.addRelation({
    fromTopicId: book.ensureTopic({ subject: "lulu", label: "摄影" }).topic!.topicId,
    toTopicId: topicId, kind: "sibling",
  }).outcome, "invalid", "relations never cross subjects");

  assert.equal(controls.grant({
    target: topicId, purpose: "opening",
    evidence: { eventId: "seed:photo", quote: "授权 摄影" },
    expiresAt: env.clock.at + 45 * DAY,
  }).result, "applied");
  const stop = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m-stop-photo", contentFingerprint: sha("以后别推摄影"),
    receivedAt: env.clock.at, text: "以后别推摄影", incidentId: "incident.stop-photo",
    controls: [{ kind: "stop", target: topicId, purpose: "opening", quote: "以后别推摄影" }],
  });
  assert.equal(stop.results[0]!.result, "applied");
  assert.equal(controls.evaluate({
    target: topicId, purpose: "opening", now: env.clock.at,
  }).reason, "restricted:stop");

  for (const [index, question] of [
    "摄影怎么入门？", "摄影要看什么书？", "摄影器材怎么选？", "摄影和构图有什么关系？",
  ].entries()) {
    const observed = observe(env, book, {
      id: "m-question-" + index, text: question,
      interests: [{ label: "摄影", signal: "question", quote: question }],
    });
    assert.equal(observed.result!.interests[0]!.outcome, "applied");
  }
  let detail = book.interestDetail({ topicId })!;
  assert.equal(detail.state, "tentative");
  assert.equal(detail.supportCount, 1, "same-day repeated questions are one experience");
  assert.equal(detail.supportDates.length, 1);
  assert.equal(detail.supportRootIds.length, 4, "all independent roots remain traceable");
  assert.equal(book.currentInterests({ includeTentative: true }).length, 1);
  assert.equal(book.currentInterests().length, 0, "a tentative question is not yet an active interest");

  env.clock.at += DAY;
  const practice = observe(env, book, {
    id: "m-next-day", text: "我又去拍照了，摄影真好玩",
    interests: [{ label: "摄影", signal: "practice", quote: "我又去拍照了" }],
  });
  assert.equal(practice.result!.interests[0]!.outcome, "applied");
  const sameDayMention = observe(env, book, {
    id: "m-next-day-2", text: "今天还在看摄影入门书",
    interests: [{ label: "摄影", signal: "mention", quote: "今天还在看摄影入门书" }],
  });
  assert.equal(sameDayMention.result!.interests[0]!.outcome, "applied");
  detail = book.interestDetail({ topicId })!;
  assert.equal(detail.state, "active", "two different dates with practice promote under the trial rule");
  assert.equal(detail.supportCount, 2, "the second same-day message does not add another experience");
  assert.deepEqual(detail.supportDates, ["2027-01-04", "2027-01-05"]);
  assert.equal(book.currentInterests().length, 1);

  // After both 30-day trial windows, weak contributions leave. Explicit control does not decay.
  env.clock.at = startAt + 31 * DAY + 1;
  const sweep = book.sweepExpired(env.clock.at);
  assert.ok(sweep.expiredContributions >= 5);
  detail = book.interestDetail({ topicId })!;
  assert.equal(detail.state, "archived");
  assert.equal(detail.supportCount, 0);
  assert.equal(book.currentInterests({ includeTentative: true, includeFading: true }).length, 0);
  assert.equal(controls.evaluate({
    target: topicId, purpose: "opening", now: env.clock.at,
  }).reason, "restricted:stop", "the explicit stop is independent of interest decay");
  assert.ok(controls.restrictions().some((row) => row.targetId === topicId && row.kind === "stop" && row.state === "active"));
});

test("P03.c: synonym merge is recall-only and reversible; stop A survives split; family relations never grant or stop", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const controls = new ControlBook(env.store, { now: env.now });
  const photo = book.ensureTopic({ subject: "owner", label: "摄影器材" }).topic!;
  const lens = book.ensureTopic({ subject: "owner", label: "镜头" }).topic!;

  assert.equal(controls.grant({
    target: photo.topicId, purpose: "opening",
    evidence: { eventId: "seed:photo-opening", quote: "授权 摄影器材" },
    expiresAt: env.clock.at + 45 * DAY,
  }).result, "applied");
  const merged = book.mergeSynonyms({ primaryTopicId: photo.topicId, aliasTopicId: lens.topicId });
  assert.equal(merged.outcome, "applied");
  assert.equal(controls.evaluate({
    target: lens.topicId, purpose: "opening", now: env.clock.at,
  }).allowed, false, "a synonym alias does not propagate a grant");
  assert.equal(controls.evaluate({
    target: lens.topicId, purpose: "opening", now: env.clock.at,
  }).reason, "grant_missing");
  assert.equal(controls.grants().find((row) => row.targetId === photo.topicId)?.state, "active");
  assert.ok(controls.aliases().some((row) => row.fromTarget === lens.topicId
    && row.toTarget === photo.topicId && row.state === "active"));

  const stop = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m-stop-photo", contentFingerprint: sha("以后别推摄影器材"),
    receivedAt: env.clock.at, text: "以后别推摄影器材", incidentId: "incident.stop-photo",
    controls: [{ kind: "stop", target: photo.topicId, purpose: "opening", quote: "以后别推摄影器材" }],
  });
  assert.equal(stop.results[0]!.result, "applied");
  assert.equal(controls.evaluate({
    target: photo.topicId, purpose: "opening", now: env.clock.at,
  }).reason, "restricted:stop");
  assert.equal(controls.evaluate({
    target: lens.topicId, purpose: "opening", now: env.clock.at,
  }).reason, "restricted:stop", "the merged alias cannot bypass A's stop");
  assert.deepEqual(book.recall({ topicId: lens.topicId })!.labels, ["摄影器材", "镜头"].sort((a, b) => a.localeCompare(b)));

  const split = book.splitSynonym({ fromTopicId: lens.topicId, toTopicId: photo.topicId });
  assert.equal(split.outcome, "applied");
  assert.ok(split.carriedRestrictions >= 1);
  assert.equal(split.relation!.state, "revoked");
  assert.equal(book.recall({ topicId: lens.topicId })!.labels.length, 1, "split removes recall adjacency");
  assert.equal(controls.evaluate({
    target: photo.topicId, purpose: "opening", now: env.clock.at,
  }).reason, "restricted:stop");
  assert.equal(controls.evaluate({
    target: lens.topicId, purpose: "opening", now: env.clock.at,
  }).reason, "restricted:stop", "the refusal scope issued during the merge stays with the alias after split");
  assert.ok(controls.restrictions().some((row) => row.targetId === lens.topicId
    && row.purpose === "opening" && row.kind === "stop" && row.state === "active"));
  assert.ok(book.relations({ subject: "owner", activeOnly: false }).some((row) => row.state === "revoked"
    && row.fromTopicId === lens.topicId && row.toTopicId === photo.topicId), "original mapping is preserved");
  assert.ok(controls.aliases().some((row) => row.fromTarget === lens.topicId
    && row.toTarget === photo.topicId && row.state === "revoked"), "W03 keeps the revoked mapping");

  // Parent/child/sibling relations are recall hints only.
  const parent = book.ensureTopic({ subject: "owner", label: "摄影" }).topic!;
  const child = book.ensureTopic({ subject: "owner", label: "人像摄影" }).topic!;
  const sibling = book.ensureTopic({ subject: "owner", label: "摄影史" }).topic!;
  assert.equal(book.addRelation({ fromTopicId: parent.topicId, toTopicId: child.topicId, kind: "child" }).outcome, "applied");
  assert.equal(book.addRelation({ fromTopicId: parent.topicId, toTopicId: sibling.topicId, kind: "sibling" }).outcome, "applied");
  assert.deepEqual(
    book.recall({ topicId: parent.topicId })!.labels,
    ["人像摄影", "摄影", "摄影史"].sort((a, b) => a.localeCompare(b)),
  );
  assert.equal(controls.grant({
    target: parent.topicId, purpose: "research",
    evidence: { eventId: "seed:parent-research", quote: "授权 摄影 研究" },
    expiresAt: env.clock.at + 45 * DAY,
  }).result, "applied");
  assert.equal(controls.evaluate({
    target: parent.topicId, purpose: "research", now: env.clock.at,
  }).allowed, true);
  assert.equal(controls.evaluate({
    target: child.topicId, purpose: "research", now: env.clock.at,
  }).allowed, false, "a parent research grant does not cover the child");
  assert.equal(controls.evaluate({
    target: sibling.topicId, purpose: "research", now: env.clock.at,
  }).allowed, false, "a parent research grant does not cover a sibling");
  assert.equal(controls.grant({
    target: child.topicId, purpose: "opening",
    evidence: { eventId: "seed:child-opening", quote: "授权 人像摄影 开口" },
    expiresAt: env.clock.at + 45 * DAY,
  }).result, "applied");
  const stopParent = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m-stop-parent", contentFingerprint: sha("以后别推摄影"),
    receivedAt: env.clock.at, text: "以后别推摄影", incidentId: "incident.stop-parent",
    controls: [{ kind: "stop", target: parent.topicId, purpose: "opening", quote: "以后别推摄影" }],
  });
  assert.equal(stopParent.results[0]!.result, "applied");
  assert.equal(controls.evaluate({
    target: parent.topicId, purpose: "opening", now: env.clock.at,
  }).reason, "restricted:stop");
  assert.equal(controls.evaluate({
    target: child.topicId, purpose: "opening", now: env.clock.at,
  }).allowed, true, "a family relation never auto-stops or auto-subscribes a child");
});

test("P04.a (E1): restart keeps valid state; reset keeps only confirmed learning and Lulu growth while controls, holds, skips and cost persist", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const controls = new ControlBook(env.store, { now: env.now });

  const confirmed = observe(env, book, {
    id: "m-confirmed", text: "我一直对摄影很感兴趣",
    interests: [{ label: "摄影", signal: "explicit", quote: "我一直对摄影很感兴趣" }],
  });
  assert.equal(confirmed.result!.interests[0]!.outcome, "applied");
  const photoTopic = ownerTopic(book, "摄影");
  assert.equal(book.interestDetail({ topicId: photoTopic })!.confirmed, true);
  assert.equal(book.interestDetail({ topicId: photoTopic })!.state, "active");
  const photoEvidenceExpiry = book.contributions({ subject: "owner", topicId: photoTopic })
    .find((row) => row.rootId === confirmed.eventId && row.purpose === "interest.observed")!.evidenceExpiresAt;

  observe(env, book, {
    id: "m-run", text: "我最近在了解跑步",
    interests: [{ label: "跑步", signal: "mention", quote: "我最近在了解跑步" }],
  });
  const runTopic = ownerTopic(book, "跑步");
  assert.equal(book.interestDetail({ topicId: runTopic })!.state, "tentative");

  observe(env, book, {
    id: "m-feedback", text: "我最近在学摄影。内容不错，讲得清楚，上午别发，别太频繁，信息准确",
    interests: [{ label: "摄影", signal: "practice", quote: "我最近在学摄影" }],
    feedback: [
      { target: "photo", axis: "content", value: "positive", quote: "内容不错" },
      { target: "photo", axis: "style", value: "positive", quote: "讲得清楚" },
      { target: "photo", axis: "timing", value: "negative", quote: "上午别发" },
      { target: "photo", axis: "frequency", value: "negative", quote: "别太频繁" },
      { target: "photo", axis: "accuracy", value: "positive", quote: "信息准确" },
    ],
  });
  assert.equal(book.feedbackSummary().length, 5);
  assert.deepEqual(
    book.feedbackSummary().map((row) => row.axis).sort(),
    ["accuracy", "content", "frequency", "style", "timing"],
  );
  assert.ok(book.feedbackSummary().every((row) => row.count === 1));
  const photoAfterFeedback = book.interestDetail({ topicId: photoTopic })!;
  assert.equal(photoAfterFeedback.supportCount, 1, "five feedback axes did not become five interest supports");
  assert.equal(photoAfterFeedback.confirmed, true);

  const growth = book.recordOwnIdea({
    label: "天文", origin: "lulu.curiosity", novelty: 0.9, support: ["growth-root"],
    expiresAt: env.clock.at + 20 * DAY,
  });
  assert.equal(growth.outcome, "applied");

  assert.equal(controls.grant({
    target: "天文", purpose: "opening",
    evidence: { eventId: "seed:astro", quote: "授权 天文 开口" },
    expiresAt: env.clock.at + 45 * DAY,
  }).result, "applied");
  const watch = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m-watch-run", contentFingerprint: sha("关注跑步消息"),
    receivedAt: env.clock.at, text: "关注跑步消息", incidentId: "incident.watch-run",
    controls: [{ kind: "watch", target: "跑步", purpose: "opening", quote: "关注跑步消息" }],
  });
  assert.equal(watch.results[0]!.result, "applied");
  const stop = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m-stop-photo", contentFingerprint: sha("以后别推摄影"),
    receivedAt: env.clock.at, text: "以后别推摄影", incidentId: "incident.stop-photo",
    controls: [{ kind: "stop", target: "摄影", purpose: "opening", quote: "以后别推摄影" }],
  });
  assert.equal(stop.results[0]!.result, "applied");
  assert.equal(env.store.putHold({
    incidentId: "hold-run", targetId: "跑步", purpose: "opening", reason: "unresolved:direction",
  }).outcome, "applied");
  const skip = controls.observe({
    sourceNamespace: "pet", sourceMessageId: "m-skip-run", contentFingerprint: sha("这期不用"),
    receivedAt: env.clock.at, text: "这期不用", incidentId: "incident.skip-run",
    controls: [{ kind: "skip_once", target: "跑步", purpose: "opening", quote: "这期不用" }],
    contentKey: "run-issue-1",
  });
  assert.equal(skip.results[0]!.result, "applied");

  const budgetBefore = env.store.transaction((tx) => {
    ensureBudget(tx, { timeZone: "Asia/Shanghai" });
    const reserved = reserve(tx, { jobId: "job-reset", stepId: "brain", meter: "research_model" });
    assert.equal(reserved.outcome, "applied");
    assert.ok(reserved.entry);
    assert.equal(start(tx, {
      jobId: "job-reset", stepId: "brain", meter: "research_model", claimEpoch: reserved.entry.claimEpoch,
    }).outcome, "applied");
    assert.equal(settle(tx, {
      jobId: "job-reset", stepId: "brain", meter: "research_model", claimEpoch: reserved.entry.claimEpoch,
      outcome: "accepted", provider: "synthetic", model: "synthetic",
      inputTokens: 1, outputTokens: 1, costUsd: "0",
    }).outcome, "applied");
    const measured = usage(tx);
    return {
      used: measured.byMeter.research_model.used,
      remaining: measured.byMeter.research_model.remaining,
    };
  });
  assert.equal(budgetBefore.used, 1);
  assert.equal(budgetBefore.remaining, 59);
  assert.equal(env.store.createDraft({ contentEventId: "photo-issue-1", effectiveVersion: "v1" }).outcome, "applied");

  // Same-binding restart: valid state, feedback and growth survive.
  const scope = env.store.scopeRef;
  const binding = env.store.bindingEpoch;
  env.store.close();
  const reopened = env.open({ create: false });
  t.after(() => { try { reopened.close(); } catch { /* already closed */ } });
  const firstBook = new InterestBook(reopened, { now: env.now });
  assert.deepEqual(firstBook.currentInterests({ includeTentative: true }).map((item) => item.label).sort(),
    ["摄影", "跑步"].sort((a, b) => a.localeCompare(b)));
  assert.equal(firstBook.feedbackSummary().length, 5);
  assert.equal(firstBook.currentOwnIdeas().length, 1);
  assert.ok(reopened.drafts().some((draft) => draft.state === "open"));
  const controlsFirst = new ControlBook(reopened, { now: env.now });
  assert.equal(controlsFirst.evaluate({
    target: "天文", purpose: "opening", now: env.clock.at,
  }).allowed, true, "a same-binding restart keeps a valid positive permission until reset");
  assert.equal(scope, reopened.scopeRef);
  assert.equal(binding, reopened.bindingEpoch);

  // Reset: only confirmed owner interests and Lulu growth remain readable.
  const reset = resetInterestSession(reopened, "s2");
  assert.equal(reset.outcome, "applied");
  assert.equal(reopened.state().sessionEpoch, "s2");
  const bookAfter = new InterestBook(reopened, { now: env.now });
  const controlsAfter = new ControlBook(reopened, { now: env.now });
  const live = bookAfter.currentInterests({ includeTentative: true, includeFading: true });
  assert.deepEqual(live.map((item) => item.label), ["摄影"]);
  assert.equal(live[0]!.confirmed, true);
  assert.equal(bookAfter.interestDetail({ topicId: runTopic })!.state, "archived");
  assert.equal(bookAfter.clues().length, 0);
  assert.equal(bookAfter.feedbackSummary().length, 0);
  assert.equal(bookAfter.currentOwnIdeas().length, 1);
  const resetRead = bookAfter.readPersonalization({ mode: "reset" });
  assert.deepEqual(resetRead.interests.map((item) => item.label), ["摄影"]);
  assert.deepEqual(resetRead.luluGrowth.map((item) => item.label), ["天文"]);
  assert.deepEqual(resetRead.feedback, []);
  assert.equal(resetRead.authority, null);
  assert.deepEqual(resetRead.categories, ["confirmed_interests", "lulu_growth"]);
  const newBinding = bookAfter.readPersonalization({ mode: "new_binding" });
  assert.deepEqual(newBinding.interests, []);
  assert.deepEqual(newBinding.luluGrowth, []);
  assert.deepEqual(newBinding.feedback, []);
  assert.equal(newBinding.authority, null);

  // Reset did not extend the confirmed excerpt or keep unconfirmed contributions.
  assert.equal(
    bookAfter.contributions({ subject: "owner", topicId: photoTopic })
      .find((row) => row.rootId === confirmed.eventId && row.purpose === "interest.observed")!.evidenceExpiresAt,
    photoEvidenceExpiry,
  );
  assert.ok(bookAfter.contributions({ subject: "owner", topicId: runTopic }).every((row) => row.state === "invalid"));
  assert.ok(reopened.drafts().every((draft) => draft.state === "invalidated"));

  // Forbidden/anti-repeat/unknown-risk controls and metering persist.
  assert.equal(controlsAfter.evaluate({
    target: "天文", purpose: "opening", now: env.clock.at,
  }).allowed, false, "the old positive action permission did not transfer");
  assert.equal(controlsAfter.grants().find((row) => row.targetId === "天文")?.state, "revoked");
  assert.equal(controlsAfter.evaluate({
    target: "摄影", purpose: "opening", now: env.clock.at,
  }).reason, "restricted:stop");
  assert.ok(controlsAfter.restrictions().some((row) => row.targetId === "摄影" && row.kind === "stop" && row.state === "active"));
  assert.ok(reopened.holds().some((hold) => hold.targetId === "跑步" && hold.state === "active"));
  assert.ok(controlsAfter.skips().some((row) => row.targetId === "跑步"
    && row.purpose === "opening" && row.contentKey === "run-issue-1" && row.state === "active"));
  assert.equal(controlsAfter.subscriptions().find((row) => row.targetId === "跑步")?.state, "stopped");
  assert.equal(controlsAfter.evaluate({
    target: "跑步", purpose: "opening", contentKey: "run-issue-1", now: env.clock.at,
  }).reason?.startsWith("hold:"), true);
  const budgetAfter = reopened.transaction((tx) => {
    const measured = usage(tx);
    return {
      used: measured.byMeter.research_model.used,
      remaining: measured.byMeter.research_model.remaining,
    };
  });
  assert.deepEqual(budgetAfter, budgetBefore, "session reset does not clear cost or restore quota");

  // New binding gets no personal material: a reset-mode read is empty.
  const otherEnv = newStore(t, { binding: "b2", scope: "scope-owner-b" });
  const otherBook = new InterestBook(otherEnv.store, { now: otherEnv.now });
  assert.deepEqual(otherBook.readPersonalization({ mode: "new_binding" }).interests, []);
  assert.deepEqual(otherBook.readPersonalization({ mode: "new_binding" }).luluGrowth, []);
});

test("P12.a (part 1): inferred excerpts deny at +7 days, never extend, and recompute/reset cannot renew them", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const observed = observe(env, book, {
    id: "m-inferred", text: "我最近在了解摄影",
    interests: [{ label: "摄影", signal: "mention", quote: "我最近在了解摄影" }],
  });
  assert.equal(observed.result!.interests[0]!.outcome, "applied");
  const topicId = ownerTopic(book, "摄影");
  const contribution = book.contributions({ subject: "owner", topicId })
    .find((row) => row.purpose === "interest.observed")!;
  const evidenceId = contribution.evidenceId!;
  const receivedAt = env.clock.at;
  assert.equal(contribution.evidenceExpiresAt, receivedAt + 7 * DAY);
  assert.equal(contribution.statExpiresAt, receivedAt + 30 * DAY);

  // -1 ms before the boundary: readable.
  assert.equal(book.readExcerpt({ evidenceId, now: receivedAt + 7 * DAY - 1 }).allowed, true);
  assert.equal(book.interestDetail({ topicId, now: receivedAt + 7 * DAY - 1 })!.supports[0]!.excerptAvailable, true);

  // Exactly at and after the boundary: immediate deny, even before a sweep.
  const atBoundary = book.readExcerpt({ evidenceId, now: receivedAt + 7 * DAY });
  assert.equal(atBoundary.allowed, false);
  assert.equal(atBoundary.reason, "expired");
  assert.equal(book.readExcerpt({ evidenceId, now: receivedAt + 7 * DAY + 1 }).allowed, false);
  const atDetail = book.interestDetail({ topicId, now: receivedAt + 7 * DAY })!;
  assert.equal(atDetail.supports[0]!.excerptAvailable, false);
  assert.equal(atDetail.supports[0]!.excerpt, null);
  assert.equal(atDetail.supports[0]!.excerptReason, "expired");

  // Replay, merge, recompute, query and the reset whitelist do not extend it.
  observe(env, book, {
    id: "m-inferred", text: "我最近在了解摄影",
    interests: [{ label: "摄影", signal: "mention", quote: "我最近在了解摄影" }],
  });
  const alias = book.ensureTopic({ subject: "owner", label: "摄影术" }).topic!;
  assert.equal(book.mergeSynonyms({ primaryTopicId: topicId, aliasTopicId: alias.topicId }).outcome, "applied");
  book.splitSynonym({ fromTopicId: alias.topicId, toTopicId: topicId });
  book.recalculate(receivedAt + 7 * DAY);
  book.currentInterests({ includeTentative: true, now: receivedAt + 7 * DAY });
  book.readPersonalization({ mode: "reset", now: receivedAt + 7 * DAY });
  assert.equal(book.contributions({ subject: "owner", topicId })
    .find((row) => row.purpose === "interest.observed")!.evidenceExpiresAt, receivedAt + 7 * DAY);

  env.clock.at = receivedAt + 7 * DAY;
  const sweep = book.sweepExpired(env.clock.at);
  assert.ok(sweep.expiredEvidence >= 1);
  assert.equal(env.store.evidence().find((row) => row.id === evidenceId)?.state, "expired");
  assert.equal(book.readExcerpt({ evidenceId, now: receivedAt + 7 * DAY + 1 }).allowed, false);
  // The non-text trial statistic survives until its 30-day window, then exits.
  assert.equal(book.currentInterests({ includeTentative: true, now: receivedAt + 7 * DAY }).length, 1);
  const late = book.sweepExpired(receivedAt + 30 * DAY);
  assert.ok(late.expiredContributions >= 1);
  assert.equal(book.currentInterests({ includeTentative: true, now: receivedAt + 30 * DAY }).length, 0);
});

test("P12.a (part 2): delegated excerpts end at delegation end or early revoke; a shared root keeps separate uses", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const observed = observe(env, book, {
    id: "m-shared", text: "我最近在了解摄影，也想认真研究这个话题",
    interests: [{ label: "摄影", signal: "mention", quote: "我最近在了解摄影" }],
  });
  const topicId = ownerTopic(book, "摄影");
  const inferred = book.contributions({ subject: "owner", topicId })
    .find((row) => row.purpose === "interest.observed")!;
  const receivedAt = env.clock.at;
  assert.equal(inferred.evidenceExpiresAt, receivedAt + 7 * DAY);
  const endAt = receivedAt + 10 * DAY;
  assert.equal(book.registerDelegation({ delegationId: "del-shared", endAt }).outcome, "applied");
  const delegated = book.recordDelegatedInterest({
    delegationId: "del-shared", eventId: observed.eventId, text: "我最近在了解摄影，也想认真研究这个话题",
    label: "摄影", signal: "mention", quote: "我最近在了解摄影",
  });
  assert.equal(delegated.outcome, "applied");
  const rows = book.contributions({ subject: "owner", topicId });
  assert.equal(rows.length, 2, "one root keeps one inferred and one delegated use");
  const inferredRow = rows.find((row) => row.purpose === "interest.observed")!;
  const delegatedRow = rows.find((row) => row.purpose === "interest.delegated")!;
  assert.equal(inferredRow.evidenceExpiresAt, receivedAt + 7 * DAY, "delegating never relabels or extends inferred evidence");
  assert.equal(delegatedRow.evidenceExpiresAt, endAt);
  assert.equal(delegatedRow.delegationId, "del-shared");
  assert.equal(book.interestDetail({ topicId, now: receivedAt + 1 })!.supportCount, 1,
    "the shared root is one independent experience, not two");

  // The same root cannot be relabelled to a longer delegation.
  assert.equal(book.registerDelegation({ delegationId: "del-shared", endAt: endAt + 20 * DAY }).outcome, "invalid");
  assert.equal(book.recordDelegatedInterest({
    delegationId: "missing", eventId: observed.eventId, text: "我最近在了解摄影，也想认真研究这个话题",
    label: "摄影", signal: "mention", quote: "我最近在了解摄影",
  }).outcome, "invalid");
  assert.equal(book.contributions({ subject: "owner", topicId })
    .find((row) => row.purpose === "interest.observed")!.evidenceExpiresAt, receivedAt + 7 * DAY);

  // Inferred use expires at 7 days; the delegated use is still readable until its own end.
  assert.equal(book.readExcerpt({ evidenceId: inferredRow.evidenceId!, now: endAt - 1 }).allowed, false);
  assert.equal(book.readExcerpt({ evidenceId: delegatedRow.evidenceId!, now: endAt - 1 }).allowed, true);
  const detail = book.interestDetail({ topicId, now: endAt - 1 })!;
  assert.equal(detail.supports.find((row) => row.purpose === "interest.observed")!.excerptAvailable, false);
  assert.equal(detail.supports.find((row) => row.purpose === "interest.delegated")!.excerptAvailable, true);

  // Normal delegation end: immediate deny and then the sweep ends the delegation.
  assert.equal(book.readExcerpt({ evidenceId: delegatedRow.evidenceId!, now: endAt }).allowed, false);
  assert.equal(book.readExcerpt({ evidenceId: delegatedRow.evidenceId!, now: endAt + 1 }).allowed, false);
  env.clock.at = endAt;
  const sweep = book.sweepExpired(env.clock.at);
  assert.ok(sweep.endedDelegations >= 1);
  assert.equal(book.delegations().find((row) => row.delegationId === "del-shared")?.state, "ended");
  assert.equal(env.store.evidence().find((row) => row.id === delegatedRow.evidenceId)?.state, "expired");

  // Early revocation shortens only its own delegated use.
  env.clock.at = receivedAt + 2 * DAY;
  const earlyObserved = observe(env, book, {
    id: "m-early", text: "我最近在了解摄影",
    interests: [{ label: "摄影", signal: "mention", quote: "我最近在了解摄影" }],
  });
  assert.equal(book.registerDelegation({ delegationId: "del-early", endAt: receivedAt + 20 * DAY }).outcome, "applied");
  const early = book.recordDelegatedInterest({
    delegationId: "del-early", eventId: earlyObserved.eventId, text: "我最近在了解摄影",
    label: "摄影", signal: "mention", quote: "我最近在了解摄影",
  });
  assert.equal(early.outcome, "applied");
  const earlyEvidence = early.evidenceId!;
  const earlyInferred = book.contributions({ subject: "owner", topicId })
    .filter((row) => row.rootId === earlyObserved.eventId && row.purpose === "interest.observed")[0]!;
  assert.equal(book.readExcerpt({ evidenceId: earlyEvidence, now: env.clock.at + 1 }).allowed, true);
  const revoked = book.revokeDelegation("del-early", env.clock.at + HOUR);
  assert.equal(revoked.outcome, "applied");
  assert.equal(revoked.revokedEvidence, 1);
  assert.equal(book.readExcerpt({ evidenceId: earlyEvidence, now: env.clock.at + HOUR + 1 }).allowed, false);
  assert.equal(book.contributions({ subject: "owner", topicId })
    .find((row) => row.evidenceId === earlyEvidence)?.state, "invalid");
  assert.equal(book.delegations().find((row) => row.delegationId === "del-early")?.state, "revoked");
  assert.equal(book.readExcerpt({ evidenceId: earlyInferred.evidenceId!, now: env.clock.at + HOUR + 1 }).allowed, true,
    "revoking a delegated use does not erase the independent inferred use");
});

test("feedback axes are counted once per root and never become interest support", (t) => {
  const env = newStore(t);
  const book = new InterestBook(env.store, { now: env.now });
  const observed = observe(env, book, {
    id: "m-feedback", text: "我最近在学摄影。内容不错，讲得清楚，上午别发，别太频繁，信息准确",
    interests: [{ label: "摄影", signal: "practice", quote: "我最近在学摄影" }],
    feedback: [
      { target: "photo", axis: "content", value: "positive", quote: "内容不错" },
      { target: "photo", axis: "style", value: "positive", quote: "讲得清楚" },
      { target: "photo", axis: "timing", value: "negative", quote: "上午别发" },
      { target: "photo", axis: "frequency", value: "negative", quote: "别太频繁" },
      { target: "photo", axis: "accuracy", value: "positive", quote: "信息准确" },
    ],
  });
  assert.equal(observed.result!.interests[0]!.outcome, "applied");
  assert.equal(observed.result!.feedback.length, 5);
  assert.ok(observed.result!.feedback.every((item) => item.outcome === "applied"));
  const topicId = ownerTopic(book, "摄影");
  assert.equal(book.interestDetail({ topicId })!.supportCount, 1);
  const summary = book.feedbackSummary({ target: "photo" });
  assert.equal(summary.length, 5);
  assert.equal(summary.find((row) => row.axis === "content")!.count, 1);
  assert.equal(summary.find((row) => row.axis === "timing")!.count, 1);
  assert.equal(summary.reduce((sum, row) => sum + row.count, 0), 5);
  assert.equal(book.interestDetail({ topicId })!.supports.length, 1, "feedback is not an interest contribution");
  assert.equal(book.clues().length, 0);
});

test("W02 observer integration: verified interest and feedback ingest in the same B transaction exactly once", async (t) => {
  interface ObserverLike {
    admit(input: { source: "pet"; sessionId: string; runId: string; messageId: string; text: string }): void;
    complete(runId: string, anchor: { sessionId: string; entryId: string }): void;
    snapshot(): { scopeRef: string; bindingEpoch: string; counts: { applied: number } };
    shutdown(): void;
  }
  type ObserverCtor = new (config: unknown, host: unknown, options: unknown) => ObserverLike;
  let Observer: ObserverCtor;
  try {
    const module = await import("../../src/observation/controller.ts") as { Layer10Observer: ObserverCtor };
    Observer = module.Layer10Observer;
  } catch {
    t.skip("lulu-openclaw runtime dependencies are not installed in this environment");
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), "lulu-interests-observer-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "layer10.db");
  const clock = { at: startAt };
  const jobs = new Map<string, { job: { run: () => void | Promise<void> }; dueAt: number }>();
  const host = {
    directory, now: () => clock.at, signal: new AbortController().signal, log: () => undefined,
    schedule: (job: { id: string; delayMs?: number; atMs?: number; run: () => void | Promise<void> }) => {
      const delay = job.delayMs ?? Math.max(0, (job.atMs ?? clock.at) - clock.at);
      jobs.set(job.id, { job, dueAt: clock.at + delay });
    },
    model: async (prompt: string) => {
      const request = JSON.parse(prompt.split("\n").at(-1)!) as { events: { event: string; text: string }[] };
      return {
        format: "observation.v1",
        items: request.events.map((event) => ({
          event: event.event, controls: [],
          interests: [{ label: "摄影", signal: "practice", quote: "我最近在学摄影" }],
          feedback: [{ target: "photo", axis: "content", value: "positive", quote: "我最近在学摄影" }],
          amends: [], unresolved: [],
        })),
      };
    },
  };
  async function runDue() {
    for (let guard = 0; guard < 30; guard++) {
      let next: [string, { job: { run: () => void | Promise<void> }; dueAt: number }] | undefined;
      for (const entry of jobs) {
        if (entry[1].dueAt > clock.at) continue;
        if (!next || entry[1].dueAt < next[1].dueAt) next = entry;
      }
      if (!next) return;
      jobs.delete(next[0]);
      await next[1].job.run();
    }
    throw Error("observer jobs did not settle");
  }
  const config = { ownerId: "owner-jia", deviceId: "pet-device", sessionKey: "agent:main:main" };
  const options = {
    file, create: true,
    catalog: { targets: [{ id: "photo", label: "摄影" }], globalTargets: [], newSlots: [] },
  };
  const observer = new Observer(config, host, options);
  observer.admit({
    source: "pet", sessionId: "session", runId: "run-1", messageId: "m1", text: "我最近在学摄影",
  });
  observer.complete("run-1", { sessionId: "session", entryId: "entry-1" });
  clock.at += 1_600;
  await runDue();
  const snapshot = observer.snapshot();
  assert.equal(snapshot.counts.applied, 1);

  // Replaying the same source message id neither observes again nor adds support.
  observer.admit({
    source: "pet", sessionId: "session", runId: "run-2", messageId: "m1", text: "我最近在学摄影",
  });
  observer.complete("run-2", { sessionId: "session", entryId: "entry-2" });
  clock.at += 1_600;
  await runDue();
  assert.equal(observer.snapshot().counts.applied, 1);
  observer.shutdown();

  const readOnly = (await import("../store/store.ts")).LayerStore.open({
    file, scopeRef: snapshot.scopeRef, bindingEpoch: snapshot.bindingEpoch, readOnly: true, now: () => clock.at,
  });
  t.after(() => { try { readOnly.close(); } catch { /* closed */ } });
  const book = new InterestBook(readOnly, { now: () => clock.at });
  const interests = book.currentInterests({ includeTentative: true });
  assert.equal(interests.length, 1);
  assert.equal(interests[0]!.label, "摄影");
  assert.equal(interests[0]!.state, "tentative");
  assert.equal(interests[0]!.supportCount, 1);
  assert.equal(interests[0]!.supportRootIds.length, 1);
  const feedback = book.feedbackSummary({ target: "photo" });
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0]!.axis, "content");
  assert.equal(feedback[0]!.value, "positive");
  assert.equal(feedback[0]!.count, 1);
  const evidence = readOnly.evidence();
  assert.equal(evidence.filter((row) => row.purpose === "observation.interest").length, 1);
  assert.equal(evidence.filter((row) => row.purpose === "interest.observed").length, 1);
  assert.equal(evidence.filter((row) => row.purpose === "observation.feedback").length, 1);
  assert.equal(evidence.filter((row) => row.purpose === "feedback.content").length, 1);
  assert.equal(book.contributions({ subject: "owner" }).length, 1);
});
