import type { DatabaseSync } from "node:sqlite";
import { digest } from "./store.ts";

/** Include optional modules when checking both occupancy and ownership. */
export function ownerTables(db: DatabaseSync) {
  return db
    .prepare(`SELECT name FROM sqlite_schema AS t WHERE t.type='table'
      AND EXISTS(SELECT 1 FROM pragma_table_info(t.name) WHERE name='owner') ORDER BY name`)
    .all()
    .map(({ name }) => {
      if (typeof name !== "string" || !/^[a-z_]+$/u.test(name))
        throw Error("Unexpected owner table");
      return name;
    });
}

// Reconcile the same decisions before and after detaching the copy. Only
// the transitions made by deactivation can change the recorded job state.
export function controlQueries(db: DatabaseSync) {
  const queries: string[] = [];
  for (const table of ownerTables(db)) {
    if (table === "personal_reminders") {
      queries.push(`SELECT owner,generation,id,revision,source,seq,bodyVersion,start,end,zone,due,
        occurrence,message,reviewed,cancelledBy,
        CASE WHEN reason IS NULL THEN 'restored' WHEN reason GLOB '*-pending' THEN 'retired'
          ELSE reason END AS reason FROM personal_reminders ORDER BY id,revision`);
    } else if (table === "personal_memory_jobs") {
      queries.push(`SELECT owner,seq,version,revision,started,ended,attempts,
        CASE WHEN state IN ('done','discarded') THEN state ELSE 'discarded' END AS state,
        CASE WHEN state IN ('done','discarded') THEN reason ELSE 'restored' END AS reason
        FROM personal_memory_jobs ORDER BY seq`);
    } else if (
      /^personal_(memory_|interest|discovery_|research|openings|receive_order|reply_window|mail_|action_holds|versions)/u.test(
        table,
      )
    ) {
      // The source schema is verified before computing the checkpoint. Include
      // WITHOUT ROWID tables and use the actual primary key for a stable order.
      const order = db
        .prepare("SELECT name FROM pragma_table_info(?) WHERE pk>0 ORDER BY pk")
        .all(table)
        .map(({ name }) => `"${String(name).replaceAll('"', '""')}"`)
        .join(",");
      queries.push(`SELECT * FROM "${table}" ORDER BY ${order}`);
    }
  }
  return queries;
}

export function controlBarriers(db: DatabaseSync) {
  const tables = new Set(ownerTables(db));
  const queries: string[] = [];
  if (tables.has("personal_reminders")) {
    queries.push(
      `SELECT 'appointment' AS kind,generation,id,revision,source,seq,bodyVersion,start,end,zone,due,occurrence
       FROM personal_reminders`,
      "SELECT 'opening' AS kind,occurrence,message FROM personal_reminders WHERE message IS NOT NULL",
      "SELECT 'retired' AS kind,occurrence FROM personal_reminders WHERE reason IS NOT NULL",
      `SELECT 'reminder receipt' AS kind,occurrence,cancelledBy,reason FROM personal_reminders
        WHERE reason IS NOT NULL AND reason NOT GLOB '*-pending'`,
    );
  }
  if (tables.has("personal_openings"))
    queries.push("SELECT 'day' AS kind,localDay,message,family,at,seq FROM personal_openings");
  if (tables.has("personal_memory_interest_holds")) {
    queries.push(
      "SELECT 'hold' AS record,seq,part,version,kind,start,end,control,matter FROM personal_memory_interest_holds",
      "SELECT 'settled' AS record,seq,part,settledBy FROM personal_memory_interest_holds WHERE settledBy IS NOT NULL",
    );
  }
  if (tables.has("personal_memory_jobs")) {
    queries.push(
      "SELECT 'memory job' AS kind,seq,version FROM personal_memory_jobs",
      "SELECT 'memory receipt' AS kind,* FROM personal_memory_jobs WHERE state IN ('done','discarded')",
    );
  }
  return queries;
}

export type OwnerControl = [id: string, through: number, proof?: string, forgottenBy?: string];

function controlKey(group: string, id: unknown) {
  return digest(JSON.stringify([group, id]));
}

/** A marker can advance. A watch can change on a newer turn, or be explicitly forgotten. */
export function retainControls(db: DatabaseSync, prior: OwnerControl[] = []) {
  const tables = new Set(ownerTables(db));
  const controls = new Map<string, OwnerControl>();
  const limit = Number(db.prepare("SELECT seq FROM personal_owners").get()?.seq);
  function record(row: OwnerControl) {
    if (!Number.isSafeInteger(row[1]) || row[1] < 1 || row[1] > limit)
      throw Error("Invalid owner control position");
    controls.set(row[0], row);
  }
  for (const table of ["personal_memory_markers", "personal_interest_forgotten"]) {
    if (!tables.has(table)) continue;
    for (const row of db.prepare(`SELECT marker,through FROM ${table}`).iterate())
      record([controlKey(table, row.marker), Number(row.through)]);
  }
  if (tables.has("personal_interests")) {
    for (const row of db.prepare("SELECT topic,family,body FROM personal_interests").iterate()) {
      const body = String(row.body);
      const topic = JSON.parse(body);
      if (topic.topic !== row.topic || topic.family !== row.family)
        throw Error("Invalid owner control identity");
      record([
        controlKey("watch", row.topic),
        topic.seq,
        digest(body),
        controlKey("personal_interest_forgotten", row.family),
      ]);
    }
  }
  if (tables.has("personal_reminders"))
    for (const row of db.prepare("SELECT occurrence,reviewed FROM personal_reminders").iterate())
      record([controlKey("reviewed", row.occurrence), Number(row.reviewed)]);
  for (const [id, through, proof, forgottenBy] of prior) {
    const next = controls.get(id);
    if (!next && forgottenBy && (controls.get(forgottenBy)?.[1] ?? 0) > through) continue;
    if (!next || next[1] < through || (next[1] === through && next[2] !== proof))
      throw Error("Recovery owner control lost or rewound");
  }
  return [...controls.values()];
}
