import type { ProviderMeteringDecision, ProviderPath } from "./types.ts";

/**
 * Decide whether a provider path can be constrained by the host-visible meter.
 *
 * `reserve` counts one host-visible provider request. If the gateway retries
 * transparently, runs more than one request per host call, or hides request
 * count, the meter cannot be the only gate. A path that requires a hard
 * provider-request limit is refused; otherwise the host may continue but must
 * report an unknown cost basis instead of treating its visible count as an
 * exact provider bill.
 */
export function checkProviderMetering(
  path: ProviderPath, options: { requireHardLimit?: boolean } = {},
): ProviderMeteringDecision {
  const bounded = path.visibleAttempts && path.requestsPerHostCall === 1 && !path.transparentRetries;
  if (!bounded) {
    if (options.requireHardLimit === true) {
      return {
        allowed: false,
        reason: "unmetered_provider_retry",
        costBasis: "unknown",
        reportUnknownCost: true,
        nextCondition: "disable_transparent_retry_or_use_metered_path",
      };
    }
    return {
      allowed: true,
      reason: "host_visible_count_only",
      costBasis: "none",
      reportUnknownCost: true,
      nextCondition: "settle_with_unknown_cost",
    };
  }
  if (!path.usageVisible) {
    return {
      allowed: true,
      reason: "provider_usage_hidden",
      costBasis: "unknown",
      reportUnknownCost: true,
      nextCondition: "settle_with_unknown_cost",
    };
  }
  return { allowed: true, reason: null, costBasis: "exact", reportUnknownCost: false, nextCondition: null };
}
