import type { DatabaseSync } from "node:sqlite";
import { installMailHoldOrder } from "./actions.ts";
import { ArtifactStore } from "./artifacts.ts";
import { installDiscovery } from "./discovery.ts";
import { installDiscoveryAssertions } from "./discovery-assertions.ts";
import { addModelUsage } from "./host-model.ts";
import { installReceiveOrder } from "./inbox.ts";
import { installInterestHolds } from "./interest-holds.ts";
import { Interests } from "./interests.ts";
import { PersonalMail } from "./mail.ts";
import { OwnerMemory } from "./memory.ts";
import { Presence } from "./presence.ts";
import { pendingReminders } from "./reminder-delivery.ts";
import { hasReminders, installReminders, retireReminderReports } from "./reminders.ts";
import { installReplyWindow } from "./reply-window.ts";
import { Research } from "./research.ts";
import { PersonalService } from "./run.ts";

function objects(db: DatabaseSync) {
  return new Set(
    db
      .prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema")
      .all()
      .map((row) => JSON.stringify(row)),
  );
}

type ModuleName =
  | "memory"
  | "memoryInterestHolds"
  | "order"
  | "model"
  | "presence"
  | "interests"
  | "research"
  | "discovery"
  | "discoveryAssertions"
  | "mailOrder"
  | "mail"
  | "replyWindow"
  | "reminders";

function added(before: Set<string>, after: Set<string>) {
  return [...after].filter((row) => !before.has(row));
}

// Build the schema from the installed version. The only accepted triggers and indexes
// are the service's own definitions. Never evaluate SQL supplied by a recovery artifact.
function references() {
  const service = new PersonalService({ path: ":memory:" });
  try {
    const required = objects(service.store.db);
    const offline = (): never => {
      throw Error("Offline schema reference");
    };
    installReceiveOrder(service.store.db);
    const order = objects(service.store.db);
    new Presence(service.store, "UTC");
    const presence = objects(service.store.db);
    const interests = new Interests(service.store, service.timeline, "UTC");
    const interestsSchema = objects(service.store.db);
    new Research(interests, { search: offline, read: offline, decide: offline });
    const research = objects(service.store.db);
    installDiscovery(service.store.db);
    const discovery = objects(service.store.db);
    installDiscoveryAssertions(service.store.db);
    const assertions = objects(service.store.db);
    installMailHoldOrder(service.store.db);
    const mailOrder = objects(service.store.db);
    new PersonalMail(service, {
      classify: offline,
      contacts: offline,
      account: offline,
      send: offline,
    });
    const mail = objects(service.store.db);
    installReminders(service.store.db);
    const reminders = objects(service.store.db);
    addModelUsage(service.store.db);
    const model = objects(service.store.db);
    new OwnerMemory(service.store, service.timeline).close();
    const memory = objects(service.store.db);
    installInterestHolds(service.store.db);
    const holds = objects(service.store.db);
    installReplyWindow(service.store.db);
    const supported = objects(service.store.db);
    const groups: [ModuleName, string[]][] = [
      ["order", added(required, order)],
      ["presence", added(order, presence)],
      ["interests", added(presence, interestsSchema)],
      ["research", added(interestsSchema, research)],
      ["discovery", added(research, discovery)],
      ["discoveryAssertions", added(discovery, assertions)],
      ["mailOrder", added(assertions, mailOrder)],
      ["mail", added(mailOrder, mail)],
      ["reminders", added(mail, reminders)],
      ["model", added(reminders, model)],
      ["memory", added(model, memory)],
      ["memoryInterestHolds", added(memory, holds)],
      ["replyWindow", added(holds, supported)],
    ];
    return { required, supported, groups };
  } finally {
    service.close();
  }
}

// Retired originals are hidden and incomplete uploads have no published version.
function verifyOriginals(db: DatabaseSync) {
  const files = new ArtifactStore(db);
  const versions = db.prepare(`SELECT owner,artifact,version FROM pa_versions v
    WHERE NOT EXISTS (SELECT 1 FROM pa_retired r WHERE r.owner=v.owner AND r.artifact=v.artifact)`);
  for (const row of versions.iterate()) {
    if (!files.readForAudit(String(row.owner), String(row.artifact), Number(row.version))) {
      throw Error("Published original failed recovery integrity check");
    }
  }
}

export function verifyDatabase(db: DatabaseSync, previouslyInstalled?: ReadonlySet<ModuleName>) {
  db.exec("PRAGMA trusted_schema=OFF");
  const { required, supported, groups } = references();
  const actual = objects(db);
  for (const row of required) if (!actual.has(row)) throw Error("Missing personal recovery schema");
  for (const row of actual)
    if (!supported.has(row)) throw Error("Unsupported personal recovery schema");
  const installed = new Set<ModuleName>();
  for (const [name, rows] of groups) {
    if (rows.some((row) => actual.has(row)) || previouslyInstalled?.has(name)) {
      if (!rows.every((row) => actual.has(row)))
        throw Error(`Incomplete personal recovery module: ${name}`);
      installed.add(name);
    }
  }
  if (
    installed.has("model") &&
    db
      .prepare(
        "SELECT 1 FROM personal_owners o WHERE NOT EXISTS (SELECT 1 FROM personal_model_usage m WHERE m.owner=o.owner)",
      )
      .get()
  )
    throw Error("Missing model usage");
  if (installed.has("discoveryAssertions") && !installed.has("discovery"))
    throw Error("Recovery module discoveryAssertions requires discovery");
  if (installed.has("discovery") && !installed.has("research"))
    throw Error("Recovery module discovery requires research");
  if (installed.has("memoryInterestHolds") && !installed.has("memory"))
    throw Error("Recovery module memoryInterestHolds requires memory");
  if (installed.has("research")) {
    for (const dependency of ["presence", "interests"] as const) {
      if (!installed.has(dependency))
        throw Error(`Recovery module research requires ${dependency}`);
    }
  }
  if (
    db.prepare("SELECT version FROM personal_metadata").all().length !== 1 ||
    db.prepare("SELECT version FROM personal_metadata").get()?.version !== 1 ||
    db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok" ||
    db.prepare("PRAGMA foreign_key_check").get()
  )
    throw Error("Personal recovery integrity check failed");
  verifyOriginals(db);
  return installed;
}

// Only the private backup is changed. Historical receipts, stop positions,
// cursor values, conflicting versions and per-device progress remain evidence.
export function deactivateBackup(db: DatabaseSync) {
  const retireJobs = hasMemoryJobs(db)
    ? "UPDATE personal_memory_jobs SET state='discarded',reason='restored' WHERE state NOT IN ('done','discarded');"
    : "";
  // Preserve admission only for evidence already tied to a resolved source. Never
  // infer it from a non-actionable row, including a previously interrupted turn.
  // A later explicit resolution can leave the earlier uncertainty reason in place.
  const memorySources = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='personal_memory_facts'")
    .get()
    ? `UPDATE personal_inbox SET reason='restored memory source'
       WHERE status='resolved' AND actionable=1
         AND (reason IS NULL OR reason='meaning unresolved') AND (owner,seq) IN (
         SELECT f.owner,f.seq FROM personal_memory_facts f JOIN personal_messages m
           ON m.owner=f.owner AND m.id=f.source AND m.seq=f.seq AND m.version=f.version AND m.at=f.at
           WHERE f.state IN ('active','conflict','suggested')
         UNION ALL
         SELECT m.owner,m.seq FROM personal_memory_links l JOIN personal_messages m
           ON m.owner=l.owner AND m.id=l.source AND m.version=l.version
       );`
    : "";
  db.exec(`
    PRAGMA secure_delete=ON;
    BEGIN IMMEDIATE;
    ${hasReminders(db) ? "UPDATE personal_reminders SET reason='restored' WHERE reason IS NULL;" : ""}
    ${retireJobs}
    ${memorySources}
    UPDATE personal_inbox SET actionable=0,
      status=CASE WHEN status IN ('pending','processing','held') THEN 'stopped' ELSE status END
      WHERE actionable!=0 OR status IN ('pending','processing','held');
    UPDATE personal_actions SET state='cancelled',stopped=1 WHERE state='ready';
    UPDATE personal_actions SET state='unknown' WHERE state='submitting';
    UPDATE personal_delivery SET state='cancelled' WHERE state='ready';
    UPDATE personal_delivery SET state='unknown' WHERE state='submitting';
    UPDATE personal_bindings SET blocked=1,recovering=1;
    DELETE FROM personal_pairs;
    UPDATE personal_devices SET token='revoked:' || device;
  `);
  try {
    retireReminderReports(db);
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function hasMemoryJobs(db: DatabaseSync) {
  return !!db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='personal_memory_jobs'")
    .get();
}

export function verifyInactive(db: DatabaseSync) {
  if (
    hasMemoryJobs(db) &&
    db
      .prepare("SELECT 1 FROM personal_memory_jobs WHERE state NOT IN ('done','discarded') LIMIT 1")
      .get()
  )
    throw Error("Recovery copy still contains active memory jobs");
  if (
    hasReminders(db) &&
    db
      .prepare(
        `SELECT 1 FROM personal_reminders
         WHERE reason IS NULL OR reason IN ${pendingReminders} OR reason GLOB '*-pending' LIMIT 1`,
      )
      .get()
  )
    throw Error("Recovery copy still contains active reminders");
  if (
    db
      .prepare(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM personal_actions WHERE state IN ('ready','submitting')) OR
    EXISTS (SELECT 1 FROM personal_delivery WHERE state IN ('ready','submitting')) OR
    EXISTS (SELECT 1 FROM personal_inbox WHERE actionable!=0 OR status IN ('pending','processing','held')) OR
    EXISTS (SELECT 1 FROM personal_bindings WHERE blocked!=1 OR recovering!=1) OR
    EXISTS (SELECT 1 FROM personal_pairs) OR
    EXISTS (SELECT 1 FROM personal_devices WHERE token!='revoked:' || device)`)
      .get()
  )
    throw Error("Recovery copy still contains active work");
}
