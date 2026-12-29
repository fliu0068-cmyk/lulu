import type { DatabaseSync } from "node:sqlite";
import { ownerSpan } from "./interest-evidence.ts";
import type { Topic } from "./interests.ts";
import { derivedCopy } from "./owner-source.ts";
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

export type OwnerControl = [
  id: string,
  through: number,
  proof?: string,
  forgottenBy?: string,
  state?: Topic["state"],
];

function controlKey(group: string, id: unknown) {
  return digest(JSON.stringify([group, id]));
}

function admittedTurn(db: DatabaseSync, owner: string, seq: number, restriction = false) {
  const input = db
    .prepare(`SELECT m.id,m.text,m.version,m.at,i.reason FROM personal_messages m
    JOIN personal_inbox i USING(owner,seq) WHERE m.owner=? AND m.seq=?
      AND m.source IN ('weixin','desktop') AND m.role='owner' AND m.kind IN ('chat','correction')
      AND ((i.status='resolved' AND i.actionable=1) OR (?=1 AND (
        (i.status='resolved' AND i.reason='interest restriction') OR
        (i.status='held' AND i.reason='memory unresolved with interest restriction') OR
        (i.status='held' AND i.reason='interest unresolved' AND i.actionable=0) OR
        (i.status='resolved' AND i.reason='settled memory and interest' AND i.actionable=0))))`)
    .get(owner, seq, Number(restriction));
  if (!input || derivedCopy({ db }, owner, String(input.id)))
    throw Error("Missing owner control source");
  return input;
}

function verifyDecision(
  db: DatabaseSync,
  topic: Topic,
  prior: OwnerControl | undefined,
  forgotten: number,
) {
  const { owner, seq, control } = topic;
  const through = prior?.[1] ?? 0;
  const revoked = prior?.[4] === "stopped" && forgotten <= through;
  const restricting =
    topic.state !== "active" || (prior?.[4] === "active" && topic.mandateSeq <= through);
  const input = admittedTurn(db, owner, seq, restricting);
  // A rejected sibling can leave a valid restriction on a non-actionable turn.
  // It cannot supply a mandate, resume or forget, even after clarification.
  const mixed =
    input.reason === "interest unresolved" || input.reason === "settled memory and interest";
  if (
    mixed &&
    (!control ||
      !prior ||
      !Number.isSafeInteger(topic.mandateSeq) ||
      topic.mandateSeq < 1 ||
      topic.mandateSeq > through ||
      (topic.resumeSeq != null && topic.resumeSeq > through) ||
      (prior[4] === "stopped" && topic.state !== "stopped"))
  )
    throw Error("Invalid mixed watch control");
  // A scoped forget can also stop a second topic whose last evidence it removed.
  if (
    !mixed &&
    topic.state === "stopped" &&
    db
      .prepare("SELECT 1 FROM personal_interest_forgotten WHERE owner=? AND through=?")
      .get(owner, seq)
  )
    return;
  if (control) {
    if (
      control.source !== input.id ||
      control.version !== input.version ||
      control.at !== input.at ||
      !ownerSpan(String(input.text), control.span)
    )
      throw Error("Invalid watch control source");
  } else {
    const evidence = db
      .prepare(`SELECT start,end,kind FROM personal_interest_evidence
      WHERE owner=? AND topic=? AND source=? AND version=? AND at=?`)
      .get(owner, topic.topic, input.id, input.version, input.at);
    if (
      !evidence ||
      topic.mandateSeq !== seq ||
      topic.version !== seq ||
      (topic.kind === "watch" && evidence.kind !== "watch") ||
      !ownerSpan(String(input.text), [evidence.start, evidence.end])
    )
      throw Error("Missing watch control evidence");
  }
  if (revoked && topic.state === "active") {
    const resume = topic.resumeSeq;
    if (
      !resume ||
      !Number.isSafeInteger(resume) ||
      resume <= through ||
      resume > seq ||
      topic.mandateSeq < resume ||
      topic.mandateSeq > seq
    )
      throw Error("Missing owner control to resume watch");
    admittedTurn(db, owner, resume);
  }
}

/** A marker can advance. A watch can change on a newer turn, or be explicitly forgotten. */
export function retainControls(db: DatabaseSync, prior?: OwnerControl[]) {
  const tables = new Set(ownerTables(db));
  const controls = new Map<string, OwnerControl>();
  const head = db.prepare("SELECT owner,seq FROM personal_owners").get();
  const limit = Number(head?.seq);
  const previous = new Map(prior?.map((entry) => [entry[0], entry]));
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
      const topic = JSON.parse(body) as Topic;
      if (topic.owner !== head?.owner || topic.topic !== row.topic || topic.family !== row.family)
        throw Error("Invalid owner control identity");
      const key = controlKey("watch", row.topic);
      const forgottenBy = controlKey("personal_interest_forgotten", row.family);
      record([key, topic.seq, digest(body), forgottenBy, topic.state]);
      const old = previous.get(key);
      if (prior && (!old || topic.seq > old[1]))
        verifyDecision(db, topic, old, controls.get(forgottenBy)?.[1] ?? 0);
    }
  }
  if (tables.has("personal_reminders"))
    for (const row of db.prepare("SELECT occurrence,reviewed FROM personal_reminders").iterate())
      record([controlKey("reviewed", row.occurrence), Number(row.reviewed)]);
  for (const [id, through, proof, forgottenBy] of prior ?? []) {
    const next = controls.get(id);
    const forgotten = forgottenBy && controls.get(forgottenBy);
    if (!next && forgotten && forgotten[1] > through) {
      admittedTurn(db, String(head?.owner), forgotten[1]);
      continue;
    }
    if (!next || next[1] < through || (next[1] === through && next[2] !== proof))
      throw Error("Recovery owner control lost or rewound");
  }
  return [...controls.values()];
}
