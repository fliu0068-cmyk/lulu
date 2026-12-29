// Pass a trusted, locally built directory. This check uses only a new in-memory profile.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

if (process.argv.length !== 3 || !process.argv[2].trim())
  throw Error("Pass one local personal service build directory");
const entry = pathToFileURL(resolve(process.argv[2], "run.mjs"));
const { anonymousPublicResearch, PersonalService, deviceHandler, pairDevice, personalClient } =
  await import(entry.href);
// The optional reader must be usable in the standalone build. No system DNS or HTTP here.
const lookups = [];
const requests = [];
const reader = anonymousPublicResearch(
  {
    version: "build-check",
    searchUrl: "https://search.example/query",
    choose: async () => ({ kind: "stop" }),
    parseSearch: () => [{ url: "https://journal.example/item" }],
  },
  {
    resolve: async (host) => {
      lookups.push(host);
      return lookups.length === 1 ? ["93.184.216.34"] : [];
    },
    get: async ({ address, hostname }) => {
      requests.push([hostname, address]);
      return { address, status: 200, type: "text/plain", body: Buffer.from("Synthetic entry") };
    },
  },
);
const signal = new AbortController().signal;
assert.deepEqual(await reader.search({ query: "alpha" }, signal), [
  { url: "https://journal.example/item" },
]);
assert.deepEqual(await reader.search({ query: "beta" }, signal), []);
assert.deepEqual(lookups, ["search.example", "search.example"]);
assert.deepEqual(requests, [["search.example", "93.184.216.34"]]);
const origin = "https://device.example";
const owner = "synthetic";
const account = { owner, sender: "phone", bot: "local", generation: 1 };
let now = Date.parse("2026-12-27T02:00:00Z");
let queries = 0;
let reads = 0;
const text = "两周内留意南京 Java 后端实习，限直招。";
const topic = "南京实习";
const service = new PersonalService({
  path: ":memory:",
  now: () => now,
  conversation: async () => "好。",
  interpret: async ({ input }) => ({
    pending: "unrelated",
    interests:
      input.text === text
        ? [
            {
              op: "watch",
              evidence: {
                topic,
                kind: "watch",
                subject: "self",
                matter: "sample",
                span: [0, text.length],
                until: now + 14 * 86_400_000,
                filters: { city: "南京", role: "Java 后端", position: "实习", direct: true },
              },
            },
          ]
        : undefined,
  }),
  proactive: {
    zone: "Asia/Shanghai",
    available: () => true,
    provider: {
      async search(query) {
        assert.equal(query, "南京 Java 后端 实习");
        queries++;
        return ["https://jobs.example/open/1"];
      },
      async read(url) {
        reads++;
        return {
          url,
          trusted: true,
          version: "1",
          location: "post",
          fetchedAt: now,
          excerpt: "南京 Java 后端 实习 示例公司 直接签约 2027-01-10",
          city: "南京",
          role: "Java 后端",
          position: "实习",
          employer: "示例公司",
          direct: true,
          deadline: "2027-01-10",
        };
      },
      decide: async () => "say",
    },
  },
});
try {
  service.inbox.bind(account);
  const port = deviceHandler(origin, service.devices);
  const session = await pairDevice(origin, service.devices.invite(owner), port);
  const client = personalClient(origin, session.token, port);
  await client.send({ requestId: "watch", text });
  await service.idle(owner);
  const run = service.proactive;
  assert.equal(run.interests.get(owner, topic)?.kind, "watch");
  assert.equal(await run.cycle(owner), undefined);
  now += 11 * 60_000;
  await client.typing(true);
  assert.equal(await run.cycle(owner), undefined);
  now += 30_000;
  const opening = await run.cycle(owner);
  assert.equal(opening?.kind, "opening");
  const accepted = [];
  const route = {
    openingId: opening.id,
    available: () => true,
    send: async (part) => {
      accepted.push(part.body);
      return { state: "accepted" };
    },
  };
  assert.equal(await service.delivery.flush(account, { ...route, available: () => false }), 0);
  assert.equal(await service.delivery.flush(account, route), 1);
  assert.equal(await service.delivery.flush(account, route), 0);
  assert.deepEqual(accepted, [opening.text]);
  assert.equal(queries, 1);
  assert.equal(reads, 3);
  const doc = service.artifacts.save(owner, {
    requestId: "document",
    title: "原件",
    sourceMessage: opening.id,
    kind: "document",
    bytes: new TextEncoder().encode(opening.text),
  });
  assert.equal((await client.originals()).length, 1);
  const copy = await client.original(doc.artifactId, doc.version);
  assert.equal(new TextDecoder().decode(copy), opening.text);
  await client.stop("stop");
  await service.idle(owner);
  assert.equal(run.interests.get(owner, topic)?.state, "stopped");
  assert.equal(service.actions.list(owner).length, 0);
  console.log(
    JSON.stringify({
      synthetic: true,
      queries,
      reads,
      mockSubmissions: accepted.length,
      verifiedOriginals: 1,
      stopRecorded: true,
      externalActions: 0,
    }),
  );
} finally {
  service.close();
}
