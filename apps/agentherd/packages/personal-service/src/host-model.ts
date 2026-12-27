import { fstatSync } from "node:fs";
import { Socket } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import type { StreamFn } from "@agentherd/herder-loop";
import { createProviderStream } from "./conversation.ts";
import type { PersonalStore } from "./store.ts";

export const modelName = "deepseek-flash";

export function addModelUsage(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS personal_model_usage (
    owner TEXT PRIMARY KEY REFERENCES personal_owners(owner),
    attempts INTEGER NOT NULL CHECK(attempts >= 0)
  ) STRICT`);
}

export function modelAttempts(db: DatabaseSync, owner: string) {
  const value = db.prepare("SELECT attempts FROM personal_model_usage WHERE owner=?").get(owner);
  if (
    !value ||
    typeof value.attempts !== "number" ||
    !Number.isSafeInteger(value.attempts) ||
    value.attempts < 0
  )
    throw Error("missing model budget");
  return value.attempts;
}

// Charge the attempt before handing the request to the transport. A timeout, a lost
// reply or a restart cannot restore budget. Tool continuations also take a slot.
export function claimModelAttempt(store: PersonalStore, owner: string, limit: number | "ongoing") {
  // Even ongoing counters must remain exact in SQLite and on the status wire.
  const ceiling = limit === "ongoing" ? Number.MAX_SAFE_INTEGER : limit;
  store.write(() => {
    if (
      !Number.isSafeInteger(ceiling) ||
      ceiling < 1 ||
      store.db
        .prepare(
          "UPDATE personal_model_usage SET attempts=attempts+1 WHERE owner=? AND attempts>=0 AND attempts<?",
        )
        .run(owner, ceiling).changes !== 1
    )
      throw Error("model budget");
  });
}

export async function pipeKey() {
  const info = fstatSync(3);
  if (!info.isFIFO() && !info.isSocket()) throw Error("private pipe");
  const source = new Socket({ fd: 3, readable: true, writable: false });
  source.setTimeout(5000, () => source.destroy(Error("pipe timeout")));
  let raw = "";
  try {
    for await (const chunk of source) {
      raw += chunk.toString("utf8");
      if (raw.length > 1024) throw Error("credential");
    }
  } finally {
    source.destroy();
  }
  const key = raw.trim();
  if (!/^[!-~]{12,512}$/u.test(key)) throw Error("credential");
  return key;
}

export async function deepSeekModel(
  key: string,
  maxOutputTokens: number,
  claim: () => void,
  send: typeof fetch = fetch,
) {
  const { getBuiltinModel } = await import("@earendil-works/pi-ai/providers/all");
  const model = getBuiltinModel("deepseek", modelName);
  if (
    model?.baseUrl !== "https://api.deepseek.com" ||
    model.api !== "openai-completions" ||
    model.id !== modelName ||
    !Number.isSafeInteger(maxOutputTokens) ||
    maxOutputTokens < 1 ||
    maxOutputTokens > 2048 ||
    !/^[!-~]{12,512}$/u.test(key)
  )
    throw Error("model");
  const provider = createProviderStream(() => key);
  const streamFn: StreamFn = (requested, context, options) => {
    if (
      requested.id !== modelName ||
      requested.provider !== model.provider ||
      requested.api !== model.api ||
      requested.baseUrl !== model.baseUrl
    )
      throw Error("model mismatch");
    let attempted = false;
    const restricted: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      if (
        attempted ||
        req.method !== "POST" ||
        req.url !== "https://api.deepseek.com/chat/completions"
      )
        throw Error("model route");
      attempted = true;
      const body = await req.clone().json();
      if (
        body?.model !== modelName ||
        !Number.isSafeInteger(body.max_tokens) ||
        body.max_tokens < 1 ||
        body.max_tokens > maxOutputTokens
      )
        throw Error("model limits");
      req.signal.throwIfAborted();
      options?.signal?.throwIfAborted();
      claim();
      return send(req, { redirect: "error" });
    };
    return provider(requested, context, {
      signal: options?.signal,
      maxTokens: Math.min(maxOutputTokens, options?.maxTokens ?? maxOutputTokens),
      cacheRetention: "none",
      maxRetries: 0,
      fetch: restricted,
    });
  };
  return { model: { ...model, maxTokens: maxOutputTokens }, streamFn };
}
