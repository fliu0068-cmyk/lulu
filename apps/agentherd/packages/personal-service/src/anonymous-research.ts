import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { checkServerIdentity } from "node:tls";
import { bounded } from "./bounded.ts";
import { type PublicOriginal, publicLink } from "./public-evidence.ts";
import type { PublicResearchProvider, ResearchView } from "./public-research.ts";

type Extraction = Omit<
  PublicOriginal,
  "credentials" | "publicNetwork" | "redirected" | "url" | "fetchedAt"
>;
export interface AnonymousResearchOptions
  extends Pick<PublicResearchProvider, "choose" | "units" | "version"> {
  /** One fixed anonymous search endpoint. Only the q parameter varies. */
  searchUrl: string;
  parseSearch: (body: string) => readonly { url: string }[];
  /** Public pages share the outer deadline even on a slow connection. */
  articleTimeoutMs?: 18_000;
  /** Optional fixed API for recent links. Its parameters do not come from a model. */
  recent?: { url: string; parse: (body: string) => readonly { url: string }[] };
  /** Trusted local adapter. Attest the actual publisher of this URL and the exact passage. */
  parseOriginal: (document: {
    url: string;
    text: string;
    type: string;
    goal?: ResearchView["goal"];
    now: number;
  }) => Extraction | undefined;
  now?: () => number;
  /** Recheck the pinned permission after DNS, immediately before connecting. */
  current?: () => boolean;
}

interface Request {
  address: string;
  hostname: string;
  path: string;
  gzip?: true;
}
interface Response {
  address: string;
  status: number;
  type: string;
  body: Uint8Array;
}
/** An offline harness can simulate a single DNS resolution and a single pinned HTTPS read. */
export interface AnonymousNetwork {
  resolve: (host: string) => Promise<string[]>;
  get: (request: Request, signal: AbortSignal) => Promise<Response>;
}

const reserved = new BlockList();
for (const [ip, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  reserved.addSubnet(ip, prefix);
for (const [ip, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  reserved.addSubnet(ip, prefix, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

function publicAddress(address: string) {
  if (isIP(address) === 4) return !reserved.check(address);
  return (
    isIP(address) === 6 &&
    !address.includes("%") &&
    globalV6.check(address, "ipv6") &&
    !reserved.check(address, "ipv6")
  );
}

const maximum = 256 * 1024;

/** Bound both the download and the expanded document. Never decode a partial stream. */
export async function expandPublicPage(data: Uint8Array, signal: AbortSignal) {
  signal.throwIfAborted();
  if (data.byteLength > maximum) throw Error("Public response too large");
  const input = new Blob([Uint8Array.from(data)]).stream();
  const reader = input.pipeThrough(new DecompressionStream("gzip"), { signal }).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return Buffer.concat(chunks);
      size += value.byteLength;
      if (size > maximum) throw Error("Public response too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// Pin the checked address instead of resolving again inside an HTTP client.
// A one-use agent has no browser session, credential store, proxy or retry loop.
const direct: AnonymousNetwork = {
  resolve: async (host) => (await lookup(`${host}.`, { all: true })).map((r) => r.address),
  get: ({ address, hostname, path, gzip }, signal) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: address,
          servername: hostname,
          checkServerIdentity: (_name, cert) => checkServerIdentity(hostname, cert),
          rejectUnauthorized: true,
          path,
          agent: false,
          signal,
          method: "GET",
          maxHeaderSize: 16 * 1024,
          headers: {
            host: hostname,
            "user-agent": "LuluPersonal/1.0",
            accept: "application/json, text/html, text/plain",
            "accept-encoding": gzip ? "gzip, identity" : "identity",
          },
        },
        (res) => {
          const peer = res.socket.remoteAddress;
          const status = res.statusCode ?? 0;
          const type = res.headers["content-type"] ?? "";
          const encoding = res.headers["content-encoding"];
          if (
            peer !== address ||
            (encoding && encoding !== "identity" && !(gzip && encoding === "gzip")) ||
            Number(res.headers["content-length"] ?? 0) > maximum
          ) {
            res.destroy();
            return reject(Error("Unsupported public response"));
          }
          if (status !== 200) {
            res.destroy();
            return resolve({ address, status, type, body: new Uint8Array() });
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("error", reject);
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > maximum) return res.destroy(Error("Public response too large"));
            chunks.push(chunk);
          });
          res.on("end", () => {
            if (!res.complete) return reject(Error("Incomplete public response"));
            const data = Buffer.concat(chunks);
            if (encoding !== "gzip") return resolve({ address, status, type, body: data });
            expandPublicPage(data, signal).then(
              (body) => resolve({ address, status, type, body }),
              reject,
            );
          });
        },
      );
      req.on("error", reject);
      req.end();
    }),
};

export function anonymousPublicResearch(
  options: AnonymousResearchOptions,
  network: AnonymousNetwork = direct,
): PublicResearchProvider {
  const { searchUrl, parseSearch, parseOriginal, now = Date.now } = options;
  if (!publicLink(searchUrl) || (options.recent && !publicLink(options.recent.url)))
    throw Error("Invalid public search endpoint");
  async function get(url: URL, signal: AbortSignal, ms = 10_000) {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
    timeout.throwIfAborted();
    if (options.current && !options.current()) return;
    const addresses = await bounded(() => network.resolve(url.hostname), timeout);
    timeout.throwIfAborted();
    if (
      !addresses.length ||
      !addresses.every(publicAddress) ||
      (options.current && !options.current())
    )
      return;
    const address = addresses[0];
    const reply = await bounded(
      (s) =>
        network.get(
          {
            address,
            hostname: url.hostname,
            path: url.pathname + url.search,
            ...(options.recent ? { gzip: true as const } : {}),
          },
          s,
        ),
      timeout,
    );
    timeout.throwIfAborted();
    if (
      (options.current && !options.current()) ||
      reply.address !== address ||
      !publicAddress(reply.address)
    )
      return;
    if (reply.status === 429 || reply.status >= 500) return "temporary" as const;
    if (
      reply.status !== 200 ||
      !reply.body.length ||
      reply.body.length > maximum ||
      !/^(?:application\/json|text\/(?:html|plain))(?:\s*;\s*charset\s*=\s*"?utf-8"?)?$/iu.test(
        reply.type,
      )
    )
      return;
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(reply.body), type: reply.type };
  }
  let webAvailable = 0;
  return {
    version: options.version,
    units: options.units,
    choose: options.choose,
    async search({ query, index }, signal) {
      const recent = index === "recent" ? options.recent : undefined;
      if (index === "recent" && !recent) throw Error("Unavailable index");
      if (!recent && options.recent) {
        // Anonymous general search has a per-IP one-request-per-second limit.
        // Do not spin, use another credential or retry within a single reservation.
        const at = now();
        if (at < webAvailable) throw Error("Index cooling down");
        webAvailable = at + 1000;
      }
      const url = new URL(recent?.url ?? searchUrl);
      if (recent) {
        url.searchParams.set("query", query);
        url.searchParams.set("tags", "story");
        url.searchParams.set("hitsPerPage", "15");
      } else url.searchParams.set("q", query);
      const document = await get(url, signal);
      if (!document) {
        if (options.recent) throw Error("Search response unavailable");
        return [];
      }
      if (document === "temporary") return document;
      if (options.recent && !/^application\/json(?:;|$)/iu.test(document.type))
        throw Error("Invalid index response");
      return (recent?.parse ?? parseSearch)(document.text)
        .slice(0, 20)
        .filter((hit) => publicLink(hit?.url))
        .map(({ url }) => ({ url }));
    },
    async read({ url }, signal, goal) {
      if (!publicLink(url)) return;
      const document = await get(
        new URL(url),
        signal,
        options.articleTimeoutMs === 18_000 ? 18_000 : 10_000,
      );
      if (!document || document === "temporary") return document;
      if (
        /^text\/html/iu.test(document.type) &&
        /<input\b[^>]*\btype\s*=\s*["']?password\b/iu.test(document.text)
      )
        return;
      const page = parseOriginal({ ...document, url, goal, now: now() });
      if (!page?.trusted || !page.excerpt || !document.text.includes(page.excerpt)) return;
      return {
        ...page,
        url,
        fetchedAt: now(),
        credentials: "omit",
        redirected: false,
        publicNetwork: true,
      };
    },
  };
}
