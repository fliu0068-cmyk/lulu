import type { DatabaseSync } from "node:sqlite";
import { requireId } from "./artifact-storage.ts";
import { inventoryHistory, reconcileHistory } from "./data-inventory.ts";
import { HistoryImport, type ImportSnapshot, type SourceRecord } from "./import.ts";
import { original } from "./import-types.ts";
import { ownerTables } from "./recovery-controls.ts";
import type { PersonalService } from "./run.ts";
import { clean, digest } from "./store.ts";

/** The caller supplies a query-only connection to an isolated copy. Never open a profile. */
function consistent<T>(source: DatabaseSync, read: () => T): T {
  if (source.isTransaction || source.prepare("PRAGMA query_only").get()?.query_only !== 1)
    throw Error("Use a query-only offline source");
  source.exec("BEGIN");
  try {
    return read();
  } finally {
    source.exec("ROLLBACK");
  }
}

/** Read only the visible Herder conversation. Model logs can contain extra private context. */
export function readHerderTurns(
  source: DatabaseSync,
  identity: Pick<ImportSnapshot, "profile" | "verifiedOwner" | "binding">,
): ImportSnapshot {
  requireId(identity.profile);
  return consistent(source, () => {
    const rows: SourceRecord[] = [];
    let position = 0;
    for (const row of source
      .prepare("SELECT id,at,role,text FROM herder_turns ORDER BY id")
      .iterate()) {
      const id = Number(row.id);
      const at = Date.parse(String(row.at));
      if (
        !Number.isSafeInteger(id) ||
        id <= position ||
        !Number.isSafeInteger(at) ||
        at < 0 ||
        typeof row.text !== "string" ||
        !row.text.trim() ||
        !["owner", "answer", "herder", "ask", "event"].includes(String(row.role))
      )
        throw Error("Unsupported legacy turn");
      position = id;
      const text = clean(row.text);
      const item = { id: `turn-${id}`, at, text, version: 1 };
      if (row.role === "event") rows.push({ ...item, type: "trace" });
      else
        rows.push({
          ...item,
          type: "message",
          role: row.role === "owner" || row.role === "answer" ? "owner" : "assistant",
        });
    }
    return {
      profile: identity.profile,
      binding: identity.binding,
      verifiedOwner: identity.verifiedOwner,
      position,
      rows,
    };
  });
}

/** Extract the eight historical groups from one personal archive under one read transaction. */
export function readArchiveHistory(
  source: DatabaseSync,
  owner: string,
  profile: string,
): ImportSnapshot {
  requireId(owner);
  requireId(profile);
  return consistent(source, () => {
    const record = source
      .prepare("SELECT owner,binding,position FROM pi_profiles WHERE profile=?")
      .get(profile);
    if (
      record?.owner !== owner ||
      source.prepare("SELECT 1 FROM pi_unverified WHERE profile=?").get(profile)
    )
      throw Error("Archive owner unresolved");
    const archive = new HistoryImport(source);
    archive.audit(owner, profile);
    const rows: SourceRecord[] = [];
    for (const row of source
      .prepare(`SELECT r.item,r.proof,r.deleted,r.reason,v.bytes
        FROM pi_records r LEFT JOIN pa_versions v ON r.owner=v.owner AND r.artifact=v.artifact AND r.revision=v.version
        WHERE r.owner=? AND r.profile=? ORDER BY r.rowid`)
      .iterate(owner, profile)) {
      const item = JSON.parse(String(row.item)) as SourceRecord;
      if (
        !!item.deleted !== !!row.deleted ||
        (!item.deleted && row.proof !== digest(String(row.item)))
      )
        throw Error("Invalid source record");
      if (original(item.type) && !item.deleted && !row.reason && row.bytes instanceof Uint8Array)
        item.bytes = row.bytes;
      rows.push(item);
    }
    return {
      profile,
      verifiedOwner: owner,
      binding: Number(record.binding),
      position: Number(record.position),
      rows,
    };
  });
}

function totals(db: DatabaseSync) {
  return db
    .prepare(`SELECT (SELECT count(*) FROM personal_messages) AS messages,
    (SELECT count(*) FROM pa_versions) AS versions,
    (SELECT count(*) FROM personal_actions) AS actions,
    (SELECT count(*) FROM personal_delivery) AS deliveries,
    (SELECT count(*) FROM personal_inbox) AS intake,
    (SELECT count(*) FROM pi_records WHERE type IN ('notice','subscription','pickup')) AS notices`)
    .get();
}

/** Only after the full inventory has validated identities and conflicts. Do not
 * stage even a prefix for an original already retired in this cold dataset. */
function coldBatches(batches: readonly ImportSnapshot[]) {
  const retired = new Map<string, "deleted" | "withdrawn">();
  const lineage = (profile: string, row: SourceRecord) =>
    JSON.stringify([profile, row.type, row.id]);
  for (const { profile, rows } of batches) {
    for (const row of rows) {
      if (!original(row.type)) continue;
      const id = lineage(profile, row);
      if (row.state === "withdrawn") retired.set(id, "withdrawn");
      else if (row.deleted && !retired.has(id)) retired.set(id, "deleted");
    }
  }
  return batches.map((batch) => ({
    ...batch,
    rows: batch.rows.map((row): SourceRecord => {
      const terminal = retired.get(lineage(batch.profile, row));
      if (!terminal) return row;
      const { type, id, version, at } = row;
      return {
        type,
        id,
        version,
        at,
        deleted: true,
        ...(terminal === "withdrawn" ? { state: "withdrawn" } : {}),
      };
    }),
  }));
}

/** Rehearse a cold import and replay in the same transaction. No live binding or device. */
export function importOffline(
  service: PersonalService,
  owner: string,
  batches: readonly ImportSnapshot[],
) {
  const inventory = inventoryHistory(owner, batches);
  if (!inventory.complete) throw Error("Resolve archive inventory gaps first");
  if (!service.offlineImportTarget) throw Error("Use an offline service without providers");
  const { db } = service.store;
  return service.store.write(() => {
    if (ownerTables(db).some((table) => db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get()))
      throw Error("Offline import requires a new empty target");
    const first = coldBatches(batches).map((batch) => service.importHistory(owner, batch));
    const counts = totals(db);
    const replay = batches.map((batch) => service.importHistory(owner, batch));
    if (
      !counts ||
      counts.actions ||
      counts.intake ||
      counts.deliveries ||
      replay.some((entry) => Object.values(entry.added).some(Boolean)) ||
      JSON.stringify(counts) !== JSON.stringify(totals(db))
    )
      throw Error("Offline replay changed the target");
    const profiles = new Set(batches.map((batch) => batch.profile));
    const audit = [...profiles].flatMap((profile) => service.archive.audit(owner, profile));
    const checked = reconcileHistory(inventory, audit);
    if (!checked.matches || service.archive.gaps(owner).length)
      throw Error("Archive mapping mismatch");
    db.exec("REINDEX");
    return {
      ledger: inventory.ledger,
      counts,
      first: first.map((report) => report.added),
      replay: replay.map((report) => report.added),
      mappings: audit.length,
      differences: checked.differences.length,
    };
  });
}
