import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_MAX_BATCH_CHARS, ObservationFormatError, eligibilityAt, emptyCatalog, fitBatch, observationPromptV1,
  parseObservationV1,
  type ObservationCatalog,
} from "../src/observation/index.ts";

const EPOCH = Date.parse("2027-01-04T02:00:00.000Z");
const catalog: ObservationCatalog = {
  targets: [{ id: "watch_7", label: "摄影器材周报" }],
  globalTargets: ["global"],
  newSlots: ["slot_1"],
};
const event = {
  id: "e1", seq: 11, text: "以后别发器材周报了，我最近在学摄影", sessionEpoch: "sess", receivedAt: EPOCH,
};
const options = { expected: [event], catalog, earlierEvent: () => false };
const item = (overrides: Record<string, unknown> = {}) => ({
  event: "e1", controls: [], interests: [], feedback: [], amends: [], unresolved: [], ...overrides,
});
const valid = (overrides: Record<string, unknown> = {}) => ({ format: "observation.v1", items: [item(overrides)] });
const formatError = (reason: string) => (error: unknown) =>
  error instanceof ObservationFormatError && error.reason === reason;

test("observation.v1 accepts the joint control, interest, feedback, amend and unresolved shape", () => {
  const parsed = parseObservationV1(valid({
    controls: [{ kind: "stop", target: "watch_7", purpose: "opening", quote: "以后别发器材周报了" }],
    interests: [{ label: "摄影", signal: "practice", quote: "我最近在学摄影" }],
    feedback: [],
    amends: [],
    unresolved: [],
  }), options);
  assert.equal(parsed.format, "observation.v1");
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0]!.fatal, null);
  assert.deepEqual(parsed.items[0]!.controls, [
    { kind: "stop", target: "watch_7", purpose: "opening", quote: "以后别发器材周报了" },
  ]);
  assert.deepEqual(parsed.items[0]!.interests, [
    { label: "摄影", signal: "practice", quote: "我最近在学摄影" },
  ]);

  const feedback = parseObservationV1(valid({
    feedback: [{ target: "watch_7", axis: "timing", value: "negative", quote: "以后别发器材周报了" }],
    unresolved: [{ targets: [], purpose: "opening", quote: "以后别发器材周报了", reason: "scope" }],
  }), options);
  assert.equal(feedback.items[0]!.feedback.length, 1);
  assert.deepEqual(feedback.items[0]!.unresolved[0]!.targets, []);
});

test("observation.v1 interest experience links use only program-supplied candidates", () => {
  const candidates = [
    { id: "exp-a", label: "摄影", date: "2027-01-04", state: "current" as const, merged_into: null },
    { id: "exp-b", label: "摄影", date: "2027-01-05", state: "merged" as const, merged_into: "exp-a" },
  ];
  const withCandidates = { ...options, interestCandidates: candidates };
  const parsed = parseObservationV1(valid({
    interests: [
      { label: "摄影", signal: "practice", quote: "我最近在学摄影", experience: { mode: "new" } },
      { label: "摄影", signal: "mention", quote: "我最近在学摄影", experience: { mode: "continue", ref: "exp-a" } },
      { label: "摄影", signal: "mention", quote: "我最近在学摄影", experience: { mode: "merge", ref: "exp-a", corrects: "exp-b" } },
      { label: "摄影", signal: "mention", quote: "我最近在学摄影", experience: { mode: "split", ref: "exp-a", corrects: "exp-b" } },
    ],
  }), withCandidates);
  assert.deepEqual(parsed.items[0]!.interests.map((entry) => entry.experience), [
    { mode: "new" },
    { mode: "continue", ref: "exp-a" },
    { mode: "merge", ref: "exp-a", corrects: "exp-b" },
    { mode: "split", ref: "exp-a", corrects: "exp-b" },
  ]);

  const invented = parseObservationV1(valid({
    interests: [{ label: "摄影", signal: "mention", quote: "我最近在学摄影", experience: { mode: "continue", ref: "invented" } }],
  }), withCandidates);
  assert.equal(invented.items[0]!.interests.length, 0);
  assert.deepEqual(invented.items[0]!.dropped.map((entry) => entry.reason), ["unknown_interest_experience_ref"]);
  const badNew = parseObservationV1(valid({
    interests: [{ label: "摄影", signal: "practice", quote: "我最近在学摄影", experience: { mode: "new", ref: "exp-a" } }],
  }), withCandidates);
  assert.equal(badNew.items[0]!.interests.length, 0);
  assert.deepEqual(badNew.items[0]!.dropped.map((entry) => entry.reason), ["unexpected_interest_experience_ref"]);

  const prompt = observationPromptV1({
    events: [{ id: "e1", seq: 11, text: event.text }], priorEvents: [], catalog, now: EPOCH,
    interestCandidates: candidates,
  });
  const data = JSON.parse(prompt.split("\n").at(-1)!) as {
    interestCandidates: { id: string; label: string; state: string }[];
  };
  assert.deepEqual(data.interestCandidates.map((entry) => [entry.id, entry.label, entry.state]), [
    ["exp-a", "摄影", "current"], ["exp-b", "摄影", "merged"],
  ]);
});

test("observation.v1 rejects wrong outer shapes, unknown outer fields and legacy/uncertain payloads", () => {
  assert.throws(() => parseObservationV1({ changes: [] }, options), formatError("unknown_outer_field"));
  assert.throws(() => parseObservationV1({ ...valid(), uncertain: true }, options), formatError("unknown_outer_field"));
  assert.throws(() => parseObservationV1({ ...valid(), extra: 1 }, options), formatError("unknown_outer_field"));
  assert.throws(() => parseObservationV1({ ...valid(), format: "observation.v2" }, options), formatError("wrong_format"));
  assert.throws(() => parseObservationV1({ items: [item()] }, options), formatError("missing_outer_field"));
  assert.throws(() => parseObservationV1(null, options), formatError("outer_not_object"));
  assert.throws(() => parseObservationV1({ format: "observation.v1", items: "x" }, options), formatError("items_not_array"));
  assert.throws(() => parseObservationV1({ format: "observation.v1", items: [] }, options), formatError("missing_event_id"));
});

test("observation.v1 requires each event id exactly once and rejects missing, duplicate or unknown ids", () => {
  const second = { ...event, id: "e2", seq: 12, text: "第二句" };
  const both = { expected: [event, second], catalog, earlierEvent: () => false };
  const firstItem = item();
  const secondItem = item({ event: "e2" });
  assert.doesNotThrow(() => parseObservationV1({ format: "observation.v1", items: [firstItem, secondItem] }, both));
  assert.throws(() => parseObservationV1({ format: "observation.v1", items: [firstItem] }, both),
    formatError("missing_event_id"));
  assert.throws(() => parseObservationV1({ format: "observation.v1", items: [firstItem, firstItem] }, both),
    formatError("duplicate_event_id"));
  assert.throws(() => parseObservationV1({ format: "observation.v1", items: [firstItem, item({ event: "e9" })] }, both),
    formatError("unknown_event_id"));
  // items may arrive in any order, but must still cover the exact batch
  assert.doesNotThrow(() => parseObservationV1({ format: "observation.v1", items: [secondItem, firstItem] }, both));
});

test("observation.v1 requires all five arrays and enforces the size limits", () => {
  const missing = item();
  delete (missing as Record<string, unknown>).feedback;
  assert.throws(() => parseObservationV1({ format: "observation.v1", items: [missing] }, options),
    formatError("invalid_item_fields"));
  const nine = Array.from({ length: 9 }, () => ({ label: "摄影", signal: "explicit", quote: "我最近在学摄影" }));
  assert.throws(() => parseObservationV1(valid({ interests: nine }), options), formatError("too_many_interests"));
  const nineControls = Array.from({ length: 9 }, () => ({ kind: "stop", target: "watch_7", purpose: "opening", quote: "以后别发器材周报了" }));
  assert.throws(() => parseObservationV1(valid({ controls: nineControls }), options), formatError("too_many_controls"));
  assert.throws(() => parseObservationV1(valid({ unknown: [] }), options), formatError("invalid_item_fields"));
});

test("observation.v1 rejects any quote that is not a unique verbatim owner span", () => {
  const quote = "以后别发器材周报了";
  assert.throws(() => parseObservationV1(valid({ interests: [{ label: "摄影", signal: "explicit", quote: "助手说的" }] }), options),
    formatError("quote_invalid"));
  const repeated = { ...event, text: "别了别了" };
  assert.throws(() => parseObservationV1({ format: "observation.v1", items: [item({ interests: [{ label: "摄影", signal: "explicit", quote: "别了" }] })] },
    { ...options, expected: [repeated] }), formatError("quote_invalid"));
  const quoted = { ...event, text: "他说“以后别发了”，我没同意" };
  assert.throws(() => parseObservationV1({ format: "observation.v1", items: [item({ interests: [{ label: "摄影", signal: "explicit", quote: "以后别发了" }] })] },
    { ...options, expected: [quoted] }), formatError("quote_invalid"));
  const long = { ...event, text: "长".repeat(401) };
  assert.throws(() => parseObservationV1({ format: "observation.v1", items: [item({ interests: [{ label: "摄影", signal: "explicit", quote: long.text }] })] },
    { ...options, expected: [long] }), formatError("quote_invalid"));
  const missingQuote = { label: "摄影", signal: "explicit" };
  assert.throws(() => parseObservationV1(valid({ interests: [missingQuote] }), options), formatError("quote_invalid"));
  assert.equal(parseObservationV1(valid({ interests: [{ label: "摄影", signal: "explicit", quote }] }), options).items[0]!.fatal, null);
});

test("a damaged non-critical interest or feedback item is dropped, a damaged critical item holds the event", () => {
  const dropped = parseObservationV1(valid({
    controls: [{ kind: "stop", target: "watch_7", purpose: "opening", quote: "以后别发器材周报了" }],
    interests: [
      { label: "摄影", signal: "daily", quote: "我最近在学摄影" },
      { label: "摄影", signal: "practice", quote: "我最近在学摄影" },
    ],
    feedback: [{ target: "watch_7", axis: "style", value: "meh", quote: "以后别发器材周报了" }],
  }), options);
  assert.equal(dropped.items[0]!.fatal, null);
  assert.equal(dropped.items[0]!.controls.length, 1);
  assert.equal(dropped.items[0]!.interests.length, 1);
  assert.deepEqual(dropped.items[0]!.dropped.map((entry) => entry.reason),
    ["invalid_interest_signal", "invalid_feedback_value"]);

  const unknownControl = parseObservationV1(valid({
    controls: [{ kind: "stop", target: "watch_unknown", purpose: "opening", quote: "以后别发器材周报了" }],
  }), options);
  assert.match(unknownControl.items[0]!.fatal ?? "", /unknown_control_target/);

  const unknownFeedback = parseObservationV1(valid({
    feedback: [{ target: "watch_unknown", axis: "style", value: "positive", quote: "以后别发器材周报了" }],
  }), options);
  assert.equal(unknownFeedback.items[0]!.fatal, null);
  assert.equal(unknownFeedback.items[0]!.dropped[0]!.reason, "unknown_feedback_target");

  const badAmend = parseObservationV1(valid({
    amends: [{ prior_event: "e0", target: "watch_7", quote: "以后别发器材周报了" }],
  }), { ...options, earlierEvent: () => false });
  assert.match(badAmend.items[0]!.fatal ?? "", /prior_event_not_earlier/);

  const badUnresolved = parseObservationV1(valid({
    unresolved: [{ targets: ["watch_unknown"], purpose: "opening", quote: "以后别发器材周报了", reason: "scope" }],
  }), options);
  assert.match(badUnresolved.items[0]!.fatal ?? "", /unknown_unresolved_target/);
});

test("observation.v1 validates control fields strictly (targets, slots, purpose, until, previous)", () => {
  const quote = "以后别发器材周报了";
  const fatal = (controls: unknown[]) => parseObservationV1(valid({ controls }), options).items[0]!.fatal;
  assert.match(fatal([{ kind: "stop", target: "watch_7", purpose: "opening", quote }]) ?? "", /^$/);
  assert.equal(fatal([{ kind: "stop", target: "watch_7", purpose: "opening", quote }]), null);
  assert.match(fatal([{ kind: "stop", target: "watch_7", purpose: "marketing", quote }]) ?? "", /invalid_control_purpose/);
  assert.match(fatal([{ kind: "stop", target: "watch_7", purpose: "opening", quote, send: true }]) ?? "", /unknown_control_field/);
  assert.match(fatal([{ kind: "watch", target: "slot_1", purpose: "opening", quote, new_label: "摄影" }]) ?? "", /^$/);
  assert.equal(fatal([{ kind: "watch", target: "slot_1", purpose: "opening", quote, new_label: "摄影" }]), null);
  assert.match(fatal([{ kind: "watch", target: "slot_1", purpose: "opening", quote }]) ?? "", /new_label_required_for_slot/);
  assert.match(fatal([{ kind: "watch", target: "watch_7", purpose: "opening", quote, new_label: "摄影" }]) ?? "", /invalid_new_label/);
  assert.match(fatal([{ kind: "stop", target: "watch_7", purpose: "opening", quote, new_label: "摄影" }]) ?? "", /new_label_only_for_watch/);
  assert.match(fatal([{ kind: "correct", target: "watch_7", purpose: "opening", quote }]) ?? "", /invalid_previous_target/);
  assert.equal(fatal([{ kind: "correct", target: "watch_7", purpose: "opening", quote, previous: "watch_7" }]), null);
  assert.match(fatal([{ kind: "stop", target: "watch_7", purpose: "opening", quote, previous: "watch_7" }]) ?? "", /previous_only_for_correct/);
  assert.match(fatal([{ kind: "stop", target: "watch_7", purpose: "opening", quote, until: EPOCH - 1 }]) ?? "", /invalid_until/);
  assert.equal(fatal([{ kind: "pause", target: "watch_7", purpose: "opening", quote, until: EPOCH + 1000 }]), null);
  assert.match(fatal([{ kind: "stop", target: "global", purpose: "all", quote }]) ?? "", /^$/);
});

test("observation.v1 rejects assistant text as a quote through the owner-span rule", () => {
  // The quote must come from this event's verified owner text; quoting a
  // phrase the assistant supposedly said is simply not present in owner text.
  const bad = parseObservationV1;
  assert.throws(() => bad(valid({
    interests: [{ label: "摄影", signal: "explicit", quote: "assistant quote" }],
  }), options), formatError("quote_invalid"));
  const assistantText = "要关闭器材周报吗";
  assert.throws(() => bad({ format: "observation.v1", items: [item({
    controls: [{ kind: "stop", target: "watch_7", purpose: "opening", quote: assistantText }],
  })] }, { ...options, expected: [{ ...event, text: "别了" }] }), formatError("quote_invalid"));
});

test("the observation.v1 prompt is versioned separately from the legacy classifier", () => {
  const prompt = observationPromptV1({
    events: [{ id: "e1", seq: 11, text: event.text }],
    priorEvents: [{ id: "e0", seq: 10 }],
    catalog, now: EPOCH,
  });
  assert.ok(prompt.startsWith("LULU_JOINT_OBSERVE_V1"));
  assert.ok(!prompt.startsWith("LULU_OBSERVE\n"));
  const data = JSON.parse(prompt.split("\n").at(-1)!) as { format: string; events: { event: string }[] };
  assert.equal(data.format, "observation.v1");
  assert.deepEqual(data.events.map((entry) => entry.event), ["e1"]);
  assert.ok(prompt.includes("observation.v1"));
  assert.deepEqual(emptyCatalog(), { targets: [], globalTargets: [], newSlots: [] });
});

test("batch eligibility follows 1.5 s silence, 3 items and the 5 s cap; fitBatch never truncates text", () => {
  const t = EPOCH;
  assert.equal(eligibilityAt([{ updatedAt: t }]), t + 1_500);
  assert.equal(eligibilityAt([{ updatedAt: t }, { updatedAt: t + 1_400 }]), t + 2_900);
  assert.equal(eligibilityAt([{ updatedAt: t }, { updatedAt: t + 4_000 }]), t + 5_000);
  assert.equal(eligibilityAt([{ updatedAt: t }, { updatedAt: t + 400 }, { updatedAt: t + 800 }]), t + 800);
  assert.equal(eligibilityAt([{ updatedAt: t }, { updatedAt: t + 400, urgent: true }]), t + 400);
  assert.equal(eligibilityAt([{ updatedAt: t, urgent: true }, { updatedAt: t + 1_400 }]), t);

  assert.equal(fitBatch(["a".repeat(10), "b".repeat(10), "c".repeat(10)], 25), 2);
  assert.equal(fitBatch(["a".repeat(30), "b"], 20), 0);
  assert.equal(fitBatch(["a", "b", "c", "d"], DEFAULT_MAX_BATCH_CHARS), 3);
  assert.equal(fitBatch([], 20), 0);
});
