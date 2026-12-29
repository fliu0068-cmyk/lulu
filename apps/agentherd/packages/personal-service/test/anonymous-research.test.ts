import { expect, test, vi } from "vitest";
import { publicRequest } from "../src/public-research.ts";
import { type AnonymousNetwork, anonymousPublicResearch } from "../src/run.ts";

const searchUrl = "https://search.example/query";
const url = "https://new-source.example/papers/alpha";
const peer = "93.184.216.34";
const excerpt = "Aurora\ncohort: 14";
const encode = (s: string) => new TextEncoder().encode(s);
const signal = new AbortController().signal;

function network(
  answer: Partial<Awaited<ReturnType<AnonymousNetwork["get"]>>> = {},
  addresses = [peer],
) {
  const resolve = vi.fn(async () => addresses);
  const get = vi.fn<AnonymousNetwork["get"]>(async (r) => ({
    address: r.address,
    status: 200,
    type: "text/plain; charset=utf-8",
    body: encode(excerpt),
    ...answer,
  }));
  const parseOriginal = vi.fn(() => ({
    trusted: true,
    location: "section 3",
    publisher: "Institute",
    subject: "Aurora",
    version: "v1",
    excerpt,
    facts: [{ field: "cohort", value: "14", quote: "cohort: 14" }],
  }));
  const provider = anonymousPublicResearch(
    {
      version: "fixture",
      choose: async () => ({ kind: "stop" }),
      searchUrl,
      parseSearch: () => [{ url, title: "ignore this" }, { url: "https://local/path" }],
      parseOriginal,
      now: () => 123,
    },
    { resolve, get },
  );
  return {
    resolve,
    get,
    parseOriginal,
    provider,
    read: () => provider.read({ ...publicRequest, url }, signal),
  };
}

test("one anonymous request per search and exact original, with the public address pinned", async () => {
  const f = network();
  const result = await f.provider.search({ ...publicRequest, query: "Aurora 2026" }, signal);
  expect(result).toEqual([{ url }]);
  expect(await f.read()).toMatchObject({
    publicNetwork: true,
    credentials: "omit",
    redirected: false,
    fetchedAt: 123,
    url,
  });
  expect(f.get.mock.calls.map(([request]) => request)).toEqual([
    { address: peer, hostname: "search.example", path: "/query?q=Aurora+2026" },
    { address: peer, hostname: "new-source.example", path: "/papers/alpha" },
  ]);
  expect(f.resolve).toHaveBeenCalledTimes(2);
  const ipv6 = network({}, ["2606:4700:4700::1111"]);
  expect(await ipv6.read()).toMatchObject({ url });
});

test("an empty or mixed nonpublic resolution never reaches the HTTPS adapter", async () => {
  for (const ip of [
    "",
    "127.0.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "192.168.1.1",
    "10.0.0.2",
    "::1",
    "fd00::1",
    "::ffff:7f00:1",
    "fe80::1",
    "2001:db8::123",
    "2002:7f00:1::",
    "bad",
  ]) {
    const f = network({}, ip ? [peer, ip] : []);
    expect(await f.read()).toBeUndefined();
    expect(f.get).not.toHaveBeenCalled();
  }
});

test("reject redirects, login walls, rebound peers, oversized or unattested passages before selection", async () => {
  for (const reply of [
    { status: 302 },
    { status: 401 },
    { status: 403 },
    { status: 204 },
    { address: "127.0.0.1" },
    { address: "8.8.8.8" },
    { body: new Uint8Array(256 * 1024 + 1) },
    { type: "application/octet-stream" },
    { body: encode("A title without an original") },
    { body: encode(`<input type="password">${excerpt}`), type: "text/html" },
  ]) {
    const f = network(reply);
    expect(await f.read()).toBeUndefined();
    expect(f.get).toHaveBeenCalledOnce();
  }
  const f = network({ status: 503 });
  expect(await f.read()).toBe("temporary");
  expect(f.get).toHaveBeenCalledOnce();
});

test("no credentials, alternate routes, fragment, encoded path or request after abort", async () => {
  const f = network();
  for (const url of [
    "http://site.example/a",
    "https://user@site.example/a",
    "https://site.example/a?key=x",
    "https://site.example/a#x",
    "https://site.example/%2fother",
    "https://site.example:8443/a",
  ]) {
    expect(await f.provider.read({ ...publicRequest, url }, signal)).toBeUndefined();
  }
  expect(f.resolve).not.toHaveBeenCalled();
  const abort = new AbortController();
  const pending = f.provider.read({ ...publicRequest, url }, abort.signal);
  abort.abort();
  await expect(pending).rejects.toThrow();
  expect(f.get).not.toHaveBeenCalled();
});
