import { createHash, randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import type { Herd, StoredTask } from "@agentherd/core";
import { weixinDir } from "../../core/src/weixin-dir.ts";
import type { WeixinReadRequest, WeixinReadResult } from "./api.ts";

import { isWeixinControl } from "./weixin-controls.ts";

type Scope = { id: string; identity: string; expires: number };
type Offer = Scope & {
  updatedAt: string;
  stage: string;
  epoch?: string;
  signal?: AbortSignal;
  waiting?: boolean;
  authority?: string;
};
type Grant = Offer & {
  token: string;
  version: string;
  outcome: "waiting" | "ready" | "pending" | "done" | "denied" | "unknown";
  controller: AbortController;
};
export type WeixinPolicy = {
  bindingId: string;
  authority: (row: StoredTask) => string | undefined;
  changed: () => void;
};
const denied = { state: "denied" } as const;
const nonce = () => randomBytes(24).toString("hex");

// No user text, paths or native session identifiers leave the host on discovery.
function identity(home: string, row: StoredTask) {
  if (
    !row.agentSessionId ||
    !row.profileId ||
    !isAbsolute(row.cwd) ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(row.task.id) ||
    weixinDir(home, row.cwd)
  )
    return;
  try {
    const cwd = realpathSync(row.cwd);
    const child = relative(realpathSync(home), cwd).split(sep)[0];
    if (child && weixinDir(home, home + sep + child)) return;
    const stat = statSync(cwd, { bigint: true });
    if (!stat.isDirectory()) return;
    return JSON.stringify([
      row.task.id,
      row.task.startedAt,
      row.cwd,
      cwd,
      String(stat.dev),
      String(stat.ino),
      row.profileId,
      row.task.model,
      row.agentSessionId,
    ]);
  } catch {
    return;
  }
}

// Tokens die with this Herd. Durable request keys exclude the short-lived control token.
export class WeixinRead {
  private offers = new Map<string, Offer>();
  private grant?: Grant;
  private binding?: string;
  private timer?: ReturnType<typeof setTimeout>;

  private invitation?: Offer;
  private unwatch?: () => void;

  private watch(offer: Offer, policy: WeixinPolicy) {
    const signal = offer.signal;
    if (!signal) return;
    const withdraw = () => {
      // The successful handoff itself retires the desktop epoch while pending.
      if (this.grant?.outcome === "pending") return;
      if ((this.invitation === offer || this.grant === offer) && this.reclaim(offer.id))
        policy.changed();
    };
    signal.addEventListener("abort", withdraw, { once: true });
    this.unwatch = () => signal.removeEventListener("abort", withdraw);
  }

  open(
    id: string,
    scope: "read" | "text",
    binding: string,
    home: string,
    herd: Herd,
    policy: WeixinPolicy,
  ) {
    if (this.view() || !["read", "text"].includes(scope)) return false;
    const row = herd.store.task(id);
    const key = row && identity(home, row);
    if (!row || !key) return false;
    const { stage, updatedAt } = row.task;
    const live = scope === "text" ? herd.textHandoff(id) : undefined;
    const authority =
      scope === "text" &&
      row.profileId === "pi" &&
      (live || (stage === "done" && herd.canRelayText(id)))
        ? policy.authority(row)
        : undefined;
    if (scope === "text" && !authority) return false;
    this.reclaim();
    this.binding = binding;
    const invitation = {
      id,
      identity: key,
      ...(live ? live : {}),
      stage,
      updatedAt,
      authority,
      expires: Date.now() + 180_000,
    };
    this.invitation = invitation;
    this.watch(invitation, policy);
    this.timer = setTimeout(() => {
      if (this.invitation === invitation) {
        this.reclaim();
        policy.changed();
      }
    }, 180_000);
    this.timer.unref();
    policy.changed();
    return true;
  }

  view() {
    const invited = this.invitation;
    if (invited && invited.expires > Date.now())
      return {
        id: invited.id,
        expires: invited.expires,
        scope: invited.authority ? ("text" as const) : ("read" as const),
        invited: true,
      };
    const g = this.grant;
    if (g && g.expires > Date.now())
      return {
        id: g.id,
        waiting: g.outcome === "waiting",
        expires: g.expires,
        scope: g.authority ? ("text" as const) : ("read" as const),
      };
  }

  reclaim(id?: string) {
    for (const [key, offer] of this.offers) if (!id || offer.id === id) this.offers.delete(key);
    if (this.invitation && (!id || id === this.invitation.id)) {
      this.unwatch?.();
      this.unwatch = undefined;
      this.invitation = undefined;
      clearTimeout(this.timer);
      return true;
    }
    const g = this.grant;
    if (!g || (id && id !== g.id)) return false;
    this.unwatch?.();
    this.unwatch = undefined;
    this.grant = undefined;
    clearTimeout(this.timer);
    g.controller.abort();
    return true;
  }

  bind(binding: string) {
    if (binding === this.binding) return false;
    this.binding = binding;
    return this.reclaim();
  }

  run(
    input: WeixinReadRequest,
    binding: string,
    home: string,
    herd: Herd,
    policy: WeixinPolicy,
  ): WeixinReadResult {
    if (this.bind(binding)) policy.changed();
    const now = Date.now();
    const { op, id, token, version, scope = "read" } = input;
    if (scope !== "read" && scope !== "text") return denied;
    // Only the invited desktop turn may advance while the phone is waiting.
    // A new desktop prompt, even a successful steer, changes the epoch.
    const checkWindow = (offer: Offer, row: StoredTask) => {
      if (!offer.authority || policy.authority(row) !== offer.authority) return;
      const live = herd.textHandoff(offer.id);
      if (offer.epoch !== live?.epoch) return;
      if (
        !offer.waiting &&
        (row.task.updatedAt !== offer.updatedAt || row.task.stage !== offer.stage)
      )
        return;
      if (!live && !herd.canRelayText(offer.id)) return;
      return { waiting: live?.waiting === true };
    };
    if (op === "discover") {
      this.offers.clear();
      const invite = this.invitation;
      if (!invite || invite.expires <= now || (scope === "text" && !invite.authority))
        return { state: "ok", tasks: [] };
      const row = herd.store.task(invite.id);
      if (
        !row ||
        identity(home, row) !== invite.identity ||
        (invite.authority && !checkWindow(invite, row))
      )
        return { state: "ok", tasks: [] };
      const { id, updatedAt, stage } = row.task;
      const version = nonce();
      this.offers.set(version, {
        ...invite,
        updatedAt,
        stage,
        authority: scope === "text" ? invite.authority : undefined,
        waiting: scope === "text" && invite.waiting === true,
        epoch: scope === "text" ? invite.epoch : undefined,
        signal: scope === "text" ? invite.signal : undefined,
      });
      return { state: "ok", tasks: [{ id, stage, version }] };
    }
    if (!id || typeof id !== "string") return denied;
    if (op === "grant" && typeof version === "string") {
      const offer = this.offers.get(version);
      if (
        !offer ||
        offer.id !== id ||
        now >= offer.expires ||
        !!offer.authority !== (scope === "text")
      )
        return denied;
      this.offers.clear();
      const row = herd.store.task(id);
      if (!row || identity(home, row) !== offer.identity) return denied;
      if (offer.authority) {
        if (!checkWindow(offer, row)) return denied;
      } else if (row.task.updatedAt !== offer.updatedAt || row.task.stage !== offer.stage)
        return denied;
      this.reclaim();
      const g: Grant = {
        ...offer,
        token: nonce(),
        version: nonce(),
        expires: now + 900_000,
        outcome: offer.waiting ? "waiting" : "ready",
        controller: new AbortController(),
      };
      this.grant = g;
      this.watch(g, policy);
      this.timer = setTimeout(() => {
        if (this.grant === g) {
          this.reclaim();
          policy.changed();
        }
      }, 900_000);
      this.timer.unref();
      policy.changed();
      return g.authority
        ? { state: "text", token: g.token, version: g.version, waiting: g.outcome === "waiting" }
        : { state: "readonly", token: g.token };
    }
    const g = this.grant;
    if (!g || g.id !== id || g.token !== token) return denied;
    if (op === "revoke") {
      this.reclaim();
      policy.changed();
      return { state: "ok" };
    }
    if (op !== "inspect" && op !== "send") return denied;
    const current = () => {
      const row = herd.store.task(id);
      if (
        this.grant !== g ||
        g.controller.signal.aborted ||
        Date.now() >= g.expires ||
        !row ||
        identity(home, row) !== g.identity ||
        (g.authority && policy.authority(row) !== g.authority)
      )
        return;
      return row;
    };
    const row = current();
    const window =
      row &&
      g.authority &&
      g.outcome !== "pending" &&
      g.outcome !== "unknown" &&
      g.outcome !== "denied"
        ? checkWindow(g, row)
        : undefined;
    if (!row || (g.authority && ["waiting", "ready", "done"].includes(g.outcome) && !window)) {
      this.reclaim(id);
      policy.changed();
      return denied;
    }
    if (g.outcome === "waiting") {
      if (op === "send") return { state: "busy" };
      if (!window?.waiting) {
        g.outcome = "ready";
        g.stage = row.task.stage;
        g.updatedAt = row.task.updatedAt;
        g.version = nonce();
        g.waiting = false;
        policy.changed();
      }
    }
    if (op === "inspect") {
      if (g.authority && g.outcome !== "done")
        return {
          state: "text",
          stage: row.task.stage,
          version: g.version,
          outcome: g.outcome,
          report: "",
        };
      const last = herd.store
        .transcript(id)
        .findLast((e) => e.role === "agent" || e.role === "prompt");
      const report = last?.role === "agent" ? last.text.slice(0, 1600) : "";
      if (!g.authority) return { state: "readonly", stage: row.task.stage, report };
      return {
        state: "text",
        stage: row.task.stage,
        version: g.version,
        outcome: g.outcome,
        report,
      };
    }
    const { text, requestId } = input;
    if (
      !g.authority ||
      version !== g.version ||
      typeof requestId !== "string" ||
      !/^[0-9a-f]{64}$/u.test(requestId) ||
      typeof text !== "string" ||
      !text.trim() ||
      text.length > 800 ||
      text.includes("\0") ||
      isWeixinControl(text) ||
      /[\u202a-\u202e\u2066-\u2069]/u.test(text) ||
      herd.store.memory.redact(text) !== text
    )
      return denied;
    if (g.outcome === "pending") return { state: "busy" };
    if (g.outcome === "unknown" || g.outcome === "denied") return denied;
    const key =
      "weixin-relay:" +
      createHash("sha256")
        .update(JSON.stringify([policy.bindingId, requestId]))
        .digest("hex");
    if (herd.store.getState(key) !== undefined) return { state: "duplicate" };
    if (!herd.canRelayText(id)) return { state: "busy" };
    const claim = "pending:" + nonce();
    if (!herd.store.claimRequest(key, claim)) return { state: "duplicate" };
    g.outcome = "pending";
    const valid = () => {
      try {
        const live = current();
        return (
          !!live &&
          live.task.updatedAt === g.updatedAt &&
          live.task.stage === g.stage &&
          herd.store.getState(key) === claim
        );
      } catch {
        return false;
      }
    };
    const timer = setInterval(() => {
      try {
        if (!current() || herd.store.getState(key) !== claim) g.controller.abort();
      } catch {
        g.controller.abort();
      }
    }, 1000);
    timer.unref();
    // Acknowledge only the reservation. Never wait for a model on the listener socket.
    void Promise.resolve()
      .then(async () => {
        const result =
          valid() && herd.textHandoff(id)?.epoch === g.epoch
            ? await herd.relayText(id, text, valid, g.controller.signal)
            : "denied";
        const fresh = current();
        if (
          result === "done" &&
          fresh &&
          fresh.task.stage === "done" &&
          fresh.task.updatedAt !== g.updatedAt
        ) {
          if (!herd.store.settleRequest(key, claim, "done")) {
            g.outcome = "unknown";
            return;
          }
          delete g.epoch;
          delete g.signal;
          g.updatedAt = fresh.task.updatedAt;
          g.version = nonce();
          g.outcome = "done";
        } else {
          const outcome = result === "denied" ? "denied" : "unknown";
          g.outcome = herd.store.settleRequest(key, claim, outcome) ? outcome : "unknown";
        }
      })
      .catch(() => {
        g.outcome = "unknown";
        try {
          herd.store.settleRequest(key, claim, "unknown");
        } catch {
          /* A closed store retains the reservation. */
        }
      })
      .finally(() => {
        clearInterval(timer);
        policy.changed();
      });
    return { state: "queued" };
  }
}
