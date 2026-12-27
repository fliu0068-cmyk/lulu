import { documentEvidence } from "./evidence.ts";
import { type MailBody, plain } from "./mail-policy.ts";
import { originalsAt } from "./originals.ts";
import type { PersonalService } from "./run.ts";
import { digest, key } from "./store.ts";
import type { Message } from "./types.ts";

export type MailService = Pick<
  PersonalService,
  "store" | "timeline" | "inbox" | "actions" | "artifacts"
>;
export type PinnedBody = { body: MailBody; digest: string; composed?: boolean };

export function readBody(
  service: MailService,
  input: Message,
  body: MailBody,
  composed = false,
  privateCopy = false,
) {
  const { owner } = input;
  if (body.kind === "message") {
    if (!privateCopy && /[《》]/u.test(input.text))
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
  if (input.replyTo) {
    const linked = originalsAt(service.store, input, { referencedCopy: privateCopy });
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
  const original = service.artifacts.read(owner, artifactId, version);
  if (!original || rows.length !== 1 || !Buffer.from(rows[0].text).equals(original.bytes))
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
) {
  const text = readBody(service, input, body, composed, privateCopy);
  const pinned: PinnedBody = { body, digest: digest(text), composed };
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
