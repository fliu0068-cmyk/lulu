import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { PersonalOptions, ResearchProvider } from "../src/run.ts";
import { deviceHandler, PersonalService, pairDevice, personalClient } from "../src/run.ts";
import { snapshot } from "../test/migration/snapshot.ts";

const origin = "https://lulu.example";
const account = { owner: "demo", sender: "demo-phone", bot: "demo-service", generation: 1 };
const { owner } = account;
const originalUrl = "https://new.example/jobs/1";
const answer =
  "1. 方向仍是 Java 后端。\n2. 这次明确在南京，旧稿未限定城市。\n3. 这次写明直接签约，旧稿没有写。[A1v1]";
const watch = "接下来两周帮我留意南京 Java 后端实习，不看外包和甲公司。";
const compare = "和旧稿比一比，写三条，先别投。";
const correct = "乙公司不看了，其他照旧。把刚才那三条另存一份。";

/** A synthetic acceptance run. No network, real model, account, old database or OS setting. */
export async function journey(path = ":memory:") {
  if (path !== ":memory:" && existsSync(path)) throw Error("The demo requires a new database");
  let now = Date.parse("2026-12-27T02:00:00Z");
  const model = createFauxCore({});
  const archived = snapshot(owner);
  const old = archived.rows.find((r) => r.type === "document" && r.id === "D1");
  assert(old);
  const bytes = Buffer.from("上月存档：Java 后端实习。每周三天，城市未定。");
  const fixture = {
    ...archived,
    rows: archived.rows.map((r) =>
      r.type === "document" && r.id === old.id
        ? {
            ...r,
            title: "上月岗位",
            bytes,
            digest: createHash("sha256").update(bytes).digest("hex"),
            length: bytes.length,
          }
        : r,
    ),
  };
  let evidenceRead = false;
  let referenceRead = false;
  model.setResponses([
    fauxAssistantMessage("好，我会留意直招岗位，排除外包和甲公司。"),
    (ctx) => {
      referenceRead = JSON.stringify(ctx.messages).includes("乙公司");
      return fauxAssistantMessage(
        fauxToolCall("lookup_artifacts", { title: "上月岗位", version: 1 }),
        { stopReason: "toolUse" },
      );
    },
    (ctx) => {
      const result = ctx.messages.at(-1);
      evidenceRead =
        result?.role === "toolResult" && JSON.stringify(result.content).includes("城市未定");
      return fauxAssistantMessage(answer);
    },
    fauxAssistantMessage("其他条件照旧，原稿保留。"),
    (ctx) =>
      fauxAssistantMessage(
        JSON.stringify(ctx.messages).includes("这次明确在南京")
          ? "第二条比较的是工作地点。新岗位明确在南京，旧稿只说城市未定。"
          : "缺少上文。",
      ),
  ]);
  const search = { queries: 0, reads: 0 };
  const provider: ResearchProvider = {
    search: async (query) => {
      assert.equal(query, "南京 Java 后端 实习");
      search.queries++;
      return [originalUrl];
    },
    read: async (url) => {
      assert.equal(url, originalUrl);
      search.reads++;
      return {
        url,
        trusted: true,
        version: "v1",
        fetchedAt: now,
        location: "job-1",
        excerpt: "南京 Java 后端 实习 乙公司 直接签约 2027-01-10",
        city: "南京",
        role: "Java 后端",
        position: "实习",
        employer: "乙公司",
        direct: true,
        deadline: "2027-01-10",
      };
    },
    decide: async () => "say",
  };
  const options: PersonalOptions = {
    proactive: { zone: "Asia/Shanghai", available: () => true, provider },
    path,
    now: () => now,
    model: { model: model.getModel(), streamFn: model.streamSimple },
    interpret: async ({ input, history }: import("../src/run.ts").Turn) => {
      const selection = history.find((m) => m.text === answer);
      return {
        pending: "unrelated",
        interests:
          input.text === watch
            ? [
                {
                  op: "watch",
                  evidence: {
                    topic: "南京 Java 后端实习",
                    subject: "self",
                    kind: "watch",
                    matter: "search-1",
                    span: [0, input.text.length],
                    until: input.at + 14 * 86_400_000,
                    filters: {
                      city: "南京",
                      role: "Java 后端",
                      position: "实习",
                      direct: true,
                      exclude: ["甲公司"],
                    },
                  },
                },
              ]
            : input.text === correct
              ? [
                  {
                    op: "change",
                    span: [0, input.text.indexOf("，")],
                    topic: "南京 Java 后端实习",
                    changes: [{ kind: "exclude", employer: "乙公司" }],
                  },
                ]
              : undefined,
        save:
          input.text === correct && selection
            ? { message: selection.id, title: "岗位比较" }
            : undefined,
      };
    },
  };
  let s = new PersonalService(options);
  try {
    const imported = s.importHistory(owner, fixture);
    const repeated = s.importHistory(owner, fixture);
    assert.equal(imported.complete, true);
    assert.deepEqual(repeated.added, { records: 0, messages: 0, versions: 0 });
    s.importHistory("other", snapshot("other"));
    s.inbox.bind(account);
    const api = deviceHandler(origin, s.devices);
    const paired = await pairDevice(origin, s.devices.invite(owner), api);
    const desktop = personalClient(origin, paired.token, api);
    const before = await desktop.history(0);
    assert.equal(before.latest, 3);
    const proactive = s.proactive;
    assert(proactive);
    const { interests } = proactive;
    const delivered: string[] = [];
    const route = {
      available: () => true,
      send: async (part: { body: string }) => {
        delivered.push(part.body);
        return { state: "accepted" as const };
      },
    };
    await desktop.send({ requestId: "watch-1", text: watch });
    await s.idle(owner);
    const topic = interests.get(owner, "南京 Java 后端实习");
    assert(topic);
    await s.delivery.flush(account, route);
    assert.equal(delivered.length, 2);
    const offline = (await desktop.history(before.latest)).latest;
    assert.equal(await proactive.cycle(owner), undefined);
    assert.equal(search.reads, 1);
    await desktop.typing(true);
    now += 11 * 60_000;
    const opening = await proactive.cycle(owner);
    assert(opening);
    assert.equal(await s.delivery.flush(account, route), 1);
    assert.equal(delivered.at(-1), opening.text);
    assert.equal(s.delivery.parts(owner, opening.id)[0].serverId, null);
    const post = (id: string, text: string, previous: string) =>
      s.receive({
        ...account,
        previous,
        next: id,
        continuous: true,
        messages: [{ id, bot: account.bot, sender: account.sender, direct: true, at: now, text }],
      });
    now += 1000;
    post("11", compare, "");
    await s.idle(owner);
    assert(evidenceRead && referenceRead);
    assert.equal(s.timeline.page(owner, 0).messages.at(-1)?.text, answer);
    assert.equal(await s.delivery.flush(account, route), 1);
    now += 1000;
    const [changed] = post("12", correct, "11");
    await s.idle(owner);
    assert.equal(post("12", correct, "11").length, 0);
    const updated = interests.get(owner, topic.topic);
    assert.equal(updated?.seq, changed.seq);
    assert(updated);
    assert(updated.filters?.exclude?.includes("乙公司"));
    const saved = s.artifacts.list(owner).filter((d) => d.title === "岗位比较");
    assert.equal(saved.length, 1);
    const version = saved[0];
    const mobile = s.original(account, version.artifactId, version.version);
    assert(mobile);
    assert.equal(Buffer.from(mobile.bytes).toString(), answer);
    assert.equal(await s.delivery.flush(account, route), 1);
    const priorCount = delivered.length;
    const previous = s.archive.resolve(owner, fixture.profile, "message", "M1", 1);
    assert(previous);
    assert.equal(
      Buffer.from(s.original(account, previous.artifactId, 1)?.bytes ?? []).toString(),
      bytes.toString(),
    );
    if (path !== ":memory:") {
      s.close();
      s = new PersonalService(options);
      assert.equal(s.inbox.binding(owner)?.recovering, 1);
      s.receive({ ...account, previous: "12", next: "13", messages: [], continuous: true });
      await s.idle(owner);
    }
    const recovered = s.proactive?.interests;
    assert(recovered);
    assert(recovered.get(owner, topic.topic)?.filters?.exclude?.includes("乙公司"));
    const reconnected = personalClient(origin, paired.token, deviceHandler(origin, s.devices));
    const sync = await reconnected.history(offline);
    assert.deepEqual(
      sync.messages.map((m) => m.seq),
      [6, 7, 8, 9, 10],
    );
    assert.equal((await reconnected.history(sync.latest)).messages.length, 0);
    assert.equal(await s.delivery.flush(account, route), 0);
    const listed = (await reconnected.originals()).find(
      (item) => item.artifactId === version.artifactId && item.version === version.version,
    );
    assert.equal(listed?.digest, version.digest);
    const view = await reconnected.original(version.artifactId, version.version);
    assert.deepEqual([...view], [...mobile.bytes]);
    assert.equal(delivered.length, priorCount);
    assert(!delivered.includes(correct) && !delivered.includes(compare));
    await reconnected.send({
      requestId: "expand",
      text: "第二条展开说说。",
      replyTo: sync.messages[2].id,
    });
    await s.idle(owner);
    const final = await reconnected.history(0);
    assert(final.messages.at(-1)?.text.includes("工作地点"));
    assert.equal(s.actions.list(owner).length, 0);
    assert.equal(s.artifacts.read("other", version.artifactId, 1), undefined);
    now += 14 * 86_400_000;
    assert.equal(recovered.valid(updated), false);
    return {
      mode: "offline" as const,
      reopened: path !== ":memory:",
      messages: final.messages.map(({ seq, role, source, text }) => ({ seq, role, source, text })),
      search,
      viaService: { watch: true, scheduled: true, excluded: true, clientRead: true },
      phoneSubmissionsBeforeReconnect: priorCount,
      extraNotificationsOnReconnect: delivered.length - priorCount,
      firstImport: imported,
      secondImport: repeated.added,
      documents: { saved: saved.length, version: version.version, identicalBytes: true },
      externalActions: s.actions.list(owner).length,
      expired: true,
    };
  } finally {
    s.close();
  }
}
