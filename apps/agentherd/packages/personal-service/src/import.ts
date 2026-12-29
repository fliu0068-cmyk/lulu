import type { DatabaseSync } from "node:sqlite";
import { atomic, digest, requireId } from "./artifact-storage.ts";
import { ArtifactStore, type ArtifactVersion, archiveId } from "./artifacts.ts";
import { type Input, inspectOriginal, sameInput, sourceInput } from "./import-source.ts";
import {
  emptyReport,
  type GapReason,
  groups,
  type HistoricalMessage,
  type ImportGap,
  type ImportReport,
  type ImportSnapshot,
  messageId,
  original,
  references,
  type SourceRecord,
  type SourceRef,
  type SourceType,
  sourceKey,
} from "./import-types.ts";

export type {
  ArchiveState,
  Counts,
  GapReason,
  HistoricalMessage,
  ImportGap,
  ImportReport,
  ImportSnapshot,
  LedgerGroup,
  SourceRecord,
  SourceRef,
  SourceType,
} from "./import-types.ts";

const schema = `
  CREATE TABLE IF NOT EXISTS pi_profiles(
    profile TEXT PRIMARY KEY, owner TEXT NOT NULL, binding INTEGER NOT NULL, position INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS pi_unverified(
    owner TEXT NOT NULL, profile TEXT NOT NULL, object TEXT NOT NULL, type TEXT NOT NULL,
    PRIMARY KEY(owner,profile,object)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS pi_records(
    owner TEXT NOT NULL, profile TEXT NOT NULL, type TEXT NOT NULL, source TEXT NOT NULL,
    version INTEGER NOT NULL, object TEXT NOT NULL, proof TEXT NOT NULL, item TEXT NOT NULL,
    reason TEXT, artifact TEXT, revision INTEGER, deleted INTEGER NOT NULL,
    PRIMARY KEY(owner,profile,type,source,version), UNIQUE(owner,object)
  ) STRICT;
`;

/** Item-level ledger with opaque IDs. No filenames, paths, message text or accounts. */
export interface MappingProof {
  source: string;
  type: SourceType;
  sourceVersion: number;
  references: string[];
  outcome: "imported" | "missing" | "deleted";
  recordDigest?: string;
  target?: string;
  targetVersion?: number;
  digest?: string;
  length?: number;
}

interface Mapping {
  proof: string;
  item: string;
  reason: GapReason | null;
  artifact: string | null;
  revision: number | null;
  deleted: number;
}

interface OriginalResult {
  reason?: GapReason;
  artifact?: string;
  revision?: number;
}

function rowsOf(owner: string, batch: ImportSnapshot, report: ImportReport): Input[] {
  const unique = new Map<string, Input>();
  for (const raw of batch.rows) {
    const input = sourceInput(owner, batch.profile, raw);
    const { row, key } = input;
    const counts = report.ledger[groups[row.type]];
    counts.rows++;
    const prior = unique.get(key);
    if (prior) {
      if (!sameInput(prior, input)) throw Error("Conflicting source rows");
      counts.duplicates++;
      if ((prior.bytes?.length ?? 0) >= (input.bytes?.length ?? 0)) continue;
    } else counts.unique++;
    unique.set(key, input);
  }
  // Apply deletions first, then each object's available original versions in order.
  return Array.from(unique.values()).sort(
    (a, b) => Number(!!b.row.deleted) - Number(!!a.row.deleted) || a.row.version - b.row.version,
  );
}

/**
 * Imports inert, explicitly supplied records. It has no channel, scheduler,
 * execution callback, directory scanner or access to a live source profile.
 */
export class HistoryImport {
  readonly #db: DatabaseSync;
  readonly #files: ArtifactStore;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#files = new ArtifactStore(db);
    db.exec(schema);
  }

  /** Only the service writer upgrades old projections. Query-only archive
   * readers and backup verification must never change the source. */
  retireLegacyWithdrawals() {
    if (!this.#db.isTransaction) throw Error("Archive upgrade requires the writer");
    const owners = new Set<string>();
    const rows = this.#db
      .prepare(`SELECT r.*,p.owner AS verified FROM pi_records r
      LEFT JOIN pi_profiles p ON p.profile=r.profile WHERE r.deleted=0
      AND r.type IN ('message','document','html','attachment')
      AND json_extract(r.item,'$.state')='withdrawn'`)
      .all();
    for (const row of rows) {
      const owner = String(row.owner);
      const profile = String(row.profile);
      const item = JSON.parse(String(row.item)) as SourceRecord;
      if (
        row.verified !== owner ||
        item.type !== row.type ||
        item.id !== row.source ||
        item.version !== row.version ||
        row.object !== sourceKey(owner, profile, item) ||
        row.proof !== digest(String(row.item))
      )
        throw Error("Archive withdrawal failed integrity check");
      this.#retire(owner, profile, item);
      owners.add(owner);
    }
    return owners;
  }

  run(owner: string, batch: ImportSnapshot): ImportReport {
    requireId(owner);
    requireId(batch.profile);
    const position = batch.position ?? 0;
    if (
      !Number.isSafeInteger(position) ||
      position < 0 ||
      !Number.isSafeInteger(batch.binding) ||
      batch.binding < 1
    )
      throw Error("Invalid checkpoint");
    const report = emptyReport();
    const inputs = rowsOf(owner, batch, report);
    const profile = batch.profile;
    return atomic(this.#db, () => {
      const existing = this.#db
        .prepare("SELECT owner FROM pi_profiles WHERE profile=?")
        .get(profile);
      const verified = batch.verifiedOwner === owner && (!existing || existing.owner === owner);
      if (verified) {
        this.#db
          .prepare(`INSERT INTO pi_profiles VALUES(?,?,?,?) ON CONFLICT(profile)
          DO UPDATE SET binding=max(binding,excluded.binding),position=max(position,excluded.position)`)
          .run(profile, owner, batch.binding, position);
      }
      for (const input of inputs) {
        const { row, key } = input;
        const counts = report.ledger[groups[row.type]];
        if (!verified) {
          // Leave the original in its source. Only opaque review keys enter quarantine.
          this.#db
            .prepare("INSERT OR IGNORE INTO pi_unverified VALUES(?,?,?,?)")
            .run(owner, profile, key, row.type);
          counts.unverified++;
          continue;
        }
        this.#db
          .prepare("DELETE FROM pi_unverified WHERE owner=? AND profile=? AND object=?")
          .run(owner, profile, key);
        const status = this.#merge(owner, profile, input, report);
        counts[status]++;
      }
      report.gaps = this.gaps(owner);
      report.complete = verified && inputs.length > 0 && report.gaps.length === 0;
      return report;
    });
  }

  position(owner: string, profile: string): number | undefined {
    requireId(owner);
    const row = this.#db
      .prepare("SELECT position FROM pi_profiles WHERE owner=? AND profile=?")
      .get(owner, profile);
    return row ? Number(row.position) : undefined;
  }

  current(owner: string, profile: string, type: SourceType, id: string): SourceRecord | undefined {
    requireId(owner);
    const row = this.#db
      .prepare(`SELECT item FROM pi_records
      WHERE owner=? AND profile=? AND type=? AND source=? ORDER BY version DESC LIMIT 1`)
      .get(owner, profile, type, id);
    return row ? (JSON.parse(String(row.item)) as SourceRecord) : undefined;
  }

  /** Keep old message-to-version references without exposing a private profile to clients. */
  references(owner: string) {
    const rows = this.#db
      .prepare(
        "SELECT profile,source,version FROM pi_records WHERE owner=? AND type='message' AND deleted=0",
      )
      .all(owner);
    return rows.flatMap((row) => {
      const profile = String(row.profile),
        source = String(row.source),
        version = Number(row.version);
      const original = this.resolve(owner, profile, "message", source, version);
      return original ? [{ message: messageId(owner, profile, source, version), original }] : [];
    });
  }

  history(owner: string): HistoricalMessage[] {
    requireId(owner);
    const rows = this.#db
      .prepare(`SELECT profile,item FROM pi_records r WHERE owner=?
      AND type='message' AND deleted=0 ORDER BY r.rowid`)
      .all(owner);
    const result: HistoricalMessage[] = [];
    for (const row of rows) {
      const item = JSON.parse(String(row.item)) as SourceRecord;
      const profile = String(row.profile);
      if (!item.role || !item.text || item.state === "unpublished" || item.state === "withdrawn")
        continue;
      const message: HistoricalMessage = {
        id: messageId(owner, profile, item.id, item.version),
        owner,
        role: item.role,
        text: item.text,
        at: item.at,
        version: item.version,
      };
      if (item.replyTo) {
        message.replyTo = messageId(owner, profile, item.replyTo.id, item.replyTo.version);
      }
      result.push(message);
    }
    const visible = new Set(result.map((item) => item.id));
    for (const item of result) {
      if (item.replyTo && !visible.has(item.replyTo)) delete item.replyTo;
    }
    return result.sort((a, b) => a.at - b.at);
  }

  /** Terminal history tombstones let the timeline withdraw previously projected text. */
  removed(owner: string): string[] {
    requireId(owner);
    return this.#db
      .prepare(
        "SELECT profile,source,version FROM pi_records WHERE owner=? AND type='message' AND deleted=1 ORDER BY profile,source,version",
      )
      .all(owner)
      .map((row) => messageId(owner, String(row.profile), String(row.source), Number(row.version)));
  }

  resolve(
    owner: string,
    profile: string,
    type: SourceType,
    id: string,
    version: number,
  ): ArtifactVersion | undefined {
    requireId(owner);
    let record = this.#get(owner, profile, { type, id, version });
    if (!record || record.deleted) return;
    if (type === "message") {
      const item = JSON.parse(record.item) as SourceRecord;
      const links = item.links?.filter((link) => original(link.type));
      if (links?.length !== 1 || item.state === "unpublished" || item.state === "withdrawn") return;
      record = this.#get(owner, profile, links[0]);
    } else if (!original(type)) return;
    if (!record?.artifact || !record.revision || record.deleted || record.reason) return;
    const item = JSON.parse(record.item) as SourceRecord;
    if (item.state === "unpublished" || item.state === "withdrawn") return;
    const value = this.#verified(owner, profile, item, record.artifact, record.revision);
    const { bytes: _bytes, ...meta } = value;
    return meta;
  }

  /** Verify each mapped original against the source manifest, not only the row counts. */
  audit(owner: string, profile: string): MappingProof[] {
    requireId(owner);
    requireId(profile);
    const mappings = this.#db
      .prepare(`SELECT type,source,version,object,item,artifact,revision,reason,deleted
      FROM pi_records WHERE owner=? AND profile=? ORDER BY rowid`)
      .all(owner, profile);
    return mappings.map((row) => {
      const item = JSON.parse(String(row.item)) as SourceRecord;
      // A valid blob is insufficient if the key used by resolve no longer reaches it.
      if (
        row.type !== item.type ||
        row.source !== item.id ||
        row.version !== item.version ||
        row.object !== sourceKey(owner, profile, item)
      )
        throw Error("Archive mapping failed integrity check");
      const proof: MappingProof = {
        source: String(row.object),
        type: item.type,
        sourceVersion: item.version,
        references: references(item).map((ref) => sourceKey(owner, profile, ref)),
        outcome: row.deleted ? "deleted" : row.reason ? "missing" : "imported",
      };
      if (proof.outcome !== "imported") return proof;
      proof.recordDigest = digest(JSON.stringify(item));
      if (original(item.type)) {
        const artifact = this.#verified(
          owner,
          profile,
          item,
          String(row.artifact),
          Number(row.revision),
        );
        proof.target = artifact.artifactId;
        proof.targetVersion = artifact.version;
        proof.digest = artifact.digest;
        proof.length = artifact.length;
      } else {
        proof.target =
          item.type === "message" ? messageId(owner, profile, item.id, item.version) : proof.source;
        proof.targetVersion = item.version;
      }
      return proof;
    });
  }

  gaps(owner: string): ImportGap[] {
    requireId(owner);
    const gaps = new Map<string, ImportGap>();
    for (const row of this.#db
      .prepare("SELECT object,type FROM pi_unverified WHERE owner=?")
      .all(owner)) {
      const key = String(row.object);
      gaps.set(key, { key, type: row.type as SourceType, reason: "unverified-owner" });
    }
    const records = this.#db
      .prepare("SELECT object,profile,item,reason,deleted FROM pi_records WHERE owner=?")
      .all(owner);
    const present = new Set(records.map((row) => String(row.object)));
    for (const row of records) {
      if (row.deleted) continue;
      const item = JSON.parse(String(row.item)) as SourceRecord;
      const key = String(row.object);
      if (row.reason) gaps.set(key, { key, type: item.type, reason: row.reason as GapReason });
      for (const ref of references(item)) {
        const target = sourceKey(owner, String(row.profile), ref);
        if (!present.has(target))
          gaps.set(target, { key: target, type: ref.type, reason: "missing-reference" });
      }
    }
    return Array.from(gaps.values());
  }

  #verified(owner: string, profile: string, item: SourceRecord, id: string, version: number) {
    const artifact = this.#files.readForAudit(owner, id, version);
    if (
      !artifact ||
      artifact.digest !== item.digest ||
      artifact.length !== item.length ||
      artifact.version !== item.version ||
      artifact.kind !== item.type ||
      artifact.artifactId !== archiveId(owner, JSON.stringify([profile, item.type, item.id])) ||
      (item.sourceMessage &&
        artifact.sourceMessage !==
          messageId(owner, profile, item.sourceMessage.id, item.sourceMessage.version))
    ) {
      throw Error("Archive mapping failed integrity check");
    }
    return artifact;
  }

  #get(owner: string, profile: string, ref: SourceRef): Mapping | undefined {
    return this.#db
      .prepare(`SELECT proof,item,reason,artifact,revision,deleted FROM pi_records
      WHERE owner=? AND profile=? AND type=? AND source=? AND version=?`)
      .get(owner, profile, ref.type, ref.id, ref.version) as Mapping | undefined;
  }

  #merge(
    owner: string,
    profile: string,
    input: Input,
    report: ImportReport,
  ): "deleted" | "missing" | "imported" {
    const { row, proof, key, bytes } = input;
    const prior = this.#get(owner, profile, row);
    if (prior?.deleted) return "deleted";
    if (prior && !row.deleted && prior.proof !== proof) throw Error("Source identity conflict");
    const { type, id, version } = row;
    const removed =
      row.deleted ||
      this.#db
        .prepare(`SELECT 1 FROM pi_records
      WHERE owner=? AND profile=? AND type=? AND source=? AND deleted=1 LIMIT 1`)
        .get(owner, profile, type, id);
    let item = row;
    let target: OriginalResult = {};
    if (removed) {
      item = row.deleted ? row : { type, id, version, at: row.at, deleted: true };
      this.#retire(owner, profile, row);
    } else if (prior && !prior.reason) {
      if (original(type)) {
        const value = this.#verified(
          owner,
          profile,
          row,
          String(prior.artifact),
          Number(prior.revision),
        );
        if (bytes && !Buffer.from(bytes).equals(value.bytes.subarray(0, bytes.length))) {
          throw Error("Stored original conflict");
        }
      }
      return "imported";
    } else if (original(type)) {
      target = this.#importFile(owner, profile, input);
      if (target.artifact) report.added.versions++;
    }
    if (!prior) {
      report.added.records++;
      if (!removed && type === "message" && row.state !== "unpublished") report.added.messages++;
    }
    this.#db
      .prepare(`INSERT INTO pi_records VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(owner,profile,type,source,version) DO UPDATE SET
      reason=excluded.reason,artifact=excluded.artifact,revision=excluded.revision`)
      .run(
        owner,
        profile,
        type,
        id,
        version,
        key,
        proof,
        JSON.stringify(item),
        target.reason ?? null,
        target.artifact ?? null,
        target.revision ?? null,
        removed ? 1 : 0,
      );
    return removed ? "deleted" : target.reason ? "missing" : "imported";
  }

  #importFile(owner: string, profile: string, input: Input): OriginalResult {
    const { row, key } = input;
    const { type, id, version } = row;
    const checked = inspectOriginal(input);
    if (checked.reason) return { reason: checked.reason };
    const requestId = `legacy-${key}`;
    const plan = {
      ...checked.manifest,
      requestId,
      sourceMessage: row.sourceMessage
        ? messageId(owner, profile, row.sourceMessage.id, row.sourceMessage.version)
        : requestId,
    };
    const lineage = JSON.stringify([profile, type, id]);
    const result = this.#files.restore(owner, plan, lineage, version, checked.bytes);
    if (!result) return { reason: "upload-pending" };
    return { artifact: result.artifactId, revision: result.version };
  }

  #retire(owner: string, profile: string, ref: SourceRecord) {
    if (original(ref.type)) {
      this.#files.retire(owner, archiveId(owner, JSON.stringify([profile, ref.type, ref.id])));
    }
    const prior = this.#db
      .prepare(`SELECT version,item FROM pi_records WHERE
      owner=? AND profile=? AND type=? AND source=? AND deleted=0`)
      .all(owner, profile, ref.type, ref.id);
    for (const record of prior) {
      const { at } = JSON.parse(String(record.item)) as SourceRecord;
      const tombstone = {
        type: ref.type,
        id: ref.id,
        version: record.version,
        at,
        deleted: true,
        ...(ref.state === "withdrawn" ? { state: "withdrawn" } : {}),
      };
      this.#db
        .prepare(`UPDATE pi_records SET deleted=1,item=?,reason=NULL WHERE
        owner=? AND profile=? AND type=? AND source=? AND version=?`)
        .run(JSON.stringify(tombstone), owner, profile, ref.type, ref.id, record.version);
    }
  }
}
