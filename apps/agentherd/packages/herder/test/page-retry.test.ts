// E2E-LULU-READ-RETRY. Exercise the real tools without a network or credentials.
import { afterEach, expect, it, vi } from "vitest";
import { LOOKUP_TIMEOUT_MS, Lookup, lookupTools } from "../src/lookup.ts";

const url = "https://example.org/news";
const resolve = async () => ["93.184.216.34"];
const page = () => new Response("read once", { headers: { "content-type": "text/plain" } });
const problem = (status: number) => new Response("unavailable", { status });
afterEach(() => {
  vi.useRealTimers();
});

it.each([502, 503, 504])("waits before recovering a public GET after %i", async (status) => {
  vi.useFakeTimers();
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(problem(status))
    .mockResolvedValueOnce(page());
  const read = new Lookup({ fetch, resolve }).read(url, 500).then(
    (text) => ({ text }),
    (error: unknown) => ({ error }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(500);
  await expect(read).resolves.toMatchObject({ text: expect.stringContaining("read once") });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  expect(fetch.mock.calls[0][1]?.signal).toBe(fetch.mock.calls[1][1]?.signal);
});

it("rechecks a redirected address and never replenishes the retry after another hop", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(problem(503))
    .mockResolvedValueOnce(Response.redirect("https://other.example/page"))
    .mockResolvedValueOnce(problem(502))
    .mockResolvedValueOnce(page());
  const dns = vi.fn(resolve);
  await expect(new Lookup({ fetch, resolve: dns }).read(url, 500)).rejects.toThrow("answered 502");
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(dns.mock.calls).toEqual([["example.org"], ["example.org"], ["other.example"]]);
});

it("rechecks the address after a reset and stops on a private answer", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }))
    .mockResolvedValueOnce(page());
  const dns = vi
    .fn(resolve)
    .mockResolvedValueOnce(["93.184.216.34"])
    .mockResolvedValueOnce(["127.0.0.1"]);
  await expect(new Lookup({ fetch, resolve: dns }).read(url, 500)).rejects.toThrow(
    "only public sites",
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(dns).toHaveBeenCalledTimes(2);
});

it.each([400, 401, 403, 404, 429, 500, 501])("does not retry status %i", async (status) => {
  const fetch = vi.fn(async () => problem(status));
  await expect(new Lookup({ fetch, resolve }).read(url, 500)).rejects.toThrow("answered " + status);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("respects Retry-After, even on a gateway error", async () => {
  const fetch = vi.fn(
    async () => new Response("", { status: 503, headers: { "Retry-After": "120" } }),
  );
  await expect(new Lookup({ fetch, resolve }).read(url, 500)).rejects.toThrow("answered 503");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("leaves arbitrary transport errors alone", async () => {
  const fetch = vi.fn(async () => {
    throw Error("unexpected");
  });
  await expect(new Lookup({ fetch, resolve }).read(url, 500)).rejects.toThrow("unexpected");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("shares the page deadline across the wait and never resets it", async () => {
  const expired = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(expired.signal);
  try {
    const fetch = vi.fn(async () => {
      queueMicrotask(() => expired.abort());
      return problem(503);
    });
    await expect(new Lookup({ fetch, resolve }).read(url, 500)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(timeout).toHaveBeenCalledWith(LOOKUP_TIMEOUT_MS);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    timeout.mockRestore();
  }
});

it("forwards tool cancellation during backoff without another fetch", async () => {
  const abort = new AbortController();
  const fetch = vi.fn(async () => {
    setImmediate(() => abort.abort());
    return problem(503);
  });
  const read = lookupTools({ fetch, resolve }).find((t) => t.name === "web_read");
  if (!read) throw Error("missing web_read");
  await expect(read.execute("one", { url }, abort.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("never retries the GitHub API as a public page", async () => {
  const fetch = vi.fn(async () => problem(503));
  await expect(
    new Lookup({ fetch, resolve }).read("https://api.github.com/repos/org/repo", 500),
  ).rejects.toThrow("answered 503");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("recovers a reset once while preserving the original URL", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(Object.assign(Error("connection lost"), { code: "UND_ERR_SOCKET" }))
    .mockResolvedValueOnce(page());
  await expect(new Lookup({ fetch, resolve }).read(url, 500)).resolves.toContain("read once");
  expect(fetch.mock.calls.map(([link]) => String(link))).toEqual([url, url]);
});
