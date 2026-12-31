// Reusable fake policy driver for X14/X15 (E2, synthetic only).
//
// These are pure decisions over explicit fake capability/permission/pet/
// backlog inputs. They do not read real WeChat, login, network or pet state and
// do not wire themselves into src/publication. Product host wiring is pending
// lead/d-host/d-sync; until then they are a tested contract, not an enabled
// feature.

export type Permission = "granted" | "absent" | "unknown";
export type Capability = "ready" | "not_ready" | "unknown";
export type Availability = "available" | "unavailable" | "unknown";
export type PetPresence = "online" | "offline" | "unknown";
export type Handoff = "not_handed" | "handed" | "unknown";
export type Backlog = {
  pendingInput: boolean;
  withdrawals: boolean;
  rebind: boolean;
  expiry: boolean;
  mute: boolean;
} | "unknown";

export type PlanKind = "handoff" | "main-only" | "defer" | "reconcile-only" | "block";
export type WechatDisposition =
  | "same-notice"
  | "not_requested"
  | "deferred-no-backfill"
  | "reconcile-only"
  | "none";

export type Plan = {
  kind: PlanKind;
  main: "write" | "none";
  wechat: WechatDisposition;
  reason: string;
  // Contract values: a later WeChat recovery never backfills this content.
  backfill: false;
};

export type OpeningFacts = {
  permission: Permission;
  capability: Capability;
  wechat: Availability;
  pet: PetPresence;
  handoff: Handoff;
  backlog: Backlog;
};

function backlogPlan(backlog: Backlog): Plan | undefined {
  if (backlog === "unknown") return { kind: "defer", main: "none", wechat: "none", reason: "backlog-not-reconciled", backfill: false };
  if (backlog.withdrawals) return { kind: "block", main: "none", wechat: "none", reason: "withdrawn", backfill: false };
  if (backlog.expiry) return { kind: "block", main: "none", wechat: "none", reason: "expired", backfill: false };
  if (backlog.mute) return { kind: "block", main: "none", wechat: "none", reason: "muted", backfill: false };
  if (backlog.rebind) return { kind: "defer", main: "none", wechat: "none", reason: "rebind-requires-new-attempt", backfill: false };
  if (backlog.pendingInput) return { kind: "defer", main: "none", wechat: "none", reason: "pending-input-unverified", backfill: false };
  return undefined;
}

export function decideOpening(facts: OpeningFacts): Plan {
  if (facts.handoff === "handed") return { kind: "reconcile-only", main: "none", wechat: "reconcile-only", reason: "already-handed-to-host", backfill: false };
  if (facts.handoff === "unknown") return { kind: "reconcile-only", main: "none", wechat: "reconcile-only", reason: "handoff-state-unknown", backfill: false };
  const backlog = backlogPlan(facts.backlog);
  if (backlog) return backlog;
  if (facts.permission === "absent") return { kind: "main-only", main: "write", wechat: "not_requested", reason: "no-independent-permission", backfill: false };
  if (facts.permission === "unknown") return { kind: "defer", main: "none", wechat: "none", reason: "permission-unknown", backfill: false };
  if (facts.capability === "not_ready") return { kind: "main-only", main: "write", wechat: "not_requested", reason: "capability-not-ready", backfill: false };
  if (facts.capability === "unknown") return { kind: "defer", main: "none", wechat: "none", reason: "capability-unknown", backfill: false };
  if (facts.wechat === "unknown") return { kind: "defer", main: "none", wechat: "none", reason: "availability-unknown", backfill: false };
  if (facts.wechat === "unavailable") {
    if (facts.pet === "online") return { kind: "main-only", main: "write", wechat: "deferred-no-backfill", reason: "wechat-unavailable-pet-online", backfill: false };
    if (facts.pet === "offline") return { kind: "defer", main: "none", wechat: "none", reason: "wechat-unavailable-pet-offline", backfill: false };
    return { kind: "defer", main: "none", wechat: "none", reason: "pet-state-unknown", backfill: false };
  }
  // WeChat available and permitted: main and WeChat receive the same notice.
  return { kind: "handoff", main: "write", wechat: "same-notice", reason: "eligible-and-usable", backfill: false };
}

export type CloudState = {
  permission: Permission;
  capability: Capability;
  listener: { active: number; unique: "yes" | "no" | "unknown" };
  inbound: "healthy" | "failed" | "unknown";
  outbound: "healthy" | "failed" | "unknown";
  login: "valid" | "expired" | "unknown";
  pet: PetPresence;
  backlog: Backlog;
  handoff: Handoff;
};

export type CloudPlan = Plan & {
  cloud: {
    listener: "unchanged" | "duplicate-blocked" | "unverified";
    startAnotherListener: false;
    inbound: CloudState["inbound"];
    outbound: CloudState["outbound"];
    login: CloudState["login"];
  };
  // Health checks never send a probe message to the owner.
  probeSend: false;
  // Explicit reminders use their own independent path.
  reminder: "independent";
};

function cloud(plan: Plan, state: CloudState, listener: CloudPlan["cloud"]["listener"]): CloudPlan {
  return {
    ...plan,
    cloud: {
      listener,
      startAnotherListener: false,
      inbound: state.inbound,
      outbound: state.outbound,
      login: state.login,
    },
    probeSend: false,
    reminder: "independent",
  };
}

export function wechatAvailability(inbound: CloudState["inbound"], outbound: CloudState["outbound"]): Availability {
  // Both directions must be proven healthy for proactive WeChat. A one-way
  // fault or an unknown direction is not treated as healthy.
  if (inbound === "failed" || outbound === "failed") return "unavailable";
  if (inbound === "unknown" || outbound === "unknown") return "unknown";
  return "available";
}

export function evaluateReconnect(state: CloudState): CloudPlan {
  if (state.handoff === "handed") return cloud({ kind: "reconcile-only", main: "none", wechat: "reconcile-only", reason: "already-handed-to-host", backfill: false }, state, "unchanged");
  if (state.handoff === "unknown") return cloud({ kind: "reconcile-only", main: "none", wechat: "reconcile-only", reason: "handoff-state-unknown", backfill: false }, state, "unchanged");

  // Unique-listener rule: never start a competing listener.
  if (state.listener.unique === "no" || state.listener.active > 1) {
    return cloud({ kind: "block", main: "none", wechat: "none", reason: "duplicate-listener", backfill: false }, state, "duplicate-blocked");
  }
  if (state.listener.unique === "unknown" || state.listener.active !== 1) {
    return cloud({ kind: "defer", main: "none", wechat: "none", reason: "listener-unverified", backfill: false }, state, "unverified");
  }
  if (state.login === "expired") {
    return cloud({ kind: "block", main: "none", wechat: "none", reason: "login-expired-no-auto-switch", backfill: false }, state, "unchanged");
  }
  if (state.login === "unknown") {
    return cloud({ kind: "defer", main: "none", wechat: "none", reason: "login-state-unknown", backfill: false }, state, "unchanged");
  }

  // Catch up backlog and withdrawals before any outbound re-evaluation.
  const backlog = backlogPlan(state.backlog);
  if (backlog) return cloud(backlog, state, "unchanged");

  const availability = wechatAvailability(state.inbound, state.outbound);
  const plan = decideOpening({
    permission: state.permission,
    capability: state.capability,
    wechat: availability,
    pet: state.pet,
    handoff: state.handoff,
    backlog: state.backlog,
  });
  return cloud(plan, state, "unchanged");
}

// Stateful fake driver for the "one content event, at most one handoff" and
// "no later WeChat backfill after main-only" rules. It is test-only policy
// state, not a replacement for W10/W11/W12 publication wiring.
export type DriverState =
  | "deferred" | "handed-once" | "not_requested" | "deferred-no-backfill" | "reconcile-only" | "blocked";

export class FakeOpeningDriver {
  #content = new Map<string, { state: DriverState; plan: Plan }>();

  decide(contentEventId: string, facts: OpeningFacts): Plan {
    const prior = this.#content.get(contentEventId);
    if (prior?.state === "not_requested" || prior?.state === "deferred-no-backfill") {
      return {
        kind: "main-only", main: "none", wechat: prior.plan.wechat,
        reason: prior.plan.reason + "-no-backfill", backfill: false,
      };
    }
    if (prior?.state === "handed-once" || prior?.state === "reconcile-only") {
      return {
        kind: "reconcile-only", main: "none", wechat: "reconcile-only",
        reason: prior.state === "handed-once" ? "content-already-handed-once" : "handoff-state-unknown",
        backfill: false,
      };
    }
    if (prior?.state === "blocked") return { ...prior.plan, main: "none", backfill: false };

    const plan = decideOpening(facts);
    let state: DriverState;
    if (plan.kind === "handoff") state = "handed-once";
    else if (plan.kind === "main-only") state = plan.wechat === "not_requested" ? "not_requested" : "deferred-no-backfill";
    else if (plan.kind === "defer") state = "deferred";
    else if (plan.kind === "reconcile-only") state = "reconcile-only";
    else state = "blocked";
    this.#content.set(contentEventId, { state, plan });
    return plan;
  }

  stateOf(contentEventId: string): { state: DriverState; plan: Plan } | undefined {
    return this.#content.get(contentEventId);
  }
}
