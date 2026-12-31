// W13 D host wiring (E1 synthetic): real Service + real OpeningBook and
// PublicationBook over one temporary SQLite store, a fake SyntheticHost and a
// scripted model. No network, real model, WeChat, phone or personal data.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import {
  ControlBook, LayerStore, OpeningBook, type OpeningExternalPolicySnapshot,
  type OpeningProposal, type OpeningCompareResult, type ResearchQuestionRecord,
} from "../core/index.ts";
import { ensureBudget } from "../core/budget/index.ts";
import { SyntheticHost, PublicationBook, publicationChannelBindingRef } from "../src/publication/index.ts";
import { main, sessionKey, type Config, type TurnContext } from "../src/config.ts";
import type { Model } from "../src/model.ts";
import { Service, type Port, type ResearchSchedulerLike } from "../src/service.ts";
import {
  testChannelPolicy, testChannelPolicySnapshot, productionChannelPolicySnapshot,
  type TestChannelPolicy,
} from "../index.ts";

const OWNER = "owner-w13-d";
const DEVICE = "pet-device-w13-d";
const T0 = Date.parse("2027-02-01T02:00:00Z"); // 10:00 Asia/Shanghai
const ROUTE = "route-weixin-1";
const CHANNEL = "openclaw-weixin";
const ACCOUNT = "bot";
const HOUR = 3_600_000;

function policy(overrides: Partial<TestChannelPolicy> = {}): TestChannelPolicy {
  return {
    enabled: true,
    permission: "granted", capability: "ready", eligibility: "eligible",
    listener: "unique", inbound: "healthy", outbound: "healthy", availability: "available",
    muted: false,
    bindingEpoch: "b.placeholder", routeRef: ROUTE, routeRevision: "rev-1",
    channelBindingRef: publicationChannelBindingRef(CHANNEL, ACCOUNT),
    channel: CHANNEL, accountId: ACCOUNT,
    petState: "online", petObservedAt: T0, observedAt: T0,
    hostDeliveryApproved: true, externalDelivery: "enabled",
    ...overrides,
  };
}

test("host channel policy seam validates facts and never invents a binding", () => {
  assert.throws(() => testChannelPolicy({ permission: "yes" }), /bad_channel_policy_enum/u);
  assert.throws(() => testChannelPolicy({ unknown: true }), /unknown_channel_policy_field/u);
  assert.throws(() => testChannelPolicy({ observedAt: -1 }), /bad_channel_policy_time/u);
  const partial = testChannelPolicy({ permission: "granted", capability: "ready" });
  assert.equal(partial.permission, "granted");
  assert.equal(partial.enabled, false, "enabled remains explicit/off by default");
  assert.equal(partial.capability, "ready");
  assert.equal(partial.availability, "unknown");
  const snapshot = testChannelPolicySnapshot(partial, T0);
  assert.equal(snapshot.binding, null, "no binding is derived from a permission grant");
  assert.equal(snapshot.permission, "granted");
  assert.equal(snapshot.availability, "unknown");
  assert.equal(snapshot.observedAt, T0);

  const full = testChannelPolicySnapshot(policy({ bindingEpoch: "b.1" }), T0);
  assert.deepEqual(full.binding, {
    bindingEpoch: "b.1", routeRef: ROUTE, routeRevision: "rev-1",
    channelBindingRef: publicationChannelBindingRef(CHANNEL, ACCOUNT),
  });
  assert.equal(full.muted, false);
  assert.equal(full.pet.state, "online");
  const reset = testChannelPolicy({ reset: true });
  assert.equal(reset.enabled, false);
  assert.equal(reset.permission, "unverified");

  // Production policy facts are conservative: no independent permission, no
  // binding inferred from the main-session opening, every uncertain fact
  // explicit and observedAt fresh from the host clock.
  const production = productionChannelPolicySnapshot(T0);
  assert.equal(production.permission, "not_requested");
  assert.equal(production.capability, "unknown");
  assert.equal(production.eligibility, "unknown");
  assert.equal(production.listener, "unknown");
  assert.equal(production.inbound, "unknown");
  assert.equal(production.outbound, "unknown");
  assert.equal(production.availability, "unknown");
  assert.equal(production.binding, null);
  assert.deepEqual(production.pet, { state: "unknown", observedAt: null });
  assert.equal(production.muted, false, "no external channel mute gate is configured");
  assert.equal(production.observedAt, T0);
});

function baseConfig(root: string, extra: Partial<Config> = {}): Config {
  return {
    enabled: true, ownerId: OWNER, deviceId: DEVICE, sessionKey, proactive: false,
    policy: { social: true, quietStart: 0, quietEnd: 0, idleMs: 0, cooldownMs: 0 },
    layer10: {
      observation: true, learning: false, research: false, opening: true,
      budget: { openingAttempt: 10, openingModel: 40, plannedModelTotal: 100, researchModel: 60 },
      query: { publicScope: ["acoustics"], timeWindows: [{ startHour: 0, endHour: 0 }] },
      store: { root, provision: true },
    },
    ...extra,
  };
}

function makePort(directory: string, clock: { now: number }, onLog: (event: string) => void): Port {
  return {
    directory, signal: new AbortController().signal, now: () => clock.now,
    log: onLog,
    schedule: () => {},
    capture: async () => ({ ...main, storePath: "fixture", sessionId: "session", lifecycleRevision: null }),
    session: async () => ({ sessionId: "session", updatedAt: clock.now - 60_000 }),
    post: async () => ({ status: "posted", delivered: false }),
    model: async () => ({ grounded: true }),
  };
}

test("X14 host-service wiring: policy port is evaluated through real Service/OpeningBook/PublicationBook", async (t: TestContext) => {
  for (const externalDelivery of ["closed", "enabled"] as const) {
    const directory = mkdtempSync(join(tmpdir(), "lulu-w13-d-channel-"));
    const root = join(directory, "layer10");
    const clock = { now: T0 };
    const logs: string[] = [];
    let store: LayerStore | undefined;
    let openingsBook: OpeningBook | undefined;
    let publisher: PublicationBook | undefined;
    let host: SyntheticHost | undefined;
    let policyState: Partial<TestChannelPolicy> = policy();
    let currentTarget = "";
    const externalPolicy = async () => testChannelPolicySnapshot(
      policy({
        ...policyState, bindingEpoch: store!.bindingEpoch,
        observedAt: clock.now, petObservedAt: clock.now,
      }), clock.now,
    );

    const scripted: Model = async (prompt) => {
      if (prompt.includes("LULU_OPENING_COMPARE")) {
        const view = JSON.parse(prompt.split("\n").at(-1)!) as {
          candidates: { candidateId: string; target: string }[];
        };
        const chosen = view.candidates.find((candidate) => candidate.target === currentTarget);
        return chosen ? { action: "say", candidateId: chosen.candidateId, text: "有公开更新。" } : { action: "skip" };
      }
      if (prompt.includes("LULU_PUBLISH_VERIFY")) return { grounded: true };
      return { grounded: true };
    };
    const port = makePort(directory, clock, (event) => logs.push(event));
    port.model = scripted;
    const config = baseConfig(root);
    let service: Service | undefined;
    service = new Service(config, port, {
      layer10: { root, create: true, observationFormat: "v2" },
      publication: {
        create: (env) => {
          store = env.store;
          env.store.transaction((tx) => {
            ensureBudget(tx, { timeZone: "Asia/Shanghai", limits: { openingAttempt: 10, openingModel: 40, plannedModel: 100 } });
          });
          host = new SyntheticHost({
            now: env.now, routeRef: ROUTE, routeRevision: "rev-1",
            deliveryApproved: true, channel: CHANNEL, accountId: ACCOUNT,
          });
          openingsBook = new OpeningBook({
            store: env.store, now: env.now, controls: env.controls,
            rules: {
              timeZone: "Asia/Shanghai", quietStart: 0, quietEnd: 0, idleMs: 0, intervalMs: 0,
              proposalTtlMs: 5 * 60_000, dailyAttempts: 50,
            },
            host: {
              timing: async () => ({ attention: "idle", lastOwnerActivityAt: env.now() - HOUR }),
              route: async () => ({ routeRef: ROUTE }),
              model: async (view) => {
                const chosen = view.candidates.find((candidate) => candidate.target === currentTarget);
                return chosen ? { action: "say", candidateId: chosen.candidateId, text: "有公开更新。" } : { action: "skip" };
              },
            },
            externalPolicy,
          });
          publisher = new PublicationBook({
            store: env.store, now: env.now, openings: openingsBook, controls: env.controls,
            host: host, model: scripted,
            timing: async () => ({ attention: "idle", lastOwnerActivityAt: env.now() - HOUR }),
            externalDelivery, externalPolicy,
            owner: { senderId: "owner-dm", channel: CHANNEL, accountId: ACCOUNT },
          });
          return {
            openings: openingsBook,
            publisher: {
              publish: (proposal, input) => publisher!.publish(proposal.proposalId, { signal: input?.signal }),
              reconcile: (signal) => publisher!.reconcile(undefined, signal),
              resolveReference: (input) => publisher!.resolveReference(input),
              withdraw: (input) => publisher!.withdraw(input),
              attempts: () => publisher!.attempts(),
              reviewBeforeDelivery: (attemptId, input) => publisher!.reviewBeforeDelivery(attemptId, input),
              claimPreDelivery: (attemptId, input) => publisher!.claimPreDelivery(attemptId, input),
              releaseDeliveryClaim: (attemptId, claimId, reason) =>
                publisher!.releaseDeliveryClaim(attemptId, claimId, reason),
              finishDeliveryClaim: (attemptId, claimId) => publisher!.finishDeliveryClaim(attemptId, claimId),
              deliveryRecord: (attemptId) => publisher!.deliveryRecord(attemptId),
              deliveryRecords: () => publisher!.deliveryRecords(),
            },
          };
        },
      },
    });
    t.after(() => {
      service?.close();
      rmSync(directory, { recursive: true, force: true });
    });
    assert.ok(store && openingsBook && publisher && host, "host wiring constructed the books");

    const count = (table: string) => {
      const exists = store!.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      return exists ? Number((store!.db.prepare("SELECT count(*) AS n FROM " + table).get() as { n: number }).n) : 0;
    };
    async function scenario(
      target: string, policyOverrides: Partial<TestChannelPolicy>,
    ): Promise<{ result: OpeningCompareResult | null; proposal: OpeningProposal | null }> {
      // One local day per scenario keeps the W04 opening-attempt daily budget
      // from folding scenarios together. The store/ids are never reset.
      clock.now += 24 * HOUR;
      currentTarget = target;
      policyState = policyOverrides;
      const controls = new ControlBook(store!, { now: () => clock.now });
      const grant = controls.grant({
        target, purpose: "opening", evidence: { eventId: "grant:" + target, quote: "授权 " + target },
        expiresAt: clock.now + 60 * 86_400_000,
      });
      assert.equal(grant.result, "applied", JSON.stringify(grant));
      const registered = openingsBook!.registerCandidate({
        contentEventId: "ce:" + target, version: "v1", origin: "owner_update", target,
        contentKey: "ck:" + target, classId: "owner_update", factual: false,
        validUntil: clock.now + 5 * 86_400_000,
        requiredGrants: [{ target, purpose: "opening" }], routeRef: ROUTE,
        title: "标题 " + target, body: "内容 " + target,
      });
      assert.equal(registered.outcome, "applied", JSON.stringify(registered));
      const result = await service!.openings();
      return { result: result ?? null, proposal: result?.proposal ?? null };
    }
    const hostCalls = () => host!.state.calls.length;
    const lastDelivery = () => host!.state.calls.at(-1)?.deliver;
    const decisionOf = (proposalId: string) => channelDecision(service!, proposalId);

    // 1) No independent permission: main-session publication is unaffected and
    //    external is not requested even though everything else is ready.
    let before = hostCalls();
    let run = await scenario("T-no-permission", { permission: "not_requested" });
    assert.equal(run.result?.outcome, "say", JSON.stringify(run.result));
    if (hostCalls() !== before + 1) t.diagnostic("logs=" + JSON.stringify(logs) + " decision=" + decisionOf(run.proposal!.proposalId));
    assert.equal(hostCalls(), before + 1, "one main-session host post");
    assert.equal(lastDelivery(), false, "no external delivery without independent permission");
    assert.equal(decisionOf(run.proposal!.proposalId), "not_requested");
    const attemptsNoPermission = count("opening_attempt");
    assert.equal(attemptsNoPermission, 1);
    // Later enabling the permission never backfills the already published event.
    policyState = policy();
    await service!.openings();
    assert.equal(count("opening_attempt"), attemptsNoPermission, "no backfilled attempt");
    assert.equal(hostCalls(), before + 1, "no later external send for old content");

    // 2) All conditions met. With production default closed the same selected
    //    opening goes to the main session only and is never queued.
    before = hostCalls();
    run = await scenario("T-sync", policy());
    assert.equal(run.result?.outcome, "say");
    assert.equal(hostCalls(), before + 1);
    assert.equal(lastDelivery(), externalDelivery === "enabled",
      "deliver requested only for the explicit synthetic harness with external enabled");
    const syncDecision = decisionOf(run.proposal!.proposalId);
    assert.equal(syncDecision, externalDelivery === "enabled" ? "sync" : "main_only_fallback");
    const record = service!.deliveryRecord(host!.state.calls.at(-1)!.attemptId);
    assert.ok(record, "delivery record is readable through Service");
    assert.equal(record!.external?.decision, syncDecision);

    // 3) Confirmed WeChat unavailability with a fresh online pet: main session
    //    only, recorded as a downgrade, never backfilled.
    before = hostCalls();
    run = await scenario("T-unavailable-online", { availability: "unavailable", petState: "online" });
    assert.equal(run.result?.outcome, "say");
    assert.equal(hostCalls(), before + 1);
    assert.equal(lastDelivery(), false);
    assert.equal(decisionOf(run.proposal!.proposalId), "main_only_fallback");
    policyState = policy();
    await service!.openings();
    assert.equal(hostCalls(), before + 1, "recovery does not backfill the downgraded opening");

    // 4) Confirmed unavailability + offline pet: re-evaluable deferral, no
    //    placeholder/attempt/host call. After recovery the same proposal is
    //    re-evaluated and published exactly once.
    before = hostCalls();
    const attemptsBeforeDefer = count("opening_attempt");
    run = await scenario("T-unavailable-offline", { availability: "unavailable", petState: "offline" });
    assert.equal(run.result?.outcome, "say", "W10 still selected the candidate");
    assert.equal(hostCalls(), before, "no host call while deferred");
    assert.equal(decisionOf(run.proposal!.proposalId), "deferred_pending_recheck");
    assert.equal(count("opening_attempt"), attemptsBeforeDefer, "deferral takes no opening-attempt count");
    policyState = policy();
    const recovered = await publisher!.publish(run.proposal!.proposalId, { signal: new AbortController().signal });
    assert.equal(recovered.outcome, "published", JSON.stringify(recovered));
    assert.equal(hostCalls(), before + 1, "one host call after recovery");
    assert.equal(lastDelivery(), externalDelivery === "enabled");
    assert.equal(count("opening_attempt"), attemptsBeforeDefer + 1, "placeholder/count once after recovery");

    // 5) Unknown pet state (or stale observation) never guesses online: defer.
    before = hostCalls();
    run = await scenario("T-pet-unknown", { availability: "unavailable", petState: "unknown", petObservedAt: null });
    assert.equal(run.result?.outcome, "say");
    assert.equal(hostCalls(), before, "unknown pet state never sends");
    assert.equal(decisionOf(run.proposal!.proposalId), "deferred_pending_recheck");

    // 6) Unknown availability/health with an online pet is not guessed: defer.
    before = hostCalls();
    run = await scenario("T-unknown-health", { availability: "unknown" });
    assert.equal(hostCalls(), before, "unknown availability never sends");
    assert.equal(decisionOf(run.proposal!.proposalId), "deferred_pending_recheck");

    // 7) Duplicate cloud listener is a confirmed channel fault. With an online
    //    pet the main session may continue; nothing external is sent.
    before = hostCalls();
    run = await scenario("T-duplicate-listener", { listener: "duplicate" });
    assert.equal(run.result?.outcome, "say");
    assert.equal(hostCalls(), before + 1, "main session continues on confirmed channel fault");
    assert.equal(lastDelivery(), false);
    assert.equal(decisionOf(run.proposal!.proposalId), "main_only_fallback");

    // 8) Mute blocks before any placeholder, even when every channel fact is
    //    ready and permission is granted.
    before = hostCalls();
    const attemptsBeforeMute = count("opening_attempt");
    run = await scenario("T-muted", { muted: true });
    assert.equal(run.result?.outcome, "say");
    assert.equal(hostCalls(), before, "muted opening is not handed off");
    assert.equal(decisionOf(run.proposal!.proposalId), "blocked");
    assert.equal(count("opening_attempt"), attemptsBeforeMute, "mute blocks before the attempt count");
  }
});

function channelDecision(service: Service, proposalId: string): string | null {
  const status = service.channelStatus();
  assert.ok(status, "channel status is readable through Service");
  if (status.lastDecision?.proposalId === proposalId) return status.lastDecision.decision;
  // The most recent decision may be an attempt row for the same proposal.
  const row = status.decisions.find((decision) => decision.proposalId === proposalId);
  return row?.decision ?? null;
}

test("W12 host wiring: ownerStatus/diagnostics expose channel state read-only and failures are notice-gated", async (t: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), "lulu-w13-d-owner-"));
  const root = join(directory, "layer10");
  let now = T0;
  const port = makePort(directory, { now }, () => {});
  const config = baseConfig(root, { layer10: { ...baseConfig(root).layer10!, research: false } });
  const service = new Service(config, port, { layer10: { root, create: true, observationFormat: "v2" } });
  t.after(() => {
    service.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const bindingEpoch = service.layer10State()?.bindingEpoch;
  assert.ok(bindingEpoch);

  // Owner query and diagnostics include the W12 channel read-out; unverified
  // callers get nothing.
  const denied = service.ownerStatus({ ownerVerified: false });
  assert.equal(denied.view, null);
  assert.equal(denied.channel, null);
  assert.equal(denied.notifications, null);
  const before = service.layer10State()!;
  const owned = service.ownerStatus({ ownerVerified: true, bindingEpoch });
  assert.equal(owned.outcome, "applied");
  assert.ok(owned.channel, "owner query exposes the channel status view");
  assert.equal(owned.channel!.readOnly, true);
  assert.equal(owned.channel!.readiness, null, "no policy facts have been observed");
  assert.ok(owned.notifications, "owner query exposes notification de-duplication");
  assert.equal(service.channelStatus()!.readOnly, true);
  assert.equal(service.notificationDedupe()!.dedupeKey, "failure_key+failure_version");
  const diagnostics = service.diagnostics();
  assert.ok(diagnostics?.channel, "diagnostics expose a redacted channel summary");
  assert.equal((diagnostics!.channel as { readOnly: boolean }).readOnly, true);
  assert.equal(JSON.stringify(diagnostics).includes(directory), false, "no path in diagnostics");
  assert.equal(service.layer10State()!.bindingEpoch, before.bindingEpoch);
  assert.deepEqual(service.layer10State()!.counts, before.counts, "read-only queries changed nothing");

  // Failure notification gate: ordinary failures only explain in natural
  // chat; an urgent failure with no authorized entry is status-only and never
  // borrows the channel; only an available+authorized entry may claim once.
  const ordinary = service.registerFailure({
    failureKey: "watch:t-ordinary", failureVersion: "v1", reason: "write_failed",
  });
  assert.equal(ordinary?.failure.noticeState, "natural_chat");
  const ordinaryClaim = service.claimFailureNotice({
    failureKey: "watch:t-ordinary", failureVersion: "v1",
    entry: { available: true, authorized: true, endpoint: "wechat" },
  });
  assert.equal(ordinaryClaim?.outcome, "denied");
  assert.equal(ordinaryClaim?.notice, null);

  const urgent = service.registerFailure({
    failureKey: "reminder:deadline", failureVersion: "f1", reason: "deadline_at_risk",
    explicitDeadline: now + 60_000, highImpact: false,
  });
  assert.equal(urgent?.failure.noticeState, "urgent_pending");
  const noAuthority = service.claimFailureNotice({
    failureKey: "reminder:deadline", failureVersion: "f1",
    entry: { available: true, authorized: false, endpoint: "wechat" },
  });
  assert.equal(noAuthority?.outcome, "state_only", "no independent opening right => status only");
  assert.equal(noAuthority?.notice, null);
  // A new version supersedes the pending old one.
  const v2 = service.registerFailure({
    failureKey: "reminder:deadline", failureVersion: "f2", reason: "deadline_missed",
    explicitDeadline: now, highImpact: false,
  });
  assert.equal(v2?.failure.noticeState, "urgent_pending");
  const claimed = service.claimFailureNotice({
    failureKey: "reminder:deadline", failureVersion: "f2",
    entry: { available: true, authorized: true, endpoint: "pet" },
  });
  assert.equal(claimed?.outcome, "deliver");
  assert.ok(claimed?.notice, "the host gets one structured notice to deliver itself");
  assert.equal(service.confirmFailureNotice("reminder:deadline", "f2", "pet")?.outcome, "applied");
  const otherEndpoint = service.claimFailureNotice({
    failureKey: "reminder:deadline", failureVersion: "f2",
    entry: { available: true, authorized: true, endpoint: "wechat" },
  });
  assert.equal(otherEndpoint?.outcome, "duplicate", "same failure version is deduplicated across endpoints");
  assert.equal(otherEndpoint?.notice, null);
  // Recovery adds no notice.
  assert.equal(service.recoverFailure("reminder:deadline", "f2")?.noticeState, "recovered");
  const afterRecovery = service.claimFailureNotice({
    failureKey: "reminder:deadline", failureVersion: "f2",
    entry: { available: true, authorized: true, endpoint: "pet" },
  });
  assert.equal(afterRecovery?.outcome, "denied");
  assert.equal(afterRecovery?.reason, "already_recovered");

  const status = service.ownerStatus({ ownerVerified: true, bindingEpoch });
  assert.ok(status.view!.failures.some((failure) => failure.failureKey === "reminder:deadline"));
  const groups = service.notificationDedupe()!.groups.find((group) => group.failureKey === "reminder:deadline");
  assert.ok(groups, "notification group is visible read-only");
  assert.equal(groups!.versionCount, 2, "superseded version is retained read-only");
  assert.equal(groups!.versions.find((version) => version.failureVersion === "f1")?.noticeState, "state_only");
  assert.equal(groups!.versions.find((version) => version.failureVersion === "f2")?.noticeState, "recovered");
  assert.equal(groups!.deduplicated, true);

  // Without a wired publisher the pre-delivery entries fail closed.
  const unavailable = await service.reviewBeforeDelivery("att:unknown");
  assert.equal(unavailable.outcome, "invalid");
  assert.equal(unavailable.reason, "pre_delivery_unavailable");
  assert.equal((await service.claimPreDelivery("att:unknown")).claimId, null);
});

test("W08 host wiring: startup research review finishes a question whose grant is lost; explicit evolution passes through", async (t: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), "lulu-w13-d-evolution-"));
  const root = join(directory, "layer10");
  const logs: string[] = [];
  let now = T0;
  const port = makePort(directory, { now }, (event) => logs.push(event));
  const finished: string[] = [];
  const paused: string[] = [];
  const question = {
    questionId: "q.research.1", status: "open", grantTarget: "T-research",
  } as unknown as ResearchQuestionRecord;
  const scheduler: ResearchSchedulerLike = {
    cycle: async () => ({ wake: "idle" } as never),
    abort: () => {},
    sessionReset: () => {},
    questions: () => [question],
    finishQuestion: (questionId) => {
      finished.push(questionId);
      return { outcome: "applied", reason: null, questionIds: [questionId], questions: [] };
    },
    pauseQuestion: (questionId) => {
      paused.push(questionId);
      return true;
    },
    splitQuestion: () => ({ outcome: "denied", reason: "stub_split", questionIds: [] }),
    mergeQuestions: () => ({ outcome: "denied", reason: "stub_merge", questionIds: [] }),
    resumeQuestion: () => ({ outcome: "denied", reason: "stub_resume" }),
    reviseQuestion: () => ({ outcome: "denied", reason: "stub_revise", questionIds: [] }),
    evolution: () => [],
  };
  const config = baseConfig(root, {
    layer10: {
      observation: false, learning: false, research: true, opening: false,
      query: { publicScope: ["acoustics"], timeWindows: [{ startHour: 0, endHour: 0 }] },
      store: { root, provision: true },
    },
  });
  const service = new Service(config, port, {
    layer10: { root, create: true, observationFormat: "v2" },
    research: { scheduler, intervalMinutes: 30 },
  });
  t.after(() => {
    service.close();
    rmSync(directory, { recursive: true, force: true });
  });
  // Startup review ran through the Service path and closed the unauthorized
  // question (no grant exists for T-research).
  assert.deepEqual(finished, ["q.research.1"]);
  assert.ok(logs.some((event) => event.startsWith("research-evolution-finish:grant_")), JSON.stringify(logs));
  // The explicit host entries pass through to W08 (which re-authorizes).
  assert.equal(service.splitResearchQuestion("q.research.1", {
    reason: "gap", children: [{
      gapRef: "g1", hypothesis: "h", claims: [], sourcePlan: { origins: ["https://alpha.example"] },
    }],
  })?.reason, "stub_split");
  assert.equal(service.mergeResearchQuestions("q.research.1", {
    questionIds: ["q.2"], reason: "compatible",
  })?.reason, "stub_merge");
  assert.equal(service.pauseResearchQuestion("q.research.1", "owner paused"), true);
  assert.equal(service.resumeResearchQuestion("q.research.1")?.reason, "stub_resume");
  assert.equal(service.finishResearchQuestion("q.research.1", { reason: "done" })?.outcome, "applied");
  assert.equal(service.reviseResearchQuestion("q.research.1", { reason: "narrow" })?.reason, "stub_revise");
  assert.equal(service.researchQuestions().length, 1);
  assert.deepEqual(paused, ["q.research.1"]);
});
