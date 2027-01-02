// E1: persistent guard store keeps attempt metadata only (no chat copy), and
// evaluateLatest compares W01/W10 string revisions + the host route reference.
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { HandoffGuard, evaluateLatest, type Attempt, type LatestState } from "../src/wechat/guard.ts";
import { SqliteAttemptStore } from "../src/wechat/attempt-store.ts";

const attempt: Attempt = {
  attemptId: "att-e",
  idempotencyKey: "lulu-opening:e",
  contentEventId: "ce:e",
  effectiveVersion: "v1",
  scopeRef: "lulu.scope.e",
  bindingEpoch: "b.e1",
  sessionId: "session-e",
  sessionEpoch: "s1",
  routeRevision: "rev-1",
  policyRevision: 0,
  authorizationRevision: JSON.stringify([1, ["granted"]]),
  inputSeq: 0,
  dayId: "2027-02-01",
  binding: { accountId: "fake-account", senderId: "owner-e@im.wechat", epoch: "b.e1" },
  route: {
    channel: "openclaw-weixin", to: "owner-e@im.wechat", accountId: "fake-account",
    revision: "rev-1", routeRef: "route-weixin-1",
  },
  content: "这是一段不应被持久化的旧正文",
  deliverRequested: true,
};

const latest: LatestState = {
  authorization: { permitted: true, revision: attempt.authorizationRevision },
  binding: { accountId: "fake-account", senderId: "owner-e@im.wechat", epoch: "b.e1" },
  route: {
    channel: "openclaw-weixin", to: "owner-e@im.wechat", accountId: "fake-account",
    revision: "rev-1", routeRef: "route-weixin-1",
  },
  session: { sessionId: "session-e", epoch: "s1" },
  pendingInput: { unverified: false, inputSeq: 0 },
  content: { eventId: "ce:e", version: "v1", withdrawn: false },
  policy: { revision: 0, muted: false, expiresAt: 1_000_000 },
  now: 5_000,
};

function table(db: DatabaseSync): void {
  db.exec(`CREATE TABLE publication_attempt_context (
    attempt_id TEXT PRIMARY KEY, guard_record_json TEXT, guard_state TEXT, guard_handoff TEXT,
    updated_at INTEGER, created_at INTEGER
  )`);
}

test("E1 SqliteAttemptStore persists the guard record across store instances without a content copy", () => {
  const db = new DatabaseSync(":memory:");
  table(db);
  db.prepare("INSERT INTO publication_attempt_context(attempt_id, created_at, updated_at) VALUES (?,?,?)")
    .run(attempt.attemptId, 1, 1);
  const first = new SqliteAttemptStore(db);
  const guard = new HandoffGuard({ store: first, loadLatest: async () => latest, now: () => 5_000 });
  guard.add(attempt);
  const stored = new SqliteAttemptStore(db).get(attempt.attemptId);
  assert.equal(stored?.attempt.attemptId, attempt.attemptId);
  assert.equal(stored?.attempt.idempotencyKey, attempt.idempotencyKey);
  assert.equal(stored?.attempt.bindingEpoch, "b.e1", "string W01 binding epoch is preserved");
  assert.equal(stored?.attempt.routeRevision, "rev-1");
  assert.equal(stored?.attempt.content, "", "the old chat text is never stored by the guard");
  const row = db.prepare("SELECT guard_record_json, guard_state, guard_handoff FROM publication_attempt_context WHERE attempt_id = ?")
    .get(attempt.attemptId) as Record<string, unknown>;
  assert.equal(String(row.guard_handoff), "not_handed");
  assert.equal(String(row.guard_state), "prepared");
  assert.equal(String(row.guard_record_json).includes("不应被持久化的旧正文"), false);
  const snapshot = first.snapshot();
  assert.deepEqual(JSON.parse(snapshot)[0].attempt.attemptId, attempt.attemptId);
  // Restoring into a fresh row reproduces the same record.
  db.prepare("DELETE FROM publication_attempt_context WHERE attempt_id = ?").run(attempt.attemptId);
  db.prepare("INSERT INTO publication_attempt_context(attempt_id, created_at, updated_at) VALUES (?,?,?)")
    .run(attempt.attemptId, 1, 1);
  first.restore(snapshot);
  assert.equal(first.get(attempt.attemptId)?.attempt.attemptId, attempt.attemptId);
});

test("E1 evaluateLatest compares routeRef plus string revisions and blocks changed/unknown state", () => {
  assert.equal(evaluateLatest(attempt, latest).decision, "deliver");
  const routeChanged: LatestState["route"] = {
    channel: "openclaw-weixin", to: "owner-e@im.wechat", accountId: "fake-account",
    revision: "rev-1", routeRef: "route-weixin-2",
  };
  assert.ok(evaluateLatest(attempt, { ...latest, route: routeChanged })
    .reasons.includes("route-changed"), "host route reference change blocks");
  assert.ok(evaluateLatest(attempt, { ...latest, authorization: { permitted: true, revision: "new" } })
    .reasons.includes("authorization-stale-revision"), "authorization revision change blocks");
  assert.ok(evaluateLatest(attempt, { ...latest, session: { sessionId: "session-e", epoch: "s2" } })
    .reasons.includes("session-changed"), "string session epoch change blocks");
  assert.equal(evaluateLatest(attempt, {
    ...latest, authorization: "unknown", binding: "unknown", route: "unknown",
    session: "unknown", pendingInput: "unknown", content: "unknown", policy: "unknown",
  }).decision, "block", "any unknown state fails closed");
  assert.ok(evaluateLatest(attempt, { ...latest, policy: { revision: 0, muted: true, expiresAt: 1_000_000 } })
    .reasons.includes("muted"), "mute blocks");
  assert.ok(evaluateLatest(attempt, { ...latest, policy: { revision: 0, muted: false, expiresAt: 5_000 } })
    .reasons.includes("expired"), "expiry at fresh now blocks");
});
