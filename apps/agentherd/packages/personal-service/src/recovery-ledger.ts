import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { modelAttempts } from "./host-model.ts";
import { HistoryImport } from "./import.ts";
import {
  controlBarriers,
  controlQueries,
  type OwnerControl,
  ownerTables,
  retainControls,
} from "./recovery-controls.ts";
import { digest } from "./store.ts";

/** Opaque evidence can travel separately from the encrypted data and key. */
export interface RecoveryPosition {
  identity: string;
  cursor: string;
  sequence: number;
  latest: number;
  stopped: number;
  modelAttempts: number | null;
  deliveryAttempts: number;
  messages: string;
  versions: string;
  receipts: string;
  history: string;
}

function fingerprint(db: DatabaseSync, ...queries: string[]) {
  const hash = createHash("sha256");
  for (const sql of queries) {
    hash.update("[");
    for (const row of db.prepare(sql).iterate()) hash.update(JSON.stringify(row)).update("\n");
    hash.update("]");
  }
  return hash.digest("hex");
}

/** Require one owner and a complete source frontier before a rehearsal can proceed. */
export function recoveryPosition(
  db: DatabaseSync,
  expectedOwner?: string,
  includeControls = true,
): RecoveryPosition {
  const owners = db.prepare("SELECT * FROM personal_owners").all();
  const owner = owners[0]?.owner;
  if (
    owners.length !== 1 ||
    typeof owner !== "string" ||
    (expectedOwner !== undefined && owner !== expectedOwner)
  )
    throw Error("Recovery owner mismatch");
  // The caller has already verified the exact schema. Include optional installed modules.
  for (const table of ownerTables(db)) {
    if (db.prepare(`SELECT 1 FROM "${table}" WHERE owner IS NOT ? LIMIT 1`).get(owner))
      throw Error("Recovery owner mismatch");
  }
  const binding = db
    .prepare("SELECT owner,sender,bot,generation,cursor FROM personal_bindings")
    .get();
  const head = owners[0];
  const sequence = Number(head.seq);
  const stopped = Number(head.stopped);
  if (
    !binding ||
    binding.generation !== head.generation ||
    typeof binding.cursor !== "string" ||
    ![sequence, stopped, Number(head.latest)].every(
      (n) => Number.isSafeInteger(n) && n >= 0 && n <= sequence,
    ) ||
    db
      .prepare(`SELECT count(*) AS n FROM personal_messages WHERE seq BETWEEN 1 AND ?`)
      .get(sequence)?.n !== sequence ||
    db
      .prepare(
        "SELECT 1 FROM personal_messages WHERE seq<1 OR seq>? OR (kind='deleted' AND text!='')",
      )
      .get(sequence)
  )
    throw Error("Inconsistent recovery position");

  const archive = new HistoryImport(db);
  if (
    archive.gaps(owner).length ||
    db
      .prepare(`SELECT 1 FROM pi_records r WHERE NOT EXISTS
        (SELECT 1 FROM pi_profiles p WHERE p.owner=r.owner AND p.profile=r.profile)`)
      .get() ||
    db
      .prepare(`SELECT 1 FROM personal_original_refs r WHERE NOT EXISTS
        (SELECT 1 FROM personal_messages m WHERE m.owner=r.owner AND m.id=r.message)
        OR NOT EXISTS (SELECT 1 FROM pa_versions v WHERE v.owner=r.owner AND v.artifact=r.artifact AND v.version=r.version)`)
      .get() ||
    db
      .prepare(`SELECT 1 FROM personal_messages m WHERE replyTo IS NOT NULL AND NOT EXISTS
        (SELECT 1 FROM personal_messages p WHERE p.owner=m.owner AND p.id=m.replyTo)`)
      .get() ||
    db
      .prepare(`SELECT 1 FROM pa_uploads u LEFT JOIN pa_versions v USING(owner,request)
        WHERE v.request IS NULL AND NOT EXISTS(SELECT 1 FROM pa_retired r WHERE r.owner=u.owner AND r.artifact=u.reserved)`)
      .get()
  )
    throw Error("Unresolved recovery reference or upload");
  for (const { profile } of db.prepare("SELECT profile FROM pi_profiles").all()) {
    archive.audit(owner, String(profile));
  }
  for (const { item, proof } of db
    .prepare("SELECT item,proof FROM pi_records WHERE deleted=0")
    .iterate()) {
    if (digest(String(item)) !== proof) throw Error("Changed recovery mapping");
  }
  const visible = archive.history(owner);
  const projection = db.prepare(`SELECT role,at,text,version,replyTo FROM personal_messages
    WHERE owner=? AND source='history' AND kind!='deleted' AND id=?`);
  if (
    db
      .prepare(
        "SELECT count(*) AS n FROM personal_messages WHERE source='history' AND kind!='deleted'",
      )
      .get()?.n !== visible.length
  )
    throw Error("Unexpected recovery history");
  for (const item of visible) {
    const row = projection.get(owner, item.id);
    if (
      !row ||
      row.role !== item.role ||
      row.at !== item.at ||
      row.text !== item.text ||
      row.version !== item.version ||
      row.replyTo !== (item.replyTo ?? null)
    )
      throw Error("Recovery history projection mismatch");
  }
  for (const { message, original } of archive.references(owner)) {
    if (
      !db
        .prepare(
          `SELECT 1 FROM personal_original_refs WHERE owner=? AND message=? AND artifact=? AND version=?`,
        )
        .get(owner, message, original.artifactId, original.version)
    )
      throw Error("Missing recovery link");
  }
  const deliveryAttempts = Number(
    db.prepare("SELECT coalesce(sum(attempts),0) AS n FROM personal_delivery").get()?.n,
  );
  if (!Number.isSafeInteger(deliveryAttempts) || deliveryAttempts < 0)
    throw Error("Invalid delivery count");
  // Normalize only the transitions made by deactivateBackup. A submitting row becomes
  // unknown, and an unsubmitted row is cancelled. Every receipt remains exact.
  const state =
    "CASE state WHEN 'submitting' THEN 'unknown' WHEN 'ready' THEN 'cancelled' ELSE state END";
  return {
    identity: digest(JSON.stringify([owner, binding.sender, binding.bot, binding.generation])),
    cursor: digest(binding.cursor),
    sequence,
    latest: Number(head.latest),
    stopped,
    deliveryAttempts,
    modelAttempts: db.prepare("SELECT 1 FROM sqlite_schema WHERE name='personal_model_usage'").get()
      ? modelAttempts(db, owner)
      : null,
    messages: fingerprint(db, "SELECT * FROM personal_messages ORDER BY seq"),
    versions: fingerprint(
      db,
      "SELECT artifact,version,request,meta FROM pa_versions ORDER BY artifact,version",
      "SELECT * FROM pa_retired ORDER BY artifact",
      "SELECT * FROM personal_original_refs ORDER BY message,artifact,version",
    ),
    receipts: fingerprint(
      db,
      `SELECT id,source,step,seq,target,object,version,mandate,revision,${state} AS state,
        CASE WHEN state='ready' THEN 1 ELSE stopped END AS stopped,started,receipt FROM personal_actions ORDER BY id`,
      `SELECT generation,message,seq,part,attempts,serverId,seen,started,${state} AS state
       FROM personal_delivery ORDER BY generation,message,part`,
    ),
    history: fingerprint(
      db,
      "SELECT * FROM pi_profiles ORDER BY profile",
      "SELECT * FROM pi_records ORDER BY object",
      ...(includeControls ? controlQueries(db) : []),
    ),
  };
}

export function requireProgress(prior: RecoveryPosition, next: RecoveryPosition) {
  if (
    prior.identity !== next.identity ||
    prior.sequence > next.sequence ||
    prior.latest > next.latest ||
    prior.stopped > next.stopped ||
    prior.deliveryAttempts > next.deliveryAttempts ||
    (prior.modelAttempts !== null &&
      (next.modelAttempts === null || prior.modelAttempts > next.modelAttempts))
  )
    throw Error("Recovery identity or position moved backwards");
}

/** Keep terminal receipts, stop and deletion barriers across successive source scans.
 * The manifest stores only digests. An already submitted operation may gain a
 * terminal result, but it may never become ready again or disappear. */
export function recoveryBarriers(db: DatabaseSync) {
  const result = new Set<string>();
  for (const [kind, sql] of [
    [
      "action",
      "SELECT id,source,step,target,object,version,mandate,revision,started,state,stopped,receipt FROM personal_actions",
    ],
    [
      "delivery",
      "SELECT generation,message,part,started,state,serverId AS receipt FROM personal_delivery",
    ],
  ] as const) {
    for (const { state, stopped, receipt, ...identity } of db.prepare(sql).iterate()) {
      const key = [kind, identity];
      if (stopped) result.add(digest(JSON.stringify([...key, "stopped"])));
      if (["accepted", "unknown", "submitting", "rejected"].includes(String(state)))
        result.add(digest(JSON.stringify([...key, "submitted"])));
      if (["accepted", "rejected", "cancelled"].includes(String(state)))
        result.add(digest(JSON.stringify([...key, state, receipt])));
    }
  }
  for (const sql of [
    ...controlBarriers(db),
    "SELECT 'input' AS kind,seq,originalRef,generation FROM personal_inbox",
    "SELECT 'claim' AS kind,id,source,step,seq,target,object,version,mandate,revision FROM personal_actions",
    "SELECT 'part' AS kind,generation,message,seq,part FROM personal_delivery",
    "SELECT 'link' AS kind,message,artifact,version FROM personal_original_refs",
    "SELECT 'message' AS kind,id FROM personal_messages WHERE kind='deleted'",
    "SELECT 'archive' AS kind,object FROM pi_records WHERE deleted=1",
    "SELECT 'original' AS kind,artifact FROM pa_retired",
    // Content may later be withdrawn. The independent action and delivery
    // receipts remain permanent even after their associated body is retired.
    `SELECT 'control' AS kind,object,proof FROM pi_records WHERE deleted=0
      AND type NOT IN ('message','document','attachment','html')
      AND json_extract(item,'$.state') IN ('sent','unknown','stopped','withdrawn')`,
  ]) {
    for (const row of db.prepare(sql).iterate()) result.add(digest(JSON.stringify(row)));
  }
  return [...result].sort();
}

/** The visible body can be withdrawn. Its original deduplication key cannot change. */
export function messagePrefix(db: DatabaseSync, through: number) {
  if (!Number.isSafeInteger(through) || through < 0) throw Error("Invalid message frontier");
  const hash = createHash("sha256");
  for (const row of db
    .prepare(
      "SELECT seq,id,source,role,at,eventKey,fingerprint FROM personal_messages WHERE seq<=? ORDER BY seq",
    )
    .iterate(through))
    hash.update(JSON.stringify(row)).update("\n");
  return hash.digest("hex");
}

/** Per-row commitments are encrypted with the manifest. Never expose source IDs or bodies. */
export interface RetainedRows {
  /** Absent only on early version 2 manifests. Those can be restored but never extended. */
  controls?: OwnerControl[];
  profiles: [profile: string, binding: number, position: number][];
  history: [proof: string, deletion: string | null][];
  editions: [artifact: string, version: number, proof: string][];
}

function commitment(...values: unknown[]) {
  return digest(JSON.stringify(values));
}

/** Distinguish appended editions and explicit tombstones from loss of old content. */
export function retainRows(db: DatabaseSync, prior?: RetainedRows, through = 0): RetainedRows {
  const profiles: RetainedRows["profiles"] = [];
  const sources = new Map(
    (prior?.profiles ?? []).map(([id, binding, position]) => [id, { binding, position }]),
  );
  for (const row of db
    .prepare("SELECT profile,binding,position FROM pi_profiles ORDER BY profile")
    .iterate()) {
    const id = commitment("source", row.profile);
    const binding = Number(row.binding);
    const position = Number(row.position);
    const old = sources.get(id);
    if (
      !Number.isSafeInteger(binding) ||
      !Number.isSafeInteger(position) ||
      binding < (old?.binding ?? 1) ||
      position < (old?.position ?? 0)
    )
      throw Error("Archive history position moved backwards");
    profiles.push([id, binding, position]);
    sources.delete(id);
  }
  if (sources.size) throw Error("Archive history profile lost");
  const history: RetainedRows["history"] = [];
  const retired = new Set<string>();
  const deletions = new Set<string>();
  const removed = db.prepare(`SELECT 1 FROM personal_messages WHERE kind='deleted'
    AND replyTo=? AND seq>? AND text='' LIMIT 1`);
  for (const row of db.prepare("SELECT * FROM personal_messages ORDER BY seq").iterate()) {
    const deleted = row.kind === "deleted";
    if (deleted && row.replyTo === null && row.text === "" && removed.get(row.id, through))
      deletions.add(commitment("delete-message", row.id, row.seq, row.version));
    // History replies are projected from the exact pi_records link. The visible
    // replyTo can be cleared when that parent is later withdrawn.
    const proof = commitment(
      "message",
      row.source === "history" && !deleted ? { ...row, replyTo: null } : row,
    );
    history.push([
      proof,
      deleted ? null : commitment("delete-message", row.id, row.seq, Number(row.version) + 1),
    ]);
  }
  for (const row of db.prepare("SELECT * FROM pi_records ORDER BY object").iterate()) {
    const token = commitment(
      "delete-record",
      row.object,
      row.type,
      row.source,
      row.version,
      row.profile,
    );
    const deleted = !!row.deleted;
    if (deleted !== !!JSON.parse(String(row.item)).deleted)
      throw Error("Invalid archive history deletion");
    if (deleted) deletions.add(token);
    history.push([commitment("record", row), deleted ? null : token]);
  }
  if (prior) {
    const current = new Set(history.map(([hash]) => hash));
    for (const [hash, token] of prior.history) {
      if (!current.has(hash) && !(token && deletions.has(token)))
        throw Error("Recovery history rewritten or lost");
    }
  }
  for (const { artifact } of db.prepare("SELECT artifact FROM pa_retired").iterate())
    retired.add(commitment("artifact", artifact));

  const editions: RetainedRows["editions"] = [];
  const previous = new Map<string, string>();
  const tips = new Map<string, number>();
  for (const [id, version, proof] of prior?.editions ?? []) {
    previous.set(`${id}/${version}`, proof);
    tips.set(id, Math.max(tips.get(id) ?? 0, version));
  }
  // verifyDatabase already checked every visible blob against both length and
  // SHA-256 in meta and plan. Pin those manifests and the exact publication.
  for (const row of db
    .prepare(`SELECT v.artifact,v.version,v.request,v.meta,length(v.bytes) AS length,
      u.plan,u.received,u.reserved,p.position FROM pa_versions v JOIN pa_uploads u USING(owner,request)
      LEFT JOIN personal_publications p USING(owner,artifact,version) ORDER BY v.artifact,v.version`)
    .iterate()) {
    const id = commitment("artifact", row.artifact);
    const version = Number(row.version);
    const key = `${id}/${version}`;
    const proof = commitment("edition", row);
    const expected = previous.get(key);
    if (
      row.position === null ||
      row.received !== row.length ||
      (expected ? expected !== proof : version <= (tips.get(id) ?? 0))
    )
      throw Error("Recovery original replaced or out of order");
    previous.delete(key);
    editions.push([id, version, proof]);
  }
  for (const key of previous.keys()) {
    if (!retired.has(key.split("/")[0])) throw Error("Recovery original lost without retirement");
  }
  return { profiles, history, editions, controls: retainControls(db, prior?.controls) };
}
