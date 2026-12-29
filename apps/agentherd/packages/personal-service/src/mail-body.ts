import { digest as bytesDigest } from "./artifact-storage.ts";
import { documentEvidence } from "./evidence.ts";
import { attachmentMention, type BodyReference, bodyLookupText } from "./mail-evidence.ts";
import { type AttachmentProof, type AttachmentRef, type MailBody, plain } from "./mail-policy.ts";
import { originalsAt } from "./originals.ts";
import type { PersonalService } from "./run.ts";
import { digest, key } from "./store.ts";
import type { Message } from "./types.ts";

export type MailService = Pick<
  PersonalService,
  "store" | "timeline" | "inbox" | "actions" | "artifacts"
>;
export type PinnedBody = {
  body: MailBody;
  digest: string;
  length: number;
  composed?: boolean;
  attachment?: AttachmentProof;
};

export function verifiedFile(service: MailService, owner: string, expected: AttachmentProof) {
  const file = service.artifacts.read(owner, expected.artifactId, expected.version);
  if (
    !file ||
    file.conflict ||
    file.artifactId !== expected.artifactId ||
    file.version !== expected.version ||
    file.sourceMessage !== expected.sourceMessage ||
    file.title !== expected.title ||
    file.kind !== expected.kind ||
    file.length !== expected.length ||
    file.digest !== expected.digest ||
    file.bytes.byteLength !== expected.length ||
    bytesDigest(file.bytes) !== expected.digest
  )
    throw Error("File edition changed");
  return file;
}

// Keep the original owner, cutoff and reply identity. A quoted document
// must also agree with any explicit body title left after separating roles.
export function bodyOriginals(
  store: MailService["store"],
  input: Message,
  query: NonNullable<Parameters<typeof originalsAt>[2]>,
) {
  const text = bodyLookupText(input.text);
  return originalsAt(
    store,
    { ...input, text },
    {
      ...query,
      referencedCopy: query.referencedCopy && !/[《》]/u.test(text),
    },
  );
}

export function attachmentCandidates(service: MailService, input: Message) {
  const file = attachmentMention(input.text);
  if (!file) return [];
  // A quoted body and a private save title are separate from this file.
  return originalsAt(
    service.store,
    { ...input, text: input.text.slice(...file.range), replyTo: undefined },
    { title: file.title, version: file.version },
  );
}

export function attachmentAt(service: MailService, input: Message, ref: AttachmentRef) {
  const named = attachmentCandidates(service, input);
  if (
    named.length !== 1 ||
    named[0].artifactId !== ref.artifactId ||
    named[0].version !== ref.version
  )
    throw Error("Ambiguous attachment");
  const { title, length, digest, sourceMessage, kind } = named[0];
  const proof: AttachmentProof = {
    artifactId: ref.artifactId,
    version: ref.version,
    title,
    length,
    digest,
    sourceMessage,
    kind,
  };
  const file = verifiedFile(service, input.owner, proof);
  return { proof, bytes: Uint8Array.from(file.bytes) };
}

// Proximity alone cannot turn a chat answer or advice into an implicit draft.
// Require both the writer's exact composition event and its committed owner turn.
function isMailDraft(service: MailService, message: Message) {
  const { owner, replyTo, id } = message;
  if (
    !replyTo ||
    service.timeline.findEvent(owner, `assistant:mail-draft:${replyTo}`)?.id !== id ||
    !service.timeline.visible([message]).length
  )
    return false;
  return !!service.store.db
    .prepare(`SELECT 1 FROM personal_mail_requests r
      JOIN personal_messages m ON m.owner=r.owner AND m.id=r.source
      JOIN personal_inbox i ON i.owner=m.owner AND i.seq=m.seq
      WHERE r.owner=? AND r.source=? AND m.role='owner' AND m.kind='chat'
      AND i.status='resolved' AND i.actionable=1 AND m.seq<?
      AND json_extract(r.record,'$.result.state')='composed'
      AND json_extract(r.record,'$.result.trace.op')='compose'`)
    .get(owner, replyTo, message.seq);
}

// Select without constraining the catalog by the proposed ID or edition.
// Only a version in the parsed body clause can select an older publication.
export function matchesBody(
  service: MailService,
  input: Message,
  body: MailBody,
  reference?: BodyReference,
) {
  if (input.replyTo) return body.kind === "document" || input.replyTo === body.id;
  const previous = service.timeline.at(input.owner, input.seq - 1);
  if (body.kind === "message") {
    if (previous?.id !== body.id || reference?.version || !isMailDraft(service, previous))
      return false;
    // A chat origin can describe a file whose published bytes differ. It
    // cannot stand in for that file or for one of its later revisions.
    const linked = originalsAt(
      service.store,
      { ...input, text: "", replyTo: previous.id },
      { kind: "document" },
    );
    return !linked.length;
  }
  const candidates = bodyOriginals(service.store, input, {
    kind: "document",
    title: reference?.title,
    version: reference?.version,
    current: !reference?.version,
  });
  const [selected] = candidates;
  if (
    candidates.length !== 1 ||
    selected.artifactId !== body.artifactId ||
    selected.version !== body.version
  )
    return false;
  if (reference?.title) return true;
  const origin = service.timeline.get(input.owner, selected.sourceMessage);
  if (!origin || !service.timeline.visible([origin]).length) return false;
  if (reference?.version) return true;
  // With no name or edition the current document must also be the one in focus.
  // A newer chat draft cannot be replaced by an older file, even a unique one.
  return previous?.id === selected.sourceMessage;
}

export function readBody(
  service: MailService,
  input: Message,
  body: MailBody,
  composed = false,
  privateCopy = false,
  attachment?: AttachmentProof,
) {
  const { owner } = input;
  if (body.kind === "message") {
    // A newly composed chat body is pinned below by its source turn. The
    // instruction verifier still has to account for each marked copy title.
    if (!composed && !privateCopy && !attachment && /[《》]/u.test(input.text))
      throw Error("Named document requires an exact original");
    const m = service.timeline.get(owner, body.id);
    if (
      m?.role !== "assistant" ||
      m.source !== "service" ||
      m.kind !== "chat" ||
      m.version !== body.version ||
      service.store.db
        .prepare(
          "SELECT 1 FROM personal_messages WHERE owner=? AND replyTo=? AND kind='correction'",
        )
        .get(owner, m.id)
    )
      throw Error("No intact draft");
    if (composed) {
      if (
        m.replyTo !== input.id ||
        m.id !== service.timeline.findEvent(owner, `assistant:mail-draft:${input.id}`)?.id
      )
        throw Error("Unrelated composition");
    } else if (
      m.seq >= input.seq ||
      (input.replyTo ? input.replyTo !== m.id : m.seq !== input.seq - 1 || !isMailDraft(service, m))
    )
      throw Error("Draft outside request");
    return plain(m.text);
  }
  const { artifactId, version } = body;
  const referencedCopy = privateCopy || !!attachment;
  if (input.replyTo) {
    const linked = bodyOriginals(service.store, input, { referencedCopy });
    if (linked.length !== 1 || linked[0].artifactId !== artifactId || linked[0].version !== version)
      throw Error("The reply does not identify this original");
  }
  const { rows } = documentEvidence(service.store, service.artifacts, {
    owner,
    through: input.seq,
    artifactId,
    version,
    signal: new AbortController().signal,
  });
  // The evidence layer may redact or omit data. Only the exact original can be sent.
  const [manifest] = bodyOriginals(service.store, input, {
    artifactId,
    version,
    kind: "document",
    referencedCopy,
  });
  if (!manifest) throw Error("Unavailable original manifest");
  const original = verifiedFile(service, owner, manifest);
  if (rows.length !== 1 || !Buffer.from(rows[0].text).equals(original.bytes))
    throw Error("Unavailable or altered original");
  const quoted = input.replyTo && service.timeline.get(owner, input.replyTo);
  if (
    quoted &&
    quoted.source === "service" &&
    quoted.kind === "chat" &&
    quoted.text !== rows[0].text
  )
    throw Error("Different quoted draft");
  return plain(rows[0].text);
}

export function pin(
  service: MailService,
  input: Message,
  body: MailBody,
  title?: string,
  composed = false,
  privateCopy = false,
  attachment?: AttachmentProof,
) {
  const text = readBody(service, input, body, composed, privateCopy, attachment);
  const pinned: PinnedBody = {
    body,
    digest: digest(text),
    length: Buffer.byteLength(text),
    composed,
    attachment,
  };
  const saved =
    title === undefined
      ? undefined
      : service.artifacts.save(input.owner, {
          requestId: `mail-save:${input.id}`,
          title: key(title),
          kind: "document",
          bytes: Buffer.from(text),
          sourceMessage: body.kind === "message" ? body.id : input.id,
        });
  return { pinned, saved };
}
