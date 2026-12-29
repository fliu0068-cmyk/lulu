import { fstatSync } from "node:fs";
import { Socket } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import type { StreamFn } from "@agentherd/herder-loop";
import type { Model } from "@earendil-works/pi-ai";
import { createProviderStream } from "./conversation.ts";
import type { PersonalStore } from "./store.ts";

// Historical profile identity. It must not follow a change of inference provider.
export const modelName = "deepseek-flash";
export const tokenPlanName = "deepseek-v4.1-flash-1214";
const tokenPlanOrigin = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";

export function validTokenPlanKey(value: unknown): value is string {
  return typeof value === "string" && /^sk-sp-[!-~]{6,506}$/u.test(value);
}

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
    model.id !== modelName
  )
    throw Error("model");
  return boundedModel(model, key, maxOutputTokens, claim, send);
}

// The pinned Pi release has the official CN provider, but its catalog predates
// this snapshot. Name the exact model here and keep the frozen SDK and API.
export async function tokenPlanModel(
  key: string,
  maxOutputTokens: number,
  claim: () => void,
  send: typeof fetch = fetch,
) {
  if (!validTokenPlanKey(key)) throw Error("model");
  const model: Model<"openai-completions"> = {
    id: tokenPlanName,
    name: "DeepSeek V4.1 Flash 1214",
    provider: "qwen-token-plan-cn",
    api: "openai-completions",
    baseUrl: tokenPlanOrigin,
    reasoning: true,
    input: ["text"],
    contextWindow: 1_000_000,
    maxTokens: 2048,
    // The personal host accounts attempts, not monetary cost.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsStrictMode: false,
      supportsReasoningEffort: false,
      maxTokensField: "max_tokens",
      thinkingFormat: "qwen",
    },
  };
  return boundedModel(model, key, maxOutputTokens, claim, send);
}

function boundedModel(
  model: Model<"openai-completions">,
  key: string,
  maxOutputTokens: number,
  claim: () => void,
  send: typeof fetch,
) {
  if (
    !Number.isSafeInteger(maxOutputTokens) ||
    maxOutputTokens < 1 ||
    maxOutputTokens > 2048 ||
    !/^[!-~]{12,512}$/u.test(key)
  )
    throw Error("model");
  const endpoint = model.baseUrl + "/chat/completions";
  const provider = createProviderStream(() => key);
  const streamFn: StreamFn = (requested, context, options) => {
    if (
      requested.id !== model.id ||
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
        req.url !== endpoint ||
        req.headers.get("authorization") !== `Bearer ${key}`
      )
        throw Error("model route");
      attempted = true;
      const body = await req.clone().json();
      if (
        body?.model !== model.id ||
        body.stream !== true ||
        (model.id === tokenPlanName && body.enable_thinking !== false) ||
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
    return provider(model, context, {
      signal: options?.signal,
      maxTokens: Math.min(maxOutputTokens, options?.maxTokens ?? maxOutputTokens),
      cacheRetention: "none",
      maxRetries: 0,
      fetch: restricted,
    });
  };
  return { model: { ...model, maxTokens: maxOutputTokens }, streamFn };
}
