import { atomic } from "./artifact-storage.ts";
import type { ArtifactStore, ArtifactVersion, SaveArtifact } from "./artifacts.ts";
import { linkOriginal, originalsAt } from "./originals.ts";
import type { Interpretation, Turn } from "./run.ts";
import { clean, digest, key, type PersonalStore } from "./store.ts";
import type { Timeline } from "./timeline.ts";
import type { Message } from "./types.ts";

export type SaveRequest =
  | { message: string; title: string; mode?: "copy" }
  | { mode: "edit"; title: string; baseVersion: number; start: number };

type Sources = { store: PersonalStore; timeline: Timeline; artifacts: ArtifactStore };

function documentTitle(value: string) {
  const title = key(value);
  if (
    title.trim() !== title ||
    title !== clean(title) ||
    /[\p{Cc}\p{Cf}<>:"/\\|?*《》]|^\.|\.$/u.test(title) ||
    (title.includes(".") && !/\.(?:md|txt)$/iu.test(title)) ||
    Buffer.byteLength(title) > 200
  )
    throw Error("Invalid document title");
  return title;
}

// Only a complete, direct owner instruction can request these capabilities.
// Excerpts and generated answers never enter this parser.
export async function interpretOriginals({
  input,
  history,
  reference,
}: Turn): Promise<Interpretation> {
  const { id: source, text } = input;
  const save = parseSave(input, history, reference);
  if (save) return { pending: "unrelated", save };
  if (input.source === "weixin") {
    const named =
      /^(?:请)?(?:把|将)((?:\d{4}-\d{2}-\d{2}的)?)《([^《》\r\n]+)》第\s*([1-9]\d*)\s*版(?:发到我的微信|发回我的微信|发给我|给我)[。！!]?$/u.exec(
        text,
      );
    if (named)
      return {
        pending: "unrelated",
        pickup: {
          source,
          text,
          title: named[2],
          version: Number(named[3]),
          date: named[1]?.slice(0, 10) || undefined,
        },
      };
    if (
      input.replyTo &&
      /^(?:请)?(?:把)?(?:这个原件|这份原件|这版)(?:发回我的微信|发到我的微信|发给我|给我)[。！!]?$/u.test(
        text,
      )
    )
      return { pending: "unrelated", pickup: { source, text } };
    if (input.replyTo && /^(我看到了原件|我已打开原件)[。！!]?$/u.test(text))
      return {
        pending: "unrelated",
        pickup: { source, text, confirmation: text.startsWith("我已") ? "opened" : "seen" },
      };
  }
  if (draftOnly(input)) return { pending: "unrelated", noResearch: true };
  // A withdrawal embedded in an unsupported request cannot release a previous file.
  return {
    pending: /(?:先别|不要|取消|停止|撤回|别发|不发|算了)/u.test(text) ? "uncertain" : "unrelated",
  };
}

function parseSave(
  input: Message,
  history: readonly Message[],
  reference?: Message,
): SaveRequest | undefined {
  const { text } = input;
  const copy =
    /^(?:请)?(?:先别投[，,]\s*只)?(?:把)?(?:(?:保存|另存)(?:刚才那版|这版|这份)|(?:刚才那版|这版|这份)(?:保存|另存))(?:为《([^《》\r\n]+)》)?[。！!]?$/u.exec(
      text,
    );
  if (copy) {
    const previous = input.replyTo ? reference : history.at(-2);
    return { mode: "copy", message: previous?.id ?? "", title: copy[1] ?? "未命名文稿" };
  }
  const edit = /^(?:请)?更新《([^《》\r\n]+)》第\s*([1-9]\d*)\s*版为[：:]/u.exec(text);
  if (edit)
    return { mode: "edit", title: edit[1], baseVersion: Number(edit[2]), start: edit[0].length };
}

export function draftOnly(input: Message) {
  return /^(?:请)?先别投[，,]\s*(?:只|帮我|先)?(?:写|起草)/u.test(input.text);
}

function admitted({ store, timeline }: Sources, input: Message, latest = input.seq) {
  const { owner, seq } = input;
  const now = timeline.at(owner, seq);
  const row = store.db
    .prepare(`SELECT i.status,i.actionable,i.generation,i.originalRef,m.fingerprint
    FROM personal_messages m JOIN personal_inbox i USING(owner,seq) WHERE m.owner=? AND m.seq=?`)
    .get(owner, seq);
  const binding = store.binding(owner);
  if (
    !now ||
    now.id !== input.id ||
    now.version !== input.version ||
    now.text !== input.text ||
    now.replyTo !== input.replyTo ||
    now.kind !== "chat" ||
    now.role !== "owner" ||
    !row ||
    (row.status !== "processing" && !(latest > seq && row.status === "pending")) ||
    row.actionable !== 1 ||
    row.fingerprint !==
      digest(JSON.stringify([input.text, input.replyTo, row.originalRef, false])) ||
    store.head(owner).stopped >= seq ||
    store.head(owner).latest !== latest ||
    (now.source === "weixin" &&
      (!binding || row.generation !== binding.generation || binding.blocked || binding.recovering))
  )
    throw Error("Inactive save request");
}

/** The trusted service supplies the fixed turn. Only it can choose the original bytes. */
function originalPlan(
  service: Sources,
  turn: Turn,
  request: SaveRequest,
  latest?: number,
): SaveArtifact {
  const { store, timeline, artifacts } = service;
  const { input, reference, history } = turn;
  const { owner, replyTo } = input;
  admitted(service, input, latest);
  const title = documentTitle(request.title);
  const requestId = `save:${input.id}`;
  if (request.mode) {
    const parsed = parseSave(input, history, reference);
    if (
      !parsed ||
      request.title !== parsed.title ||
      request.mode !== parsed.mode ||
      (request.mode === "edit"
        ? parsed.mode !== "edit" ||
          request.start !== parsed.start ||
          request.baseVersion !== parsed.baseVersion
        : parsed.mode !== "copy" || request.message !== parsed.message)
    )
      throw Error("Unverified save");
  }
  if (request.mode === "edit") {
    const { baseVersion, start } = request;
    if (!Number.isSafeInteger(baseVersion) || baseVersion < 1) throw Error("Invalid version");
    const body = input.text.slice(start);
    const matches = originalsAt(
      store,
      { ...input, text: input.text.slice(0, start) },
      { kind: "document", title, version: baseVersion, includeConflicts: true },
    );
    if (
      matches.length !== 1 ||
      (matches[0].conflict && !replyTo) ||
      !body.trim() ||
      body.includes("\0")
    )
      throw Error("Ambiguous edit");
    return {
      requestId,
      kind: "document",
      title,
      sourceMessage: input.id,
      bytes: Buffer.from(body),
      artifactId: matches[0].artifactId,
      baseVersion,
    };
  }
  const expected = replyTo ? reference : history.find((row) => row.id === request.message);
  const selected = timeline.get(owner, request.message);
  if (
    !expected ||
    !selected ||
    selected.owner !== owner ||
    expected.id !== selected.id ||
    (replyTo && replyTo !== selected.id) ||
    expected.version !== selected.version ||
    expected.text !== selected.text ||
    selected.seq >= input.seq ||
    selected.kind === "deleted" ||
    store.db
      .prepare("SELECT 1 FROM personal_messages WHERE owner=? AND replyTo=? AND kind='correction'")
      .get(owner, selected.id)
  )
    throw Error("Unavailable draft");
  const linked = store.db
    .prepare("SELECT 1 FROM personal_original_refs WHERE owner=? AND message=?")
    .get(owner, selected.id);
  let bytes: Uint8Array;
  if (linked) {
    if (!replyTo) throw Error("Choose a specific receipt");
    const rows = originalsAt(store, input, {
      kind: "document",
      referencedCopy: true,
      includeConflicts: true,
    });
    if (rows.length !== 1) throw Error("Ambiguous copy");
    const original = artifacts.read(owner, rows[0].artifactId, rows[0].version);
    if (!original) throw Error("No intact copy");
    bytes = original.bytes;
  } else {
    if (
      selected.role !== "assistant" ||
      selected.kind !== "chat" ||
      !selected.text.trim() ||
      selected.text.includes("\0")
    )
      throw Error("No visible draft");
    bytes = Buffer.from(selected.text);
  }
  return { requestId, kind: "document", title, bytes, sourceMessage: selected.id };
}

export function saveFromTurn(service: Sources, turn: Turn, request: SaveRequest): ArtifactVersion {
  return service.artifacts.save(turn.input.owner, originalPlan(service, turn, request));
}

interface ConcurrentEdit {
  input: Message;
  plan: SaveArtifact;
}

// Capture a private edit while its source is still actionable. Never keep a send,
// a recovered turn, two successive instructions from the same device or a different target.
export function concurrentEdit(
  service: Sources,
  earlier: Turn,
  decision: Interpretation,
  next: Turn,
): ConcurrentEdit | undefined {
  const { input } = earlier;
  if (
    input.source === next.input.source ||
    decision.pending !== "unrelated" ||
    decision.pickup ||
    decision.interests?.length ||
    decision.save?.mode !== "edit"
  )
    return;
  const later = parseSave(next.input, next.history, next.reference);
  if (
    later?.mode !== "edit" ||
    later.title !== decision.save.title ||
    later.baseVersion !== decision.save.baseVersion
  )
    return;
  try {
    return { input, plan: originalPlan(service, earlier, decision.save, next.input.seq) };
  } catch {
    // An earlier unverified selection cannot contribute a branch.
  }
}

export function publishSave(
  service: Sources,
  turn: Turn,
  request: SaveRequest,
  peer?: ConcurrentEdit,
) {
  const { store, timeline, artifacts } = service;
  const { owner } = turn.input;
  const plan = originalPlan(service, turn, request);
  return atomic(store.db, () => {
    if (
      peer &&
      plan.artifactId &&
      peer.plan.artifactId === plan.artifactId &&
      peer.plan.baseVersion === plan.baseVersion
    ) {
      const source = timeline.get(owner, peer.input.id);
      const revoked = store.db
        .prepare(`SELECT 1 FROM personal_messages WHERE owner=? AND
        replyTo IN (?,?) AND kind IN ('deleted','correction')`)
        .get(owner, peer.input.id, peer.input.replyTo ?? null);
      if (
        !revoked &&
        source?.kind === "chat" &&
        source.text === peer.input.text &&
        source.version === peer.input.version &&
        store.head(owner).stopped < source.seq
      ) {
        const previous = artifacts.save(owner, peer.plan);
        const receipt = timeline.publish(
          owner,
          `save-result:${source.id}`,
          `已${previous.conflict ? "保留冲突副本" : "更新"}《${previous.title}》第 ${previous.version} 版，${previous.length} 字节。`,
          "status",
          source.id,
        );
        linkOriginal(store, owner, receipt.id, previous);
      }
    }
    return artifacts.save(owner, plan);
  });
}
