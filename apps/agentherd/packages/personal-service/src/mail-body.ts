import { digest as bytesDigest } from "./artifact-storage.ts";
import { documentEvidence } from "./evidence.ts";
import { singleAttachment } from "./mail-evidence.ts";
import {
  type AttachmentProof,
  type AttachmentRef,
  editionEvidence,
  type MailBody,
  ownerWords,
  plain,
} from "./mail-policy.ts";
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

export function attachmentAt(service: MailService, input: Message, ref: AttachmentRef) {
  // A quoted draft fixes the body. A separately named attachment still uses this turn's cutoff.
  const named = originalsAt(
    service.store,
    { ...input, replyTo: undefined },
    { named: true, version: ref.version },
  );
  if (
    named.length !== 1 ||
    named[0].artifactId !== ref.artifactId ||
    named[0].version !== ref.version
  )
    throw Error("Ambiguous attachment");
  const { title, length, digest, sourceMessage, kind } = named[0];
  if (!input.text.includes(title) || /[\\/\r\n\0]/u.test(title) || title === "." || title === "..")
    throw Error("Invalid attachment title");
  const start = input.text.indexOf(title);
  const end = start + title.length;
  if (
    (start > 0 && !/[\s《，,：:（(]/u.test(input.text[start - 1])) ||
    (end < input.text.length && !/[\s》，,。；;）)]/u.test(input.text[end]))
  )
    throw Error("Partial attachment title");
  const words = ownerWords(input.text.replace(title, " "));
  const editions = editionEvidence(words);
  if (editions.length !== 1 || editions[0] !== ref.version || !singleAttachment(input.text, title))
    throw Error("Missing attachment instruction");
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
    if (!privateCopy && !attachment && /[《》]/u.test(input.text))
      throw Error("Named document requires an exact original");
    const m = service.timeline.get(owner, body.id);
    if (
      m?.role !== "assistant" ||
      m.source !== "service" ||
      m.kind !== "chat" ||
      m.version !== body.version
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
      (input.replyTo
        ? input.replyTo !== m.id
        : !service.timeline.recent(owner, input.seq).some((old) => old.id === m.id))
    )
      throw Error("Draft outside request");
    return plain(m.text);
  }
  const { artifactId, version } = body;
  const referencedCopy = privateCopy || !!attachment;
  if (input.replyTo) {
    const linked = originalsAt(service.store, input, { referencedCopy });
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
  const [manifest] = originalsAt(service.store, input, {
    artifactId,
    version,
    kind: "document",
    referencedCopy,
  });
  if (!manifest) throw Error("Unavailable original manifest");
  const original = verifiedFile(service, owner, manifest);
  if (rows.length !== 1 || !Buffer.from(rows[0].text).equals(original.bytes))
    throw Error("Unavailable or altered original");
  if (!input.replyTo) {
    const named = originalsAt(service.store, input, { kind: "document", named: true });
    const matches = originalsAt(service.store, input, {
      kind: "document",
      title: original.title,
      version,
    });
    if (matches.length !== 1 || (named.length > 0 && !input.text.includes(original.title)))
      throw Error("Ambiguous or unrelated original");
  }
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
