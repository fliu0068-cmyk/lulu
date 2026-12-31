import { lstatSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import {
  layer10Capabilities, layer10Policy,
  type Config, type Layer10Capability,
} from "./config.ts";

// Every launch has its own random marker. The channel waits for this
// process and this owner before handing control to Tencent's poller.
export function serviceReadiness(c: Config, path = process.env.LULU_SERVICE_READY) {
  const services = new Set<string>();
  let written = false;
  return (name: "conversation" | "reminders", ready: boolean) => {
    if (!path) return;
    if (ready) services.add(name);
    else services.delete(name);
    if (services.size !== 2) {
      if (written) {
        written = false;
        try { unlinkSync(path); } catch { /* The supervisor also watches this file. */ }
      }
      return;
    }
    if (written) return;
    const dir = lstatSync(dirname(path));
    if (!isAbsolute(path) || !dir.isDirectory() || dir.uid !== process.getuid?.()
      || (dir.mode & 0o077) || lstatSync(path, { throwIfNoEntry: false })) {
      throw Error("Invalid Lulu launch directory.");
    }
    const marker = { pid: process.pid, accountId: c.weixin?.accountId, senderId: c.weixin?.senderId };
    writeFileSync(path + ".new", JSON.stringify(marker) + "\n", { mode: 0o600, flag: "wx", flush: true });
    renameSync(path + ".new", path);
    written = true;
  };
}

/** A single verified check. Missing facts are never treated as success. */
export interface ReadinessCheck {
  readonly ok: boolean;
  readonly reason?: string;
}

/**
 * Facts the host must verify for layer-10 capabilities. They are supplied by
 * the plugin entry (versions, manifest, lock, Python environment, store,
 * cleanup and migration state). Conversation and reminders readiness is
 * deliberately independent from all of these.
 */
export interface ReadinessFacts {
  readonly now: number;
  readonly revision?: number;
  readonly host?: ReadinessCheck;
  readonly node?: ReadinessCheck;
  readonly manifest?: ReadinessCheck;
  readonly licenses?: ReadinessCheck;
  readonly lock?: ReadinessCheck;
  readonly model?: ReadinessCheck;
  readonly channel?: ReadinessCheck;
  readonly search?: ReadinessCheck;
  readonly python?: ReadinessCheck;
  readonly store?: ReadinessCheck & { readonly provisioned?: boolean };
  readonly cleanup?: ReadinessCheck & { readonly state?: "disabled" | "clearing" | "partial" | "complete" };
  readonly migration?: ReadinessCheck & { readonly state?: "none" | "ok" | "pending" | "failed" };
  readonly library?: ReadinessCheck & { readonly targetVersion?: string; readonly supportedVersion?: string };
  readonly openingHost?: ReadinessCheck;
  readonly externalDelivery?: ReadinessCheck;
  /** W02: the restricted main-session tools are registered/allowlisted. */
  readonly tools?: ReadinessCheck;
  /** W02: the host speaks the same observation.v2 unit as the controller. */
  readonly observationProtocol?: ReadinessCheck;
}

export type CapabilityState = "ready" | "disabled" | "blocked" | "degraded";

export interface CapabilityReadiness {
  readonly capability: Layer10Capability;
  readonly state: CapabilityState;
  readonly reason: string | null;
  readonly since: number;
  readonly revision: number;
  readonly nextCondition: string | null;
}

export function nodeVersionSupported(version = process.versions.node): boolean {
  const [majorText, minorText] = version.split(".");
  const major = Number(majorText);
  const minor = Number(minorText);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return false;
  return (major === 24 && minor >= 16) || (major === 26 && minor >= 1) || major > 26;
}

export function hostVersionCheck(actual: string, expected: string): ReadinessCheck {
  return actual === expected ? { ok: true } : { ok: false, reason: "host_version_mismatch" };
}

type Block = { readonly reason: string; readonly nextCondition: string | null; readonly degraded?: boolean };

const nextConditionFor: Record<string, string> = {
  capability_switch_off: "",
  host_version_mismatch: "install_tested_host_version",
  node_version_unsupported: "use_supported_node",
  manifest_unverified: "verify_plugin_manifest",
  licenses_unverified: "verify_dependency_licenses",
  writer_unclear: "confirm_single_writer",
  model_unavailable: "configure_host_model",
  store_unavailable: "configure_private_store_root",
  store_missing: "provision_store_explicitly",
  store_identity_mismatch: "select_matching_profile_store",
  cleanup_incomplete: "resume_cleanup_before_reads",
  migration_incomplete: "complete_or_forward_fix_migration",
  library_version_mismatch: "upgrade_library_or_migrate_target",
  requires_observation: "enable_observation",
  search_unavailable: "configure_search_and_public_sources",
  public_query_scope_unset: "configure_public_query_scope",
  read_window_unset: "configure_public_read_windows",
  python_unavailable: "verify_python_manifest",
  opening_host_unavailable: "configure_opening_timing_and_prompt",
  channel_not_bound: "bind_owner_channel_and_enable_deliver",
  channel_unverified: "verify_channel_plugin",
  external_delivery_unverified: "verify_host_queue_recovery",
  host_tools_unavailable: "register_observation_v2_tools",
  observation_protocol_unavailable: "verify_observation_v2_protocol",
};

function nextCondition(reason: string): string | null {
  if (reason === "capability_switch_off") return null;
  return nextConditionFor[reason] ?? "review_readiness_blocker";
}

function missing(fact: ReadinessCheck | undefined, reason: string): Block | null {
  if (fact === undefined) return { reason, nextCondition: nextCondition(reason) };
  if (!fact.ok) return { reason: fact.reason ?? reason, nextCondition: nextCondition(fact.reason ?? reason) };
  return null;
}

/**
 * Per-capability readiness for layer 10. Each capability gets
 * `ready / disabled / blocked / degraded` plus a stable reason, next
 * condition and config revision. Dependencies never borrow permissions:
 * turning a capability off never enables another one.
 */
export function capabilityReadiness(c: Config, facts: ReadinessFacts): CapabilityReadiness[] {
  const effective = layer10Policy(c);
  const revision = facts.revision ?? effective.revision;
  const results: CapabilityReadiness[] = [];
  for (const capability of layer10Capabilities) {
    const base = { capability, since: facts.now, revision };
    if (!effective.capabilities[capability]) {
      results.push({ ...base, state: "disabled", reason: "capability_switch_off", nextCondition: null });
      continue;
    }
    const common: (Block | null)[] = [
      facts.library && !facts.library.ok
        ? { reason: "library_version_mismatch", nextCondition: nextCondition("library_version_mismatch") } : null,
      missing(facts.host, "host_version_mismatch"),
      missing(facts.node, "node_version_unsupported"),
      missing(facts.manifest, "manifest_unverified"),
      missing(facts.licenses, "licenses_unverified"),
      missing(facts.lock, "writer_unclear"),
      missing(facts.model, "model_unavailable"),
      missing(facts.store, "store_unavailable"),
      missing(facts.cleanup, "cleanup_incomplete"),
      missing(facts.migration, "migration_incomplete"),
    ];
    const specific: (Block | null)[] = [];
    if (capability === "learning" && !effective.capabilities.observation) {
      specific.push({ reason: "requires_observation", nextCondition: nextCondition("requires_observation") });
    }
    if (capability === "observation") {
      if (facts.tools !== undefined && !facts.tools.ok) {
        const reason = facts.tools.reason ?? "host_tools_unavailable";
        specific.push({ reason, nextCondition: nextCondition(reason) });
      }
      if (facts.observationProtocol !== undefined && !facts.observationProtocol.ok) {
        const reason = facts.observationProtocol.reason ?? "observation_protocol_unavailable";
        specific.push({
          reason, nextCondition: nextCondition(reason),
        });
      }
    }
    if (capability === "research") {
      specific.push(missing(facts.search, "search_unavailable"));
      if (effective.query.publicScope.length === 0) {
        specific.push({ reason: "public_query_scope_unset", nextCondition: nextCondition("public_query_scope_unset") });
      }
      if (effective.query.timeWindows.length === 0) {
        specific.push({ reason: "read_window_unset", nextCondition: nextCondition("read_window_unset") });
      }
    }
    if (capability === "opening") specific.push(missing(facts.openingHost, "opening_host_unavailable"));
    if (capability === "weixin_delivery") {
      if (!(c.weixin && c.deliver === true && c.proactive === true)) {
        specific.push({ reason: "channel_not_bound", nextCondition: nextCondition("channel_not_bound") });
      } else {
        specific.push(missing(facts.channel, "channel_unverified"));
      }
      specific.push(missing(facts.externalDelivery, "external_delivery_unverified"));
    }
    const blocked = [...common, ...specific].find((item): item is Block => item !== null && !item.degraded);
    if (blocked) {
      results.push({ ...base, state: "blocked", reason: blocked.reason, nextCondition: blocked.nextCondition });
      continue;
    }
    const degraded = (capability === "research" || capability === "reflection")
      && facts.python !== undefined && !facts.python.ok
      ? { reason: facts.python.reason ?? "python_unavailable", nextCondition: nextCondition("python_unavailable") }
      : null;
    if (degraded) {
      results.push({ ...base, state: "degraded", reason: degraded.reason, nextCondition: degraded.nextCondition });
      continue;
    }
    results.push({ ...base, state: "ready", reason: null, nextCondition: null });
  }
  return results;
}

/** Remember when each capability last changed state so `since` is stable. */
export class CapabilityBoard {
  readonly #states = new Map<Layer10Capability, CapabilityReadiness>();

  evaluate(c: Config, facts: ReadinessFacts): CapabilityReadiness[] {
    const fresh = capabilityReadiness(c, facts);
    for (const item of fresh) {
      const previous = this.#states.get(item.capability);
      if (previous && previous.state === item.state && previous.reason === item.reason) {
        this.#states.set(item.capability, { ...item, since: previous.since });
      } else {
        this.#states.set(item.capability, item);
      }
    }
    return this.status();
  }

  status(): CapabilityReadiness[] {
    return layer10Capabilities
      .map((capability) => this.#states.get(capability))
      .filter((item): item is CapabilityReadiness => item !== undefined);
  }

  ready(capability: Layer10Capability): boolean {
    const state = this.#states.get(capability);
    return state?.state === "ready" || state?.state === "degraded";
  }
}
