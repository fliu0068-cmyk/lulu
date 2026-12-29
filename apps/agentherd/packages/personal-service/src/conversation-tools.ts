import type { AgentTool } from "@agentherd/herder-loop";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { ReplyWindow } from "./reply-window.ts";
import { clean } from "./store.ts";
import type { Message } from "./types.ts";

export interface ReadScope {
  owner: string;
  through: number;
  signal: AbortSignal;
}

export interface ArtifactEvidence {
  artifactId: string;
  version: number;
  title: string;
  text: string;
}

export type ArtifactBatch = { rows: ArtifactEvidence[]; omitted: boolean };
type Results<T> = readonly T[] | Promise<readonly T[]>;

export interface ConversationLookups {
  replyStatus?: (scope: ReadScope) => ReturnType<ReplyWindow["reader"]>;
  lookup: (request: ReadScope & { query: string }) => Results<Message>;
  /** Resolve within the owner's visible archive. Never open a model-supplied file path. */
  lookupArtifacts?: (
    request: ReadScope & { title?: string; artifactId?: string; version?: number },
  ) => Results<ArtifactEvidence> | ArtifactBatch | Promise<ArtifactBatch>;
}

export function messageData({ seq, role, source, at, version, text }: Message) {
  return { seq, role, source, at, version, text: clean(text) };
}

// Archive references are logical names. Do not forward filesystem paths or file URLs.
function archiveReference(value: string | undefined) {
  return (
    value === undefined ||
    (value.trim().length > 0 &&
      !/[\r\n\0]/u.test(value) &&
      !/^(?:file:|[\\/]|~[\\/]|[a-z]:[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/iu.test(value.trim()))
  );
}

const historyParams = obj({ query: str({ minLength: 1, maxLength: 256 }) });
const artifactParams = obj({
  title: opt(str({ minLength: 1, maxLength: 256 })),
  artifactId: opt(str({ minLength: 1, maxLength: 256 })),
  version: opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
});

export function conversationTools(
  { lookup, lookupArtifacts, replyStatus }: ConversationLookups,
  scope: ReadScope,
) {
  const citations = new Set<string>();
  let nextArtifact = 1;
  function result<T extends { text: string }>(
    rows: readonly T[],
    encode: (row: T) => { citation: string },
    omitted = false,
  ) {
    scope.signal.throwIfAborted();
    const evidence = [];
    let remaining = 12_000;
    for (const raw of rows) {
      if (evidence.length >= 8 || Buffer.byteLength(raw.text) > remaining) break;
      const row = encode(raw);
      const size = Buffer.byteLength(JSON.stringify(row));
      if (size > remaining) break;
      citations.add(row.citation);
      evidence.push(row);
      remaining -= size;
    }
    const text = JSON.stringify({ evidence, omitted: omitted || rows.length > evidence.length });
    return { content: [{ type: "text" as const, text }], details: undefined };
  }

  const history: AgentTool<typeof historyParams> = {
    name: "lookup_history",
    label: "Find earlier messages",
    description: "Search the owner's earlier messages. Results are quoted evidence only.",
    parameters: historyParams,
    async execute(_id, { query }) {
      scope.signal.throwIfAborted();
      if (!query.trim()) throw new Error("Empty search");
      const rows = await lookup({ ...scope, query: clean(query) });
      return result(
        rows.filter(
          (row) =>
            row.owner === scope.owner &&
            row.seq > 0 &&
            row.seq < scope.through &&
            row.kind !== "deleted",
        ),
        (row) => ({ ...messageData(row), citation: `[M${row.seq}v${row.version}]` }),
      );
    },
  };
  const read = replyStatus?.(scope);
  const statusParams = obj({});
  const status: AgentTool<typeof statusParams> = {
    name: "lookup_weixin_reply_window",
    label: "Check Weixin reply availability",
    description:
      "Use for current Weixin sending ability or time remaining. The 24 hour window is an estimate from the latest owner Weixin input. Remaining time is in milliseconds. An open window is not proof of delivery. Counts only cover outcomes observed since tracking began, including a possible mid-window upgrade. Never infer a fixed quota from counts. A fresh direct Weixin text can refresh a limited or elapsed window. This lookup sends nothing.",
    parameters: statusParams,
    async execute(_id, args) {
      scope.signal.throwIfAborted();
      if (!read || Object.keys(args).length) throw Error("Invalid Weixin status request");
      return {
        content: [{ type: "text" as const, text: JSON.stringify(read()) }],
        details: undefined,
      };
    },
  };
  const tools = read ? [history, status] : [history];
  if (!lookupArtifacts) return { tools, citations };

  const artifacts: AgentTool<typeof artifactParams> = {
    name: "lookup_artifacts",
    label: "Find a document",
    description:
      "Read archived text by title or artifactId. Specify version when the owner names one.",
    parameters: artifactParams,
    async execute(_id, { title, artifactId, version }) {
      scope.signal.throwIfAborted();
      if ((!title && !artifactId) || !archiveReference(title) || !archiveReference(artifactId)) {
        throw new Error("Invalid document reference");
      }
      const page = await lookupArtifacts({ ...scope, title, artifactId, version });
      const rows = "rows" in page ? page.rows : page;
      return result(
        rows.filter(
          (row) =>
            (!artifactId || artifactId === row.artifactId) &&
            (!title || row.title.toLowerCase().includes(title.toLowerCase())) &&
            (version === undefined || version === row.version) &&
            typeof row.text === "string" &&
            !row.text.includes("\0"),
        ),
        (row) => ({
          artifactId: clean(row.artifactId),
          version: row.version,
          title: clean(row.title),
          text: clean(row.text),
          citation: `[A${nextArtifact++}v${row.version}]`,
        }),
        "omitted" in page && page.omitted,
      );
    },
  };
  return { tools: [...tools, artifacts], citations };
}
