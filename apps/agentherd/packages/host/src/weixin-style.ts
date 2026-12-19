import { createHash } from "node:crypto";
import { type MemoryStore, profileField } from "@agentherd/core";
import { luluPreference, sharedStyle } from "@agentherd/herder";
import type { WeixinStyleEdit, WeixinStyleResult, WeixinStyleValue } from "./api.ts";

function allowed(value: unknown): value is WeixinStyleValue {
  return (
    value === null ||
    value === "简短" ||
    value === "详细" ||
    value === "分点" ||
    value === "先说结论"
  );
}

// A revision detects stale writes. It carries no authority. The current link is
// checked separately on every call and again inside the write transaction.
export function weixinStyle(
  memory: MemoryStore,
  binding: () => string,
  edit?: WeixinStyleEdit,
): WeixinStyleResult {
  function snapshot() {
    const link = binding();
    const rows = memory
      .list({ kinds: ["profile"], status: "all" })
      .filter((r) => profileField(r.abstract) === "回答方式");
    const active = rows.filter((r) => r.status === "active");
    const value = sharedStyle(memory) ?? null;
    if (!allowed(value) || active.length > 1 || (active.length && value === null)) return;
    // Keep deleted and superseded identities in the comparison, including
    // unset -> set -> unset. Do not share profile contents or memory IDs.
    const revision = createHash("sha256")
      .update(JSON.stringify([link, rows.map((r) => [r.id, r.rev, r.status, r.updatedAt]), value]))
      .digest("hex");
    return { revision, value };
  }
  if (
    edit !== undefined &&
    (!edit ||
      typeof edit.revision !== "string" ||
      !/^[0-9a-f]{64}$/u.test(edit.revision) ||
      !allowed(edit.value))
  )
    return { state: "denied" };
  const current = snapshot();
  if (!current) return { state: "private" };
  if (edit === undefined) return { state: "current", ...current };
  if (edit.revision !== current.revision) return { state: "conflict", ...current };
  if (current.value === edit.value) return { state: "applied", ...current };
  const conflict = new Error("stale reply style");
  try {
    luluPreference(
      memory,
      edit.value === null ? "忘掉回答方式" : "以后回答" + edit.value,
      true,
      () => {
        if (snapshot()?.revision !== edit.revision) throw conflict;
      },
    );
  } catch (error) {
    if (error !== conflict) throw error;
    const fresh = snapshot();
    return fresh ? { state: "conflict", ...fresh } : { state: "private" };
  }
  const fresh = snapshot();
  if (!fresh) return { state: "private" };
  return { state: fresh.value === edit.value ? "applied" : "conflict", ...fresh };
}
