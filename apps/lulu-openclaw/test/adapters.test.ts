import assert from "node:assert/strict";
import test from "node:test";
import { main, sessionKey } from "../src/config.ts";
import { pdfTool } from "../src/desktop.ts";
import { article, candidateUrl, research } from "../src/research.ts";

const signal = new AbortController().signal;
const origin = "https://research.example.org";
const plain = "This is a long paragraph documenting the verified Titan discovery on a publisher's original page.";
const url = origin + "/news/titan";
const html = '<html><head><link rel="canonical" href="' + url + '"><title>Titan</title></head><body>'
  + '<article><time datetime="2026-01-02">today</time><p>' + plain + '</p></article></body></html>';
const now = Date.parse("2026-05-02T00:00:00Z");

test("only an exact configured public topic can result in a search. The query is operator authored", async () => {
  const calls: string[] = [];
  const run = research([{ origin, topic: "私人阅读计划", query: "Titan" }], async (params) => {
    params.assertCurrent?.();
    calls.push(String(params.args.query));
    assert.equal(params.signal, signal);
    return { provider: "fixture", result: { results: [
      { url: "https://other.example.org/misleading" }, { url, snippet: "this has no evidentiary value" },
    ] } };
  }, async (target) => {
    assert.equal(target, url);
    return article(url, html, now);
  });
  assert.equal(await run({ topic: "unknown" }, signal), null);
  assert.deepEqual(calls, []);
  const source = await run({ topic: "私人阅读计划" }, signal);
  assert.deepEqual(calls, ["Titan site:research.example.org"]);
  assert.equal(source?.excerpt, plain);
  assert.notEqual(source?.version, article(url, html.replace(plain, plain + " Changed."), now)?.version);
});

test("research skips missing metadata, unrelated text and mismatched originals, then stops at the first verified hit", async () => {
  const links = [origin + "/index", origin + "/other", origin + "/mismatch", url, origin + "/later"];
  const reads: string[] = [];
  const run = research([{ origin, topic: "Titan" }], async () => ({
    provider: "fixture", result: { results: links.map(url => ({ url, snippet: "Titan" })) },
  }), async (target) => {
    reads.push(target);
    const page = html.replace(url, target);
    if (target === links[0]) return article(target, page.replace("datetime", "other"), now);
    if (target === links[1]) return article(target, page.replaceAll("Titan", "Europa"), now);
    if (target === links[2]) return article(url, html, now);
    return article(target, page, now);
  });
  assert.deepEqual(await run({ topic: "Titan" }, signal), article(url, html, now));
  assert.deepEqual(reads, links.slice(0, 4));
});

test("exhausted research never reads beyond five candidates or continues after cancellation", async () => {
  const links = [...Array.from({ length: 5 }, (_, i) => origin + "/empty/" + i), url];
  const controller = new AbortController();
  const reads: string[] = [];
  const run = research([{ origin, topic: "Titan" }], async ({ args }) => {
    assert.equal(args.count, 5);
    return { provider: "fixture", result: { results: links.map(url => ({ url })) } };
  }, async (target, active) => {
    reads.push(target);
    if (active === controller.signal) controller.abort();
    return target === url ? article(url, html, now) : null;
  });
  assert.equal(await run({ topic: "Titan" }, signal), null);
  assert.deepEqual(reads, links.slice(0, 5));
  reads.length = 0;
  await assert.rejects(run({ topic: "Titan" }, controller.signal), { name: "AbortError" });
  assert.deepEqual(reads, [links[0]]);
});

test("a hint never substitutes for a checked article. Reject other origins, credentials, fragments and query strings", async () => {
  for (const candidate of [origin + ".other.org/a", "http://research.example.org/a", origin + "/../foo",
    origin + "/a/b?key=x", origin + "/a#frag", origin + "/%2e%2e/local", origin + "@other.example.org/a"]) {
    assert.equal(candidateUrl(origin, candidate), undefined);
  }
  for (const value of [html.replace(url, origin), html.replace("2026-01-02", "2999-01-01"),
    html.replace("canonical", "prev"), html.replace(plain, "short"), html.replace("<article>", "<script><article>") + "</script>"]) {
    assert.equal(article(url, value, now), null);
  }
  const controller = new AbortController();
  const run = research([{ origin, topic: "Titan" }], async () => {
    controller.abort();
    return { provider: "fixture", result: { results: [{ url }] } };
  }, async () => assert.fail("cancelled work must not read the source"));
  await assert.rejects(run({ topic: "Titan" }, controller.signal));
});

type Nodes = Parameters<typeof pdfTool>[2];
const ctx = { ...main, runId: "one", sessionId: "s" };
function mac(invoke: Nodes["invoke"], connected = true): Nodes {
  return {
    list: async () => ({ nodes: connected ? [{ nodeId: "mac", commands: ["lulu.findPdf"] }] : [] }),
    invoke,
    openDuplex: async () => assert.fail("no duplex bridge required"),
  };
}

test("Mac lookup binds the exact node and main conversation. Only names leave the device", async () => {
  let attempts = 0;
  const nodes = mac(async (p) => {
    p.assertCurrent?.();
    attempts++;
    assert.equal(p.command, "lulu.findPdf");
    assert.equal(p.nodeId, "mac");
    assert.equal(p.sessionKey, sessionKey);
    assert.deepEqual(p.params, { query: "Titan" });
    return { names: ["Titan.pdf"], truncated: false, privateMetadata: "never returned" };
  });
  const tool = pdfTool(ctx, "mac", nodes, (run, session) => run === "one" && session === "s")!;
  assert.deepEqual((await tool.execute("1", { query: "Titan" }, signal)).details,
    { state: "ok", names: ["Titan.pdf"], truncated: false });
  for (const input of [{ query: "Titan", path: "anything" }, { query: "/" }, { query: "..／paper" },
    { query: "A" }, { query: "！!" }]) {
    assert.equal((await tool.execute("2", input)).details.state, "invalid-query");
  }
  assert.equal(attempts, 1);
  assert.equal(pdfTool({ ...ctx, backgroundRun: { sourceSessionKey: sessionKey } }, "mac", nodes, () => true), null);
  assert.equal(pdfTool({ ...ctx, sessionKey: "foreign" }, "mac", nodes, () => true), null);
  await assert.rejects(pdfTool(ctx, "mac", nodes, () => false)!.execute("3", { query: "Titan" }));
});

test("offline and revoked access are distinct from zero matches, and all delayed results are checked again", async () => {
  const offline = pdfTool(ctx, "mac", mac(async () => assert.fail(), false), () => true)!;
  assert.equal((await offline.execute("4", { query: "Titan" })).details.state, "mac-offline");
  const broken = pdfTool(ctx, "mac", mac(async () => ({ names: ["/path/file.pdf"], truncated: false })), () => true)!;
  assert.equal((await broken.execute("5", { query: "Titan" })).details.state, "invalid-node-response");
  let active = true;
  const cancelled = pdfTool(ctx, "mac", mac(async () => {
    active = false;
    return { names: ["Titan.pdf"], truncated: false };
  }), () => active)!;
  await assert.rejects(cancelled.execute("6", { query: "Titan" }));
});
