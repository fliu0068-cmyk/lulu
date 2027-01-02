// Canonical HTTPS source-address checks used before any adapter I/O (W07).
// These are deliberately stricter than generic URL parsing: no credentials,
// query strings, fragments, percent escapes, traversal or private paths.

export type SourceUrlCheck =
  | { readonly ok: true; readonly url: string; readonly origin: string }
  | { readonly ok: false; readonly reason: string };

const PRIVATE_HOST_SUFFIXES = [
  ".localhost", ".local", ".internal", ".home", ".arpa", ".lan", ".onion", ".invalid",
] as const;
const PRIVATE_PATH_SEGMENTS = new Set([
  "private", "private-data", "login", "signin", "sign-in", "logout", "account",
  "accounts", "admin", "settings", "internal", "local", "drafts",
]);
const HOST_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/u;
const PATH_PATTERN = /^\/[A-Za-z0-9._~/-]+$/u;

function isIpLiteral(hostname: string): boolean {
  if (hostname.startsWith("[") || hostname.endsWith("]")) return true;
  return /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname);
}

export function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || isIpLiteral(host)) return true;
  return PRIVATE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

export function canonicalOrigin(raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== "/") return null;
    if (!HOST_PATTERN.test(url.hostname) || isPrivateHostname(url.hostname)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function validateSourceUrl(raw: unknown): SourceUrlCheck {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024) return { ok: false, reason: "invalid_url" };
  if (/[\s\u0000-\u001f\u007f]/u.test(raw)) return { ok: false, reason: "invalid_url" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "invalid_url" };
  if (url.username || url.password) return { ok: false, reason: "invalid_url" };
  if (url.search || url.hash) return { ok: false, reason: "invalid_url" };
  if (url.port !== "") return { ok: false, reason: "invalid_url" };
  // Exact canonical form catches percent-encoded traversal, uppercase hosts,
  // duplicate slashes and other alternate spellings of the same target.
  if (url.href !== raw) return { ok: false, reason: "invalid_url" };
  if (!HOST_PATTERN.test(url.hostname)) return { ok: false, reason: "invalid_url" };
  if (isPrivateHostname(url.hostname)) return { ok: false, reason: "private_host" };
  if (url.pathname === "/" || url.pathname.endsWith("/")) return { ok: false, reason: "invalid_url" };
  if (!PATH_PATTERN.test(url.pathname)) return { ok: false, reason: "invalid_url" };
  for (const segment of url.pathname.split("/")) {
    if (!segment) continue;
    if (segment === "." || segment === "..") return { ok: false, reason: "invalid_url" };
    if (PRIVATE_PATH_SEGMENTS.has(segment.toLowerCase())) return { ok: false, reason: "private_path" };
  }
  return { ok: true, url: url.href, origin: url.origin };
}
