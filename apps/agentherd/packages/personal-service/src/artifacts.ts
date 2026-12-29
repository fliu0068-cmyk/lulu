import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { atomic, digest, initArtifacts, publishedOriginal, requireId } from "./artifact-storage.ts";
import { clean } from "./store.ts";

interface Draft {
  title: string;
  kind: "document" | "attachment" | "html";
  sourceMessage: string;
}

export interface Upload extends Draft {
  requestId: string;
  length: number;
  digest: string;
  artifactId?: string;
  baseVersion?: number;
}

export type SaveArtifact = Omit<Upload, "length" | "digest"> & { bytes: Uint8Array };

export interface ArtifactVersion extends Draft {
  artifactId: string;
  version: number;
  baseVersion?: number;
  conflict: boolean;
  conflictOf?: string;
  length: number;
  digest: string;
}

export type Artifact = ArtifactVersion & { bytes: Uint8Array };

interface Progress {
  state: "pending" | "published";
  received: number;
  length: number;
}

interface Plan extends Upload {
  // An imported revision occupies its original position even if an older file is still missing.
  historical?: { artifactId: string; version: number };
}

interface StoredUpload {
  plan: Plan;
  reserved: string;
  received: number;
  receipt?: ArtifactVersion;
}

function manifest(input: Upload): Upload {
  const { requestId, title, kind, sourceMessage, length, digest, artifactId, baseVersion } = input;
  for (const value of [requestId, title, sourceMessage]) requireId(value);
  if (
    !["document", "attachment", "html"].includes(kind) ||
    !Number.isSafeInteger(length) ||
    length <= 0 ||
    !/^[a-f0-9]{64}$/.test(digest)
  ) {
    throw Error("Invalid original manifest");
  }
  const result: Upload = { requestId, title: clean(title), kind, sourceMessage, length, digest };
  if (artifactId !== undefined || baseVersion !== undefined) {
    if (!artifactId || !baseVersion || !Number.isSafeInteger(baseVersion) || baseVersion < 1) {
      throw Error("An edit requires the original and its exact base version");
    }
    requireId(artifactId);
    result.artifactId = artifactId;
    result.baseVersion = baseVersion;
  }
  return result;
}

function verify(data: Uint8Array, expected: { length: number; digest: string }) {
  if (data.byteLength !== expected.length || digest(data) !== expected.digest) {
    throw Error("Original failed integrity check");
  }
}

function progress(upload: StoredUpload): Progress {
  return {
    state: upload.receipt ? "published" : "pending",
    received: upload.received,
    length: upload.plan.length,
  };
}

export function archiveId(owner: string, lineage: string): string {
  return `archive-${digest(JSON.stringify([owner, lineage]))}`;
}

/** A service-side store. The caller authenticates the owner, never a filename or a path. */
export class ArtifactStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    initArtifacts(db);
  }

  #published() {
    return this.#db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pi_records'")
      .get()
      ? publishedOriginal
      : "v.artifact NOT GLOB 'archive-*'";
  }

  list(owner: string, artifactId?: string): ArtifactVersion[] {
    requireId(owner);
    if (artifactId !== undefined) requireId(artifactId);
    const rows = this.#db
      .prepare(`SELECT meta FROM pa_versions v WHERE owner=?
      AND (? IS NULL OR artifact=?) AND ${this.#published()} AND NOT EXISTS
      (SELECT 1 FROM pa_retired r WHERE r.owner=v.owner AND r.artifact=v.artifact)
      ORDER BY v.artifact,v.version`)
      .all(owner, artifactId ?? null, artifactId ?? null);
    return rows.map((row) => JSON.parse(String(row.meta)) as ArtifactVersion);
  }

  read(owner: string, artifactId: string, version: number): Artifact | undefined {
    return this.#read(owner, artifactId, version, false);
  }

  /** Trusted recovery code verifies private editions without publishing them. */
  readForAudit(owner: string, artifactId: string, version: number): Artifact | undefined {
    return this.#read(owner, artifactId, version, true);
  }

  #read(owner: string, artifactId: string, version: number, audit: boolean): Artifact | undefined {
    requireId(owner);
    requireId(artifactId);
    if (!Number.isSafeInteger(version) || version < 1) return;
    const row = this.#db
      .prepare(`SELECT meta, bytes, plan FROM pa_versions v
      JOIN pa_uploads u USING(owner,request)
      WHERE v.owner=? AND v.artifact=? AND v.version=?
      AND ${audit || !artifactId.startsWith("archive-") ? "1" : this.#published()} AND NOT EXISTS
      (SELECT 1 FROM pa_retired r WHERE r.owner=v.owner AND r.artifact=v.artifact)`)
      .get(owner, artifactId, version);
    if (!row) return;
    const meta = JSON.parse(String(row.meta)) as ArtifactVersion;
    const plan = JSON.parse(String(row.plan)) as Upload;
    if (
      meta.artifactId !== artifactId ||
      meta.version !== version ||
      meta.length !== plan.length ||
      meta.digest !== plan.digest ||
      meta.kind !== plan.kind ||
      meta.sourceMessage !== plan.sourceMessage ||
      meta.title !== plan.title ||
      !(row.bytes instanceof Uint8Array)
    ) {
      throw Error("Version failed integrity check");
    }
    verify(row.bytes, plan);
    return { ...meta, bytes: row.bytes };
  }

  begin(owner: string, input: Upload): Progress {
    return atomic(this.#db, () => this.#begin(owner, manifest(input)));
  }

  #begin(owner: string, plan: Plan): Progress {
    requireId(owner);
    const existing = this.#lookup(owner, plan.requestId);
    if (existing) {
      if (JSON.stringify(existing.plan) !== JSON.stringify(plan)) {
        throw Error("Request already bound to a different original");
      }
      if (existing.receipt) this.#checked(owner, existing.receipt);
      return progress(existing);
    }
    if (plan.artifactId && plan.baseVersion) {
      const base = this.read(owner, plan.artifactId, plan.baseVersion);
      if (base?.kind !== plan.kind) throw Error("Unknown original or base version");
    }
    this.#db
      .prepare("INSERT INTO pa_uploads(owner,request,plan,reserved) VALUES(?,?,?,?)")
      .run(
        owner,
        plan.requestId,
        JSON.stringify(plan),
        plan.historical?.artifactId ?? randomUUID(),
      );
    return { state: "pending", length: plan.length, received: 0 };
  }

  append(owner: string, requestId: string, offset: number, chunk: Uint8Array): Progress {
    return atomic(this.#db, () => {
      const upload = this.#required(owner, requestId);
      if (
        !(chunk instanceof Uint8Array) ||
        !chunk.length ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > upload.received ||
        offset + chunk.length > upload.plan.length
      ) {
        throw Error("Invalid upload range");
      }
      if (offset < upload.received) {
        const bytes = upload.receipt
          ? this.#checked(owner, upload.receipt).bytes
          : this.#assemble(owner, requestId);
        if (!Buffer.from(chunk).equals(bytes.subarray(offset, offset + chunk.length))) {
          throw Error("Conflicting upload replay");
        }
        return progress(upload);
      }
      this.#db.prepare("INSERT INTO pa_parts VALUES(?,?,?,?)").run(owner, requestId, offset, chunk);
      upload.received += chunk.length;
      if (upload.received === upload.plan.length)
        verify(this.#assemble(owner, requestId), upload.plan);
      this.#db
        .prepare("UPDATE pa_uploads SET received=? WHERE owner=? AND request=?")
        .run(upload.received, owner, requestId);
      return progress(upload);
    });
  }

  finish(owner: string, requestId: string): ArtifactVersion {
    return atomic(this.#db, () => {
      const { plan, reserved, received, receipt } = this.#required(owner, requestId);
      if (receipt) {
        this.#checked(owner, receipt);
        return receipt;
      }
      if (received !== plan.length) throw Error("Incomplete upload");
      const bytes = this.#assemble(owner, requestId);
      verify(bytes, plan);
      const { title, kind, sourceMessage, length, digest, baseVersion, artifactId } = plan;
      const meta: ArtifactVersion = {
        artifactId: reserved,
        version: 1,
        title,
        kind,
        sourceMessage,
        length,
        digest,
        conflict: false,
      };
      if (plan.historical) {
        meta.version = plan.historical.version;
        if (
          this.#db
            .prepare("SELECT 1 FROM pa_versions WHERE owner=? AND artifact=? AND version=?")
            .get(owner, reserved, meta.version)
        )
          throw Error("Source revision conflict");
        if (
          meta.version > 1 &&
          this.#db
            .prepare("SELECT 1 FROM pa_versions WHERE owner=? AND artifact=? AND version=?")
            .get(owner, reserved, meta.version - 1)
        )
          meta.baseVersion = meta.version - 1;
      }
      if (artifactId && baseVersion) {
        if (!this.read(owner, artifactId, baseVersion)) throw Error("Original no longer available");
        // A private edition also occupies its version. Never overwrite it or disclose its body.
        const latest = this.#db
          .prepare("SELECT max(version) AS version FROM pa_versions WHERE owner=? AND artifact=?")
          .get(owner, artifactId);
        meta.baseVersion = baseVersion;
        if (latest?.version === baseVersion) {
          meta.artifactId = artifactId;
          meta.version = baseVersion + 1;
        } else {
          // The other editor's version stays current. Preserve both branches.
          meta.conflict = true;
          meta.conflictOf = artifactId;
        }
      }
      this.#db
        .prepare("INSERT INTO pa_versions VALUES(?,?,?,?,?,?)")
        .run(owner, meta.artifactId, meta.version, requestId, JSON.stringify(meta), bytes);
      this.#checked(owner, meta);
      this.#db.prepare("DELETE FROM pa_parts WHERE owner=? AND request=?").run(owner, requestId);
      return meta;
    });
  }

  save(owner: string, input: SaveArtifact): ArtifactVersion {
    if (!(input.bytes instanceof Uint8Array)) throw Error("Original bytes required");
    const { bytes } = input;
    const plan = manifest({ ...input, length: bytes.byteLength, digest: digest(bytes) });
    return atomic(this.#db, () => {
      this.#stage(owner, plan, bytes);
      return this.finish(owner, plan.requestId);
    });
  }

  /** Called by the archive adapter only. A live editor cannot request a historical slot. */
  restore(
    owner: string,
    input: Upload,
    lineage: string,
    version: number,
    bytes: Uint8Array,
  ): ArtifactVersion | undefined {
    const plan: Plan = manifest(input);
    requireId(lineage);
    if (plan.artifactId || !Number.isSafeInteger(version) || version < 1)
      throw Error("Invalid archive version");
    plan.historical = { artifactId: archiveId(owner, lineage), version };
    return atomic(this.#db, () => {
      this.#stage(owner, plan, bytes);
      if (bytes.length === plan.length) return this.finish(owner, plan.requestId);
    });
  }

  #stage(owner: string, plan: Plan, bytes: Uint8Array): void {
    const { requestId } = plan;
    const progress = this.#begin(owner, plan);
    if (progress.state === "published") return;
    let received = progress.received;
    if (received) {
      const n = Math.min(received, bytes.length);
      const staged = this.#assemble(owner, requestId);
      if (!staged.subarray(0, n).equals(bytes.subarray(0, n))) {
        // A partial retry is never authority to replace staged bytes. A complete
        // matching original may repair this one unpublished request atomically.
        verify(bytes, plan);
        this.#db.prepare("DELETE FROM pa_parts WHERE owner=? AND request=?").run(owner, requestId);
        this.#db
          .prepare("UPDATE pa_uploads SET received=0 WHERE owner=? AND request=?")
          .run(owner, requestId);
        received = 0;
      }
    }
    if (received < bytes.length) this.append(owner, requestId, received, bytes.subarray(received));
  }

  /** A deletion is terminal. It also blocks pending edits and old request replays. */
  retire(owner: string, artifactId: string): void {
    requireId(owner);
    requireId(artifactId);
    this.#db
      .prepare(`INSERT OR IGNORE INTO pa_retired
      SELECT owner,reserved FROM pa_uploads WHERE owner=? AND reserved=? LIMIT 1`)
      .run(owner, artifactId);
  }

  #checked(owner: string, receipt: ArtifactVersion): Artifact {
    const actual = this.readForAudit(owner, receipt.artifactId, receipt.version);
    if (!actual || actual.digest !== receipt.digest || actual.length !== receipt.length) {
      throw Error("Original unavailable or failed integrity check");
    }
    return actual;
  }

  #lookup(owner: string, requestId: string): StoredUpload | undefined {
    requireId(owner);
    requireId(requestId);
    const row = this.#db
      .prepare(`SELECT plan,reserved,received,meta FROM pa_uploads
      LEFT JOIN pa_versions USING(owner,request) WHERE owner=? AND request=?`)
      .get(owner, requestId);
    if (!row) return;
    const plan = JSON.parse(String(row.plan)) as Plan;
    const id = plan.artifactId ?? String(row.reserved);
    if (this.#db.prepare("SELECT 1 FROM pa_retired WHERE owner=? AND artifact=?").get(owner, id))
      throw Error("Original no longer available");
    return {
      plan,
      reserved: String(row.reserved),
      received: Number(row.received),
      ...(row.meta ? { receipt: JSON.parse(String(row.meta)) } : {}),
    };
  }

  #required(owner: string, requestId: string): StoredUpload {
    const upload = this.#lookup(owner, requestId);
    if (!upload) throw Error("Unknown upload");
    return upload;
  }

  #assemble(owner: string, requestId: string): Buffer {
    const parts = this.#db
      .prepare("SELECT bytes FROM pa_parts WHERE owner=? AND request=? ORDER BY offset")
      .all(owner, requestId);
    return Buffer.concat(parts.map((row) => row.bytes as Uint8Array));
  }
}
