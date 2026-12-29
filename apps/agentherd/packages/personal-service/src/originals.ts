import { publishedOriginal } from "./artifact-storage.ts";
import type { ArtifactVersion } from "./artifacts.ts";
import type { PersonalStore } from "./store.ts";
import type { Message } from "./types.ts";

export type OriginalRef = Pick<ArtifactVersion, "artifactId" | "version">;

export function linkOriginal(
  store: PersonalStore,
  owner: string,
  message: string,
  value: OriginalRef,
) {
  store.db
    .prepare(`INSERT OR IGNORE INTO personal_original_refs(owner,message,artifact,version)
    VALUES(?,?,?,?)`)
    .run(owner, message, value.artifactId, value.version);
}

// Prefer the source event time over import order. The private service uses the
// owner request for a new save and the draft time only for older unlabelled records.
export const originalTime = `coalesce(
  (SELECT json_extract(r.item,'$.at') FROM pi_records r
    WHERE r.owner=v.owner AND r.object=substr(v.request,8) AND r.artifact=v.artifact AND r.revision=v.version AND r.deleted=0 AND r.reason IS NULL),
  (SELECT m.at FROM personal_messages m WHERE m.owner=v.owner
    AND m.id=CASE WHEN v.request GLOB 'save:*' THEN substr(v.request,6) WHEN v.request GLOB 'mail-save:*' THEN substr(v.request,11) END),
  (SELECT m.at FROM personal_messages m WHERE m.owner=v.owner AND m.id=json_extract(v.meta,'$.sourceMessage')))`;

/** Select from the exact publication frontier at intake. A receipt pins one specific revision. */
export function originalsAt(
  store: PersonalStore,
  input: Message,
  query: {
    title?: string;
    date?: string;
    includeConflicts?: boolean;
    named?: boolean;
    current?: boolean;
    referencedCopy?: boolean;
    kind?: ArtifactVersion["kind"];
    artifactId?: string;
    version?: number;
  } = {},
) {
  const { owner, seq, replyTo } = input;
  // A complete title supplied by the owner narrows every lookup, including
  // the fallback list and the second check immediately before a claim.
  let title = query.title;
  if (!(query.referencedCopy && input.replyTo) && /[《》]/u.test(input.text)) {
    const match = /^[^《》]*《([^《》]+)》[^《》]*$/u.exec(input.text);
    if (!match?.[1].trim() || (title !== undefined && title !== match[1])) return [];
    title = match[1];
  }
  if (query.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/u.test(query.date)) return [];
  const matches = store.db
    .prepare(`SELECT v.meta FROM pa_versions v
    JOIN personal_publications p USING(owner,artifact,version)
    JOIN personal_cutoffs c ON c.owner=p.owner AND c.seq=? AND p.position<=c.position
    WHERE v.owner=? AND (NOT json_extract(v.meta,'$.conflict') OR ?=1)
    AND (? IS NULL OR date((${originalTime})/1000, 'unixepoch', '+8 hours')=?)
    AND (?=0 OR NOT EXISTS (SELECT 1 FROM personal_publications newer
      WHERE newer.owner=v.owner AND newer.artifact=v.artifact
        AND newer.version>v.version AND newer.position<=c.position
        AND EXISTS (SELECT 1 FROM pa_versions v
          WHERE v.owner=newer.owner AND v.artifact=newer.artifact AND v.version=newer.version
            AND ${publishedOriginal})))
    AND ${publishedOriginal}
    AND NOT EXISTS (SELECT 1 FROM pa_retired r WHERE r.owner=v.owner AND r.artifact=v.artifact)
    AND (EXISTS (SELECT 1 FROM personal_messages m WHERE m.owner=v.owner AND m.id=json_extract(v.meta,'$.sourceMessage')
      AND m.seq<? AND m.kind!='deleted' AND NOT EXISTS (SELECT 1 FROM personal_messages e
        WHERE e.owner=m.owner AND e.replyTo=m.id AND e.kind='correction'))
      OR EXISTS (SELECT 1 FROM pi_records r WHERE r.owner=v.owner AND r.artifact=v.artifact AND r.revision=v.version
        AND r.deleted=0 AND r.reason IS NULL AND json_extract(v.meta,'$.sourceMessage')='legacy-'||r.object))
    AND (? IS NULL OR (EXISTS (SELECT 1 FROM personal_messages m
        WHERE m.owner=v.owner AND m.id=? AND m.kind!='deleted' AND m.seq<?)
      AND ((json_extract(v.meta,'$.sourceMessage')=? AND NOT EXISTS
          (SELECT 1 FROM pi_records a WHERE a.owner=v.owner AND a.artifact=v.artifact)
          AND NOT EXISTS (SELECT 1 FROM personal_original_refs b WHERE b.owner=v.owner AND b.message=?))
          OR EXISTS (SELECT 1 FROM personal_original_refs r
        WHERE r.owner=v.owner AND r.message=? AND r.artifact=v.artifact AND r.version=v.version))))
    AND (? IS NULL OR instr(?,json_extract(v.meta,'$.title'))>0)
    AND (? IS NULL OR json_extract(v.meta,'$.title')=?)
    AND (? IS NULL OR json_extract(v.meta,'$.kind')=?)
    AND (? IS NULL OR v.artifact=?) AND (? IS NULL OR v.version=?)
    ORDER BY p.position DESC LIMIT 9`)
    .all(
      seq,
      owner,
      query.includeConflicts ? 1 : 0,
      query.date ?? null,
      query.date ?? null,
      Number(!!query.current),
      seq,
      replyTo ?? null,
      replyTo ?? null,
      seq,
      replyTo ?? null,
      replyTo ?? null,
      replyTo ?? null,
      query.named ? 1 : null,
      input.text,
      title ?? null,
      title ?? null,
      query.kind ?? null,
      query.kind ?? null,
      query.artifactId ?? null,
      query.artifactId ?? null,
      query.version ?? null,
      query.version ?? null,
    );
  return matches.map((row) => JSON.parse(String(row.meta)) as ArtifactVersion);
}
