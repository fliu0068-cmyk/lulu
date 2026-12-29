import { publishedOriginal } from "./artifact-storage.ts";
import type { ArtifactStore, ArtifactVersion } from "./artifacts.ts";
import type { ArtifactBatch, ReadScope } from "./conversation-tools.ts";
import { clean, type PersonalStore } from "./store.ts";

/** Pin a monotonic publication position when the input is admitted, before model work. */
export function installEvidenceCutoff(store: PersonalStore) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS personal_original_refs (
      owner TEXT NOT NULL,message TEXT NOT NULL,artifact TEXT NOT NULL,version INTEGER NOT NULL,
      PRIMARY KEY(owner,message,artifact,version));
    CREATE TABLE IF NOT EXISTS personal_publications (
      position INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, artifact TEXT NOT NULL,
      version INTEGER NOT NULL, UNIQUE(owner,artifact,version));
    CREATE TABLE IF NOT EXISTS personal_cutoffs (
      owner TEXT NOT NULL, seq INTEGER NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(owner,seq));
    CREATE TRIGGER IF NOT EXISTS personal_publish_artifact AFTER INSERT ON pa_versions BEGIN
      INSERT INTO personal_publications(owner,artifact,version) VALUES(new.owner,new.artifact,new.version);
    END;
    CREATE TRIGGER IF NOT EXISTS personal_record_cutoff AFTER INSERT ON personal_inbox BEGIN
      INSERT INTO personal_cutoffs VALUES(new.owner,new.seq,(SELECT coalesce(max(position),0) FROM personal_publications));
    END;
    INSERT INTO personal_publications(owner,artifact,version)
      SELECT v.owner,v.artifact,v.version FROM pa_versions v WHERE NOT EXISTS
        (SELECT 1 FROM personal_publications p WHERE p.owner=v.owner AND p.artifact=v.artifact AND p.version=v.version);
  `);
}

export function documentEvidence(
  store: PersonalStore,
  artifacts: ArtifactStore,
  {
    owner,
    title,
    artifactId,
    version,
    through,
    signal,
  }: ReadScope & { title?: string; artifactId?: string; version?: number },
): ArtifactBatch {
  const page = store.db
    .prepare(`SELECT v.meta FROM pa_versions v
    JOIN personal_publications p USING(owner,artifact,version)
    JOIN personal_cutoffs c ON c.owner=p.owner AND c.seq=? AND p.position<=c.position
    WHERE v.owner=? AND (? IS NULL OR v.artifact=?) AND (? IS NULL OR v.version=?)
    AND (? IS NULL OR instr(lower(json_extract(v.meta,'$.title')),lower(?))>0)
    AND json_extract(v.meta,'$.kind')='document' AND NOT json_extract(v.meta,'$.conflict')
    AND ${publishedOriginal}
    AND NOT EXISTS (SELECT 1 FROM pa_retired r WHERE r.owner=v.owner AND r.artifact=v.artifact)
    AND (EXISTS (SELECT 1 FROM personal_messages m WHERE m.owner=v.owner AND m.id=json_extract(v.meta,'$.sourceMessage')
         AND m.seq<? AND m.kind!='deleted')
      OR EXISTS (SELECT 1 FROM pi_records r WHERE r.owner=v.owner AND r.artifact=v.artifact AND r.revision=v.version
         AND r.deleted=0 AND r.reason IS NULL AND json_extract(v.meta,'$.sourceMessage')='legacy-'||r.object))
    ORDER BY p.position DESC LIMIT 9`)
    .all(
      through,
      owner,
      artifactId ?? null,
      artifactId ?? null,
      version ?? null,
      version ?? null,
      title ?? null,
      title ?? null,
      through,
    );
  const result: ArtifactBatch = { rows: [], omitted: page.length > 8 };
  for (const row of page.slice(0, 8)) {
    signal.throwIfAborted();
    const meta = JSON.parse(String(row.meta)) as ArtifactVersion;
    if (meta.length > 12_000) {
      result.omitted = true;
      continue;
    }
    const data = artifacts.read(owner, meta.artifactId, meta.version);
    if (!data) {
      result.omitted = true;
      continue;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data.bytes);
    if (text.includes("\0")) {
      result.omitted = true;
      continue;
    }
    result.rows.push({
      artifactId: meta.artifactId,
      version: meta.version,
      title: meta.title,
      text: clean(text),
    });
  }
  return result;
}
