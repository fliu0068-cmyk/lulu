// Layer-10 W08: per-question public research plans derived from a verified W03
// registration target and the host's public scope/source catalog (E step 2).
//
// This module is pure: no clock, no store, no socket, no model. It never copies
// owner conversation text into a plan. The only owner-derived input is read
// defensively to REJECT a public term/label/claim that repeats it; nothing
// private is returned to the caller or persisted.
//
// The catalog is operator/host configuration, not a discovered fact. A plan
// produced here holds only the intended public queries/sources/scope. Search
// hits, documents, quotes and evidence are discovered later by the W07/W08
// runtime and live in separate tables.
import type { DelegationDecisionRecord, RegistrationRecord } from "../controls/index.ts";
import type {
  ResearchClaimInput, ResearchRegistrationPlan, ResearchSourcePlanInput, ResearchSourceTarget, ResearchWindow,
} from "./types.ts";
import { normalizeKey, researchDigest } from "./support.ts";

export type PublicResearchSourceType = "subscription" | "release" | "paper" | "page";

/** One public research dimension of a catalog target (for example the
 * release-notes dimension or the security-advisory dimension of one project). */
export interface PublicResearchDimension {
  /** Stable public id; the owner never sees or sets it directly. */
  readonly dimensionId: string;
  readonly label?: string;
  readonly hypothesis: string;
  readonly claims: readonly ResearchClaimInput[];
  /** Public search terms, already bounded by the host's public scope. */
  readonly terms: readonly string[];
  /** Canonical public origins this dimension may search/read. */
  readonly origins: readonly string[];
  readonly sourceIds?: readonly string[];
  readonly sourceTypes?: readonly PublicResearchSourceType[];
  /** Host-known canonical article targets (release notes, advisories, ...). */
  readonly targets?: readonly ResearchSourceTarget[];
  readonly readWindow?: ResearchWindow | null;
  readonly applicableWindow?: ResearchWindow | null;
  readonly domain?: string | null;
  readonly planRevision?: string;
  readonly importance?: number;
  /** True only when the public catalog declares a single applicable official
   *  source sufficient; the default remains two independent families. */
  readonly singleSourceOk?: boolean;
  /**
   * Public aliases (catalog text, never emitted) used only for program-side
   * selection when one target has several dimensions and the verified owner
   * delegation supplied a `source_quote` naming the public dimension.
   */
  readonly selectors?: readonly string[];
}

export interface PublicResearchTarget {
  /** Must equal the verified W03 catalog target id. */
  readonly targetId: string;
  readonly label?: string;
  /** Optional public project grouping; dimensions of one project stay distinct. */
  readonly project?: string;
  readonly dimensions: readonly PublicResearchDimension[];
}

export interface PublicResearchCatalog {
  readonly targets: readonly PublicResearchTarget[];
  /** The host's configured public query scope (intersection bound). */
  readonly allowedTerms: readonly string[];
  /** Canonical origins from the curated public-source registry (intersection bound). */
  readonly allowedOrigins: readonly string[];
  readonly allowedSourceIds?: readonly string[];
  readonly allowedSourceTypes?: readonly PublicResearchSourceType[];
  /** Outer bound for every dimension's read window; null = no host bound. */
  readonly readWindow?: ResearchWindow | null;
  readonly applicableWindow?: ResearchWindow | null;
}

export type CatalogPlanResolution =
  | {
    readonly ok: true;
    readonly plan: ResearchRegistrationPlan;
    readonly targetId: string;
    readonly dimensionId: string;
  }
  | { readonly ok: false; readonly reason: string };

const PRIVATE_HOST_SUFFIXES = [
  ".localhost", ".local", ".internal", ".home", ".arpa", ".lan", ".onion", ".invalid",
] as const;
const PRIVATE_PATH_SEGMENTS = new Set([
  "private", "private-data", "login", "signin", "sign-in", "logout", "account", "accounts",
  "admin", "settings", "internal", "local", "drafts",
]);
const HOST_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/u;
const PATH_PATTERN = /^\/[A-Za-z0-9._~/-]+$/u;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

function isIpLiteral(hostname: string): boolean {
  if (hostname.startsWith("[") || hostname.endsWith("]")) return true;
  return /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname);
}

function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || isIpLiteral(host)) return true;
  return PRIVATE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** Canonical HTTPS origin (no credentials/path/query/fragment), or null. */
export function canonicalPublicOrigin(raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== "/") return null;
  if (!HOST_PATTERN.test(url.hostname) || isPrivateHostname(url.hostname)) return null;
  if (url.href !== raw && url.href !== raw + "/") return null;
  return url.origin;
}

/** Canonical HTTPS article URL (no credentials/query/fragment/percent escapes). */
export function canonicalPublicUrl(raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024) return null;
  if (CONTROL_CHARS.test(raw) || /[\s]/u.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  if (url.port !== "" || url.href !== raw) return null;
  if (!HOST_PATTERN.test(url.hostname) || isPrivateHostname(url.hostname)) return null;
  if (url.pathname === "/" || url.pathname.endsWith("/") || !PATH_PATTERN.test(url.pathname)) return null;
  for (const segment of url.pathname.split("/")) {
    if (!segment) continue;
    if (segment === "." || segment === "..") return null;
    if (PRIVATE_PATH_SEGMENTS.has(segment.toLowerCase())) return null;
  }
  return url.href;
}

function validWindow(window: ResearchWindow | null | undefined): window is ResearchWindow | null {
  return window === null || window === undefined
    || (Number.isFinite(window.from) && Number.isFinite(window.to) && window.from < window.to);
}

function windowInside(inner: ResearchWindow, outer: ResearchWindow): boolean {
  return inner.from >= outer.from && inner.to <= outer.to;
}

function ownerSnippets(decision: DelegationDecisionRecord | null): string[] {
  if (!decision) return [];
  const values = [decision.quoteSpan, decision.timeQuote, decision.sourceQuote, decision.basis];
  return values
    .map((value) => (typeof value === "string" ? normalizeKey(value) : ""))
    .filter((value) => value.length >= 2);
}

/** True when public text repeats (or is contained in) a verified owner snippet. */
function copiesOwnerText(text: string, snippets: readonly string[], minSnippet = 2): boolean {
  const key = normalizeKey(text);
  if (!key) return false;
  return snippets.some((snippet) => {
    if (snippet.length < minSnippet) return false;
    if (key.includes(snippet)) return true;
    return key.length >= minSnippet && snippet.includes(key);
  });
}

/**
 * Resolve the public plan for one verified W03 registration. Returns a stable,
 * public-only `ResearchRegistrationPlan` or a stable refusal reason. A caller
 * (the `processRegistrations` plan hook) maps `ok:false` to `null`, which W08
 * records as `blocked`/`plan_unavailable` without creating a question or doing
 * any external I/O.
 */
export function resolveCatalogRegistrationPlan(
  catalog: PublicResearchCatalog,
  registration: RegistrationRecord,
  decision: DelegationDecisionRecord | null,
): CatalogPlanResolution {
  if (!catalog || typeof catalog !== "object" || !catalog.targets) return { ok: false, reason: "invalid_catalog" };
  if (registration.purpose !== "research") return { ok: false, reason: "purpose_not_research" };
  const targetId = String(registration.targetId ?? "").trim();
  if (!targetId) return { ok: false, reason: "invalid_target" };
  const matches = catalog.targets.filter((target) => target.targetId === targetId);
  if (matches.length === 0) return { ok: false, reason: "target_not_in_catalog" };
  if (matches.length > 1) return { ok: false, reason: "duplicate_catalog_target" };
  const target = matches[0]!;
  const dimensions = target.dimensions ?? [];
  if (dimensions.length === 0) return { ok: false, reason: "no_public_dimension" };

  const pinned = registration.planRevision && registration.planRevision !== "0"
    ? registration.planRevision : null;
  let selected: PublicResearchDimension | null = null;
  if (pinned) {
    const byRevision = dimensions.filter((entry) =>
      entry.planRevision === pinned || entry.dimensionId === pinned);
    if (byRevision.length === 1) selected = byRevision[0] ?? null;
    else if (byRevision.length === 0 && dimensions.length === 1) selected = dimensions[0] ?? null;
    else return { ok: false, reason: byRevision.length > 1 ? "dimension_ambiguous" : "dimension_unknown" };
  } else if (dimensions.length === 1) {
    selected = dimensions[0] ?? null;
  } else {
    // Several public dimensions for one target: only select when the verified
    // owner source quote names exactly one public alias. The quote is never
    // copied; the selected dimension contributes only public catalog terms.
    const quote = normalizeKey(decision?.sourceQuote ?? "");
    if (quote.length >= 2) {
      const bySelector = dimensions.filter((entry) => (entry.selectors ?? []).some((selector) => {
        const key = normalizeKey(selector);
        return key.length >= 2 && (quote.includes(key) || key.includes(quote));
      }));
      if (bySelector.length === 1) selected = bySelector[0] ?? null;
    }
    if (!selected) return { ok: false, reason: "dimension_ambiguous" };
  }
  if (!selected) return { ok: false, reason: "no_public_dimension" };
  const dimension: PublicResearchDimension = selected;

  const snippets = ownerSnippets(decision);
  // Public scope allow-lists: the catalog can only narrow the operator's
  // configured public terms/origins/types/ids.
  const allowedTerms = new Set((catalog.allowedTerms ?? []).map(normalizeKey).filter(Boolean));
  const allowedOrigins = new Set<string>();
  for (const raw of catalog.allowedOrigins ?? []) {
    const origin = canonicalPublicOrigin(raw);
    if (!origin) return { ok: false, reason: "invalid_allowed_origin" };
    allowedOrigins.add(origin);
  }
  const allowedTypes = catalog.allowedSourceTypes && catalog.allowedSourceTypes.length > 0
    ? new Set(catalog.allowedSourceTypes)
    : new Set<PublicResearchSourceType>(["subscription", "release", "paper", "page"]);
  const allowedIds = catalog.allowedSourceIds && catalog.allowedSourceIds.length > 0
    ? new Set(catalog.allowedSourceIds) : null;

  const terms: string[] = [];
  for (const raw of dimension.terms ?? []) {
    if (typeof raw !== "string") return { ok: false, reason: "invalid_term" };
    const term = raw.normalize("NFKC").replace(/\s+/gu, " ").trim();
    if (!term || term.length > 200 || CONTROL_CHARS.test(term)) return { ok: false, reason: "invalid_term" };
    if (!allowedTerms.has(normalizeKey(term))) return { ok: false, reason: "term_not_in_public_scope" };
    if (copiesOwnerText(term, snippets)) return { ok: false, reason: "private_owner_text" };
    if (!terms.includes(term)) terms.push(term);
  }

  const origins: string[] = [];
  for (const raw of dimension.origins ?? []) {
    if (typeof raw !== "string") return { ok: false, reason: "invalid_origin" };
    const origin = canonicalPublicOrigin(raw);
    if (!origin) return { ok: false, reason: "invalid_origin" };
    if (!allowedOrigins.has(origin)) return { ok: false, reason: "origin_not_in_public_scope" };
    if (!origins.includes(origin)) origins.push(origin);
  }
  if (origins.length === 0) return { ok: false, reason: "empty_public_sources" };

  const sourceTypes: PublicResearchSourceType[] = [
    ...new Set<PublicResearchSourceType>(dimension.sourceTypes ?? ["page"]),
  ];
  if (sourceTypes.length === 0) sourceTypes.push("page");
  for (const type of sourceTypes) {
    if (!allowedTypes.has(type)) return { ok: false, reason: "source_type_not_allowed" };
  }
  const sourceIds: string[] = [];
  for (const raw of dimension.sourceIds ?? []) {
    const id = String(raw ?? "").trim();
    if (!id) continue;
    if (allowedIds !== null && !allowedIds.has(id)) return { ok: false, reason: "source_id_not_allowed" };
    if (!sourceIds.includes(id)) sourceIds.push(id);
  }

  const targets: ResearchSourceTarget[] = [];
  for (const raw of dimension.targets ?? []) {
    const url = canonicalPublicUrl(String(raw.canonicalUrl ?? ""));
    if (!url) return { ok: false, reason: "invalid_target_url" };
    if (!origins.includes(new URL(url).origin)) return { ok: false, reason: "target_origin_not_in_scope" };
    const sourceType = raw.sourceType ?? "page";
    if (!sourceTypes.includes(sourceType)) return { ok: false, reason: "target_source_type_not_allowed" };
    const sourceId = raw.sourceId === undefined || raw.sourceId === null ? null : String(raw.sourceId).trim() || null;
    if (sourceId !== null && allowedIds !== null && !allowedIds.has(sourceId)) {
      return { ok: false, reason: "target_source_id_not_allowed" };
    }
    targets.push({ canonicalUrl: url, sourceType, sourceId });
  }
  if (terms.length === 0 && targets.length === 0) return { ok: false, reason: "empty_public_scope" };

  const outerRead = validWindow(catalog.readWindow) ? catalog.readWindow ?? null : undefined;
  const outerApplicable = validWindow(catalog.applicableWindow) ? catalog.applicableWindow ?? null : undefined;
  if (outerRead === undefined || outerApplicable === undefined) return { ok: false, reason: "invalid_allowed_window" };
  if (!validWindow(dimension.readWindow) || !validWindow(dimension.applicableWindow)) {
    return { ok: false, reason: "invalid_window" };
  }
  let readWindow = dimension.readWindow ?? null;
  let applicableWindow = dimension.applicableWindow ?? null;
  if (dimension.readWindow && outerRead && !windowInside(dimension.readWindow, outerRead)) {
    return { ok: false, reason: "read_window_out_of_scope" };
  }
  if (dimension.applicableWindow && outerApplicable && !windowInside(dimension.applicableWindow, outerApplicable)) {
    return { ok: false, reason: "applicable_window_out_of_scope" };
  }
  if (readWindow === null && outerRead !== null) readWindow = outerRead;
  if (applicableWindow === null && outerApplicable !== null) applicableWindow = outerApplicable;

  const hypothesisRaw = String(dimension.hypothesis ?? "").trim().slice(0, 2_000);
  if (!hypothesisRaw) return { ok: false, reason: "invalid_hypothesis" };
  if (copiesOwnerText(hypothesisRaw, snippets, 4)) return { ok: false, reason: "private_owner_text" };
  const labelRaw = String(dimension.label ?? target.label ?? hypothesisRaw).trim().slice(0, 200);
  if (!labelRaw) return { ok: false, reason: "invalid_label" };
  if (copiesOwnerText(labelRaw, snippets, 4)) return { ok: false, reason: "private_owner_text" };
  const claims: ResearchClaimInput[] = [];
  for (const raw of dimension.claims ?? []) {
    const claimRef = String(raw?.claimRef ?? "").trim().slice(0, 80);
    const text = String(raw?.text ?? "").trim().slice(0, 2_000);
    if (!claimRef || !text) return { ok: false, reason: "invalid_claim" };
    if (claims.some((claim) => claim.claimRef === claimRef)) return { ok: false, reason: "duplicate_claim_ref" };
    if (copiesOwnerText(text, snippets, 4)) return { ok: false, reason: "private_owner_text" };
    claims.push({ claimRef, text });
  }
  if (claims.length === 0) return { ok: false, reason: "claims_required" };

  const dimensionId = String(dimension.dimensionId ?? "").trim();
  if (!dimensionId) return { ok: false, reason: "invalid_dimension" };
  const planRevision = pinned ?? (dimension.planRevision?.trim()
    || "public-" + researchDigest(
      targetId, dimensionId, JSON.stringify(claims),
      terms.map(normalizeKey).sort().join("|"), [...origins].sort().join("|"),
      targets.map((entry) => entry.canonicalUrl).sort().join("|"),
    ).slice(0, 16));

  const sourcePlan: ResearchSourcePlanInput = {
    terms, origins, sourceIds, sourceTypes, targets,
    readWindow, applicableWindow, domain: dimension.domain ?? undefined,
  };
  const importance = typeof dimension.importance === "number" && Number.isFinite(dimension.importance)
    ? Math.max(0, Math.min(1, dimension.importance)) : undefined;
  const plan: ResearchRegistrationPlan = {
    hypothesis: hypothesisRaw, label: labelRaw,
    claims,
    sourcePlan,
    planRevision,
    ...(importance !== undefined ? { importance } : {}),
    ...(dimension.singleSourceOk === true ? { singleSourceOk: true } : {}),
  };
  return { ok: true, plan, targetId, dimensionId };
}

/**
 * Build the W08 `registrationPlan` hook from an explicit public catalog.
 * The hook only reads the verified registration target/plan revision and the
 * public verification decision's source quote; it never copies owner text.
 */
export function createCatalogRegistrationPlan(
  catalog: PublicResearchCatalog,
): (registration: RegistrationRecord, decision: DelegationDecisionRecord | null) => ResearchRegistrationPlan | null {
  return (registration, decision) => {
    const resolved = resolveCatalogRegistrationPlan(catalog, registration, decision);
    return resolved.ok ? resolved.plan : null;
  };
}

/** Host-config view of one curated public source (same shape as `publicSources`). */
export interface PublicResearchSourceConfig {
  readonly topic: string;
  readonly origin: string;
  readonly query?: string;
}

/** Operator/host target view used when no explicit dimensions are authored yet. */
export interface PublicResearchTargetConfig {
  readonly targetId: string;
  readonly label?: string;
  readonly project?: string;
  /** Explicit dimensions win over derivation when present. */
  readonly dimensions?: readonly PublicResearchDimension[];
  /** Optional overrides for the derived single dimension. */
  readonly dimensionId?: string;
  readonly hypothesis?: string;
  readonly claims?: readonly ResearchClaimInput[];
  readonly domain?: string | null;
  readonly singleSourceOk?: boolean;
  readonly terms?: readonly string[];
  readonly origins?: readonly string[];
}

export interface BuildPublicResearchCatalogInput {
  readonly targets: readonly PublicResearchTargetConfig[];
  /** `effective.query.publicScope` (operator-configured public terms). */
  readonly publicScope: readonly string[];
  /** `publicSources` (operator-curated public origins/topics). */
  readonly sources: readonly PublicResearchSourceConfig[];
  readonly allowedSourceTypes?: readonly PublicResearchSourceType[];
  readonly readWindow?: ResearchWindow | null;
  readonly applicableWindow?: ResearchWindow | null;
}

function targetTokens(target: PublicResearchTargetConfig): string[] {
  const raw = [target.targetId, target.label, target.project].filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  const tokens = new Set<string>();
  for (const value of raw) {
    const key = normalizeKey(value);
    if (key.length >= 2) tokens.add(key);
    // A hyphenated target id also matches a space-separated public term.
    const spaced = key.replace(/[-_/:.]+/gu, " ").replace(/\s+/gu, " ").trim();
    if (spaced.length >= 2) tokens.add(spaced);
  }
  return [...tokens];
}

/**
 * Derive per-target public scopes from the existing host configuration: a
 * public term/source belongs to the target whose public token is the unique
 * most specific match. A term/source that matches two targets equally (or
 * none) is dropped rather than sent to both; explicit `dimensions` can be
 * supplied by the host when its public catalog is more structured.
 */
export function buildPublicResearchCatalog(input: BuildPublicResearchCatalogInput): PublicResearchCatalog {
  const publicTerms: string[] = [];
  for (const raw of input.publicScope ?? []) {
    if (typeof raw !== "string") continue;
    const term = raw.normalize("NFKC").replace(/\s+/gu, " ").trim();
    if (!term || term.length > 200 || CONTROL_CHARS.test(term)) continue;
    if (!publicTerms.includes(term)) publicTerms.push(term);
  }
  const publicSources: { topic: string; origin: string; query: string }[] = [];
  for (const source of input.sources ?? []) {
    const origin = canonicalPublicOrigin(source?.origin ?? "");
    if (!origin) continue;
    publicSources.push({
      topic: String(source.topic ?? ""), origin,
      query: typeof source.query === "string" ? source.query : "",
    });
  }
  const targets = input.targets ?? [];
  const tokens = targets.map(targetTokens);
  const pickTarget = (text: string): number | null => {
    const key = normalizeKey(text).replace(/[-_/:.]+/gu, " ").replace(/\s+/gu, " ").trim();
    if (!key) return null;
    let best: { index: number; length: number } | null = null;
    let tie = false;
    for (let index = 0; index < targets.length; index += 1) {
      let longest = 0;
      for (const token of tokens[index] ?? []) {
        if (token.length > longest && key.includes(token)) longest = token.length;
      }
      if (longest === 0) continue;
      if (best === null || longest > best.length) {
        best = { index, length: longest };
        tie = false;
      } else if (longest === best.length) {
        tie = true;
      }
    }
    return best === null || tie ? null : best.index;
  };

  const termsByTarget = targets.map(() => [] as string[]);
  for (const term of publicTerms) {
    const index = pickTarget(term);
    if (index === null) continue;
    if (!termsByTarget[index]!.includes(term)) termsByTarget[index]!.push(term);
  }
  const originsByTarget = targets.map(() => [] as string[]);
  for (const source of publicSources) {
    const index = pickTarget(source.topic + " " + source.query);
    if (index === null) continue;
    if (!originsByTarget[index]!.includes(source.origin)) originsByTarget[index]!.push(source.origin);
  }

  const allowedOrigins = [...new Set(publicSources.map((source) => source.origin))];
  const catalogTargets: PublicResearchTarget[] = targets.map((target, index) => {
    if (target.dimensions && target.dimensions.length > 0) {
      return {
        targetId: target.targetId, ...(target.label !== undefined ? { label: target.label } : {}),
        ...(target.project !== undefined ? { project: target.project } : {}),
        dimensions: target.dimensions,
      };
    }
    const label = (target.label ?? target.targetId).trim();
    const terms = target.terms ?? termsByTarget[index] ?? [];
    const origins = target.origins ?? originsByTarget[index] ?? [];
    return {
      targetId: target.targetId, label, ...(target.project !== undefined ? { project: target.project } : {}),
      dimensions: [{
        dimensionId: target.dimensionId ?? "public-updates",
        label,
        hypothesis: target.hypothesis ?? label + ": public updates are verifiable",
        claims: target.claims ?? [{ claimRef: "public-update", text: label + " has verifiable public updates" }],
        terms, origins,
        sourceTypes: [...(input.allowedSourceTypes ?? ["page"])],
        ...(target.domain !== undefined ? { domain: target.domain } : {}),
        ...(target.singleSourceOk === true ? { singleSourceOk: true } : {}),
      }],
    };
  });
  return {
    targets: catalogTargets,
    allowedTerms: publicTerms,
    allowedOrigins,
    ...(input.allowedSourceTypes ? { allowedSourceTypes: [...input.allowedSourceTypes] } : {}),
    readWindow: input.readWindow ?? null,
    applicableWindow: input.applicableWindow ?? null,
  };
}
