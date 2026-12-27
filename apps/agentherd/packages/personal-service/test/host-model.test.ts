import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  addModelUsage,
  claimModelAttempt,
  deepSeekModel,
  modelAttempts,
} from "../src/host-model.ts";
import { verifyDatabase } from "../src/recovery-schema.ts";
import { PersonalService } from "../src/run.ts";

const owner = "test-model";
const key = randomBytes(24).toString("hex");
function completion() {
  const data = JSON.stringify({
    id: "test",
    object: "chat.completion.chunk",
    model: "deepseek-flash",
    choices: [{ index: 0, delta: { role: "assistant", content: "连通" }, finish_reason: "stop" }],
  });
  return new Response(`data: ${data}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

async function open(path: string, transport: typeof fetch, initial = true) {
  const model = await deepSeekModel(
    key,
    128,
    () => claimModelAttempt(service.store, owner, 1),
    transport,
  );
  const service: PersonalService = new PersonalService({ path, model });
  if (initial) {
    service.store.ensure(owner);
    addModelUsage(service.store.db);
    service.store.db.prepare("INSERT INTO personal_model_usage VALUES(?,0)").run(owner);
  }
  const session = service.devices.pair(service.devices.invite(owner));
  async function ask(requestId: string) {
    service.devices.send(session.token, { requestId, text: "合成测试" });
    await service.idle(owner);
    return service.devices.history(session.token, 0).messages.at(-1);
  }
  return { service, ask, session };
}

test("real Pi request stays on one endpoint and keeps a spent slot across restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "model-usage-"));
  const file = join(root, "test.sqlite");
  const attempts: {
    url: string;
    redirect: string | undefined;
    authorized: boolean;
    body: string;
  }[] = [];
  const send: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    attempts.push({
      url: req.url,
      redirect: req.redirect,
      authorized: req.headers.get("authorization") === `Bearer ${key}`,
      body: await req.text(),
    });
    return completion();
  };
  const first = await open(file, send);
  try {
    const reply = await first.ask("one");
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      url: "https://api.deepseek.com/chat/completions",
      redirect: "error",
      authorized: true,
    });
    expect(attempts[0].body.includes(key)).toBe(false);
    const body = JSON.parse(attempts[0].body);
    expect(body).toMatchObject({ model: "deepseek-flash", stream: true, max_tokens: 128 });
    expect(body.messages.map((item: { role: string }) => item.role)).toEqual(["system", "user"]);
    expect(
      body.tools.map((tool: { function: { name: string } }) => tool.function.name).sort(),
    ).toEqual(["lookup_artifacts", "lookup_history"]);
    expect(reply?.text).toBe("连通");
    expect(modelAttempts(first.service.store.db, owner)).toBe(1);
    expect(verifyDatabase(first.service.store.db)).toContain("model");
    first.service.close();
    const next = await open(file, send, false);
    try {
      expect((await next.ask("two"))?.kind).toBe("status");
      expect(attempts).toHaveLength(1);
      next.service.devices.stop(next.session.token, "stop");
      expect(modelAttempts(next.service.store.db, owner)).toBe(1);
      next.service.store.db.exec("DELETE FROM personal_model_usage");
      expect(() => verifyDatabase(next.service.store.db)).toThrow("Missing model usage");
    } finally {
      next.service.close();
    }
  } finally {
    first.service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("503 is not retried and a provider error never becomes owner text", async () => {
  let calls = 0;
  const { service, ask } = await open(":memory:", async () => {
    calls++;
    return new Response(JSON.stringify({ error: { message: key } }), { status: 503 });
  });
  try {
    const reply = await ask("fail");
    expect(reply?.kind).toBe("status");
    expect(reply?.text.includes(key)).toBe(false);
    expect(calls).toBe(1);
    expect(modelAttempts(service.store.db, owner)).toBe(1);
  } finally {
    service.close();
  }
});

test("stopping a submitted request aborts its transport and cannot restore the slot", async () => {
  let started: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  let stopped = false;
  const { service, ask, session } = await open(":memory:", async (input, init) => {
    const req = new Request(input, init);
    started();
    return new Promise<Response>((_, reject) => {
      req.signal.addEventListener("abort", () => {
        stopped = true;
        reject(Error("stopped"));
      });
    });
  });
  try {
    const pending = ask("pending");
    await ready;
    service.devices.stop(session.token, "stop");
    expect((await pending)?.kind).toBe("status");
    expect(stopped).toBe(true);
    expect(modelAttempts(service.store.db, owner)).toBe(1);
  } finally {
    service.close();
  }
});

test("ongoing accounting stops at the last exact integer and never resets a spent pilot", async () => {
  const { service } = await open(":memory:", async () => {
    throw Error("unexpected transport");
  });
  const { store } = service;
  try {
    const usage = () => modelAttempts(store.db, owner);
    store.db.prepare("UPDATE personal_model_usage SET attempts=?").run(Number.MAX_SAFE_INTEGER - 1);
    claimModelAttempt(store, owner, "ongoing");
    expect(usage()).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => claimModelAttempt(store, owner, "ongoing")).toThrow("model budget");
    expect(() => claimModelAttempt(store, owner, 1)).toThrow("model budget");
    expect(usage()).toBe(Number.MAX_SAFE_INTEGER);
    store.db.exec("DELETE FROM personal_model_usage");
    expect(() => claimModelAttempt(store, owner, "ongoing")).toThrow();
    expect(usage).toThrow();
  } finally {
    service.close();
  }
});
