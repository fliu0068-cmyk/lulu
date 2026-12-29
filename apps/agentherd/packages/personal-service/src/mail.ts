import { installMailHoldOrder } from "./actions.ts";
import { bounded } from "./bounded.ts";
import {
  attachmentAt,
  attachmentCandidates,
  bodyOriginals,
  type MailService,
  matchesBody,
  type PinnedBody,
  pin,
  readBody,
} from "./mail-body.ts";
import {
  attachmentLabel,
  attachmentMention,
  deliveryEvidence,
  requestedCopy,
  revisesWeekly,
  workflowCondition,
} from "./mail-evidence.ts";
import {
  type AttachmentProof,
  asksForAttachment,
  type Choice,
  checkDecision,
  conflictingLabel,
  defersMail,
  type MailDecision,
  type MailDirectory,
  type MailEnvelope,
  type MailOccurrence,
  type MailOptions,
  type MailResult,
  type MailTurn,
  mailContinuation,
  mailDirectory,
  plain,
  type Recipient,
  recipientReply,
  type Selection,
  select,
  type Target,
  trace,
  verified,
  type WeeklyRule,
} from "./mail-policy.ts";
import {
  due,
  occurrences,
  prepareOccurrence,
  publishOccurrence,
  type WeeklySchedule,
  weeklyKey,
} from "./mail-weekly.ts";
import { linkOriginal } from "./originals.ts";
import { digest } from "./store.ts";
import type { Message } from "./types.ts";

export type {
  MailAccount,
  MailBody,
  MailContact,
  MailDecision,
  MailEnvelope,
  MailFinal,
  MailIntent,
  MailOccurrence,
  MailOptions,
  MailResult,
  MailTrace,
  MailTurn,
  Recipient,
  WeeklyRule,
} from "./mail-policy.ts";

interface Request {
  result: MailResult;
  proof: string;
  created: number;
  pinned?: PinnedBody;
  recipient?: Recipient;
  originalRecipient?: Recipient;
  account?: string;
  choices?: Choice[];
  clarification?: { id: string; proof: string; qualifier?: string };
  weekly?: WeeklySchedule;
  revisionHold?: true;
  target?: Target;
  when?: string;
}

const proof = (input: Message) =>
  digest(JSON.stringify([input.id, input.seq, input.text, input.version, input.replyTo]));
const targetKey = (account: string, target: Target) =>
  digest(JSON.stringify([account, target.contact, target.to]));
const held = (source: string): MailResult => ({ source, state: "held" });
const clarificationWindow = 15 * 60_000;
const unclearLabel =
  "无法区分收件人和其他要求，已暂停。如需发送，请在新指令中写明完整邮箱和全部要求。";
const invalidDirectory = "通讯录中的收件人信息不完整或有冲突，未发送。";

async function interpret(options: MailOptions, turn: MailTurn) {
  const decision = await bounded(() => options.classify(turn), turn.signal);
  return structuredClone(decision);
}

/** An isolated service capability. Never give the reader or classifier a provider handle. */
export class PersonalMail {
  readonly #s: MailService;
  readonly #options: MailOptions;

  constructor(service: MailService, options: MailOptions) {
    const { store, timeline, actions, inbox, artifacts } = service;
    this.#s = { store, timeline, actions, inbox, artifacts };
    if (
      options.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) ||
        options.timeoutMs < 1 ||
        options.timeoutMs > 30_000)
    )
      throw Error("Invalid mail timeout");
    this.#options = options;
    installMailHoldOrder(store.db);
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS personal_mail_requests (
        owner TEXT NOT NULL, source TEXT NOT NULL, record TEXT NOT NULL,
        PRIMARY KEY(owner,source));
      CREATE TABLE IF NOT EXISTS personal_mail_links (
        owner TEXT NOT NULL, source TEXT NOT NULL, request TEXT NOT NULL,
        PRIMARY KEY(owner,source));
    `);
  }

  #request(owner: string, source: string): Request | undefined {
    const row = this.#s.store.db
      .prepare("SELECT record FROM personal_mail_requests WHERE owner=? AND source=?")
      .get(owner, source);
    if (row) return JSON.parse(String(row.record)) as Request;
  }
  #record(owner: string, row: Request) {
    this.#s.store.db
      .prepare(`INSERT INTO personal_mail_requests VALUES(?,?,?)
      ON CONFLICT(owner,source) DO UPDATE SET record=excluded.record`)
      .run(owner, row.result.source, JSON.stringify(row));
    return row.result;
  }

  result(owner: string, source: string): MailResult | undefined {
    const link = this.#s.store.db
      .prepare("SELECT request FROM personal_mail_links WHERE owner=? AND source=?")
      .get(owner, source);
    const row = this.#request(owner, link ? String(link.request) : source);
    if (!row) return;
    const { result } = row;
    if (!result.actionId) return result;
    const { state, stopped, receipt } = this.#s.actions.get(owner, result.actionId);
    return {
      ...result,
      state: row.weekly && state === "ready" ? "scheduled" : state,
      stopped,
      receipt,
    };
  }

  #input(owner: string, id: string, status: "pending" | "resolved") {
    const { store, timeline } = this.#s;
    const input = timeline.get(owner, id);
    if (
      input?.role !== "owner" ||
      input.kind !== "chat" ||
      (input.source !== "desktop" && input.source !== "weixin")
    )
      return;
    const head = store.head(owner);
    if (input.seq <= head.stopped || (status === "pending" && input.seq !== head.latest)) return;
    const row = store.db
      .prepare(`SELECT i.status,i.actionable,i.generation,i.originalRef,m.fingerprint
      FROM personal_inbox i JOIN personal_messages m USING(owner,seq) WHERE i.owner=? AND i.seq=?`)
      .get(owner, input.seq);
    if (
      !row?.actionable ||
      (row.status !== status && !(status === "pending" && row.status === "processing"))
    )
      return;
    // A redacted text is useful for conversation but cannot stand in for the full instruction.
    if (
      row.fingerprint !==
      digest(JSON.stringify([input.text, input.replyTo, row.originalRef, false]))
    )
      return;
    if (input.source === "weixin") {
      const b = store.binding(owner);
      if (!b || b.blocked || b.generation !== row.generation) return;
    }
    if (input.replyTo) {
      const ref = timeline.get(owner, input.replyTo);
      if (!ref || ref.kind === "deleted" || ref.seq >= input.seq) return;
    }
    return input;
  }

  // Only an intact status event written for this request can stand in for it.
  #receipt(input: Message, request: string, event: string) {
    const { owner } = input;
    const { store, timeline } = this.#s;
    const entry = timeline.findEvent(owner, event);
    const receipt = entry && timeline.get(owner, entry.id);
    const original = timeline.get(owner, request);
    if (
      !original ||
      receipt?.kind !== "status" ||
      receipt.role !== "assistant" ||
      receipt.source !== "service" ||
      receipt.replyTo !== request ||
      receipt.seq <= original.seq ||
      receipt.seq >= input.seq ||
      store.db
        .prepare(
          "SELECT 1 FROM personal_messages WHERE owner=? AND replyTo=? AND kind='correction'",
        )
        .get(owner, receipt.id)
    )
      return;
    return receipt.id;
  }

  #recipientRequest(input: Message) {
    const { store } = this.#s;
    const old = store.db
      .prepare(`SELECT m.id FROM personal_messages m JOIN personal_inbox i USING(owner,seq)
      WHERE m.owner=? AND m.seq<? ORDER BY m.seq DESC LIMIT 1`)
      .get(input.owner, input.seq);
    if (!old) return;
    const original = this.#input(input.owner, String(old.id), "resolved");
    if (!original) return;
    const question = this.#receipt(input, original.id, `assistant:mail-recipient:${original.id}`);
    if (!question || (input.replyTo && input.replyTo !== original.id && input.replyTo !== question))
      return;
    return original;
  }

  #previous(input: Message) {
    const { store } = this.#s;
    const original = this.#recipientRequest(input);
    if (!original) return;
    const row = this.#request(input.owner, original.id);
    if (
      row?.result.state !== "needs-recipient" ||
      row.proof !== proof(original) ||
      store.now() < row.created ||
      store.now() - row.created > clarificationWindow
    )
      return;
    return { original, row };
  }

  // Rebuild the reply chain at claim. The 15-minute window applies when
  // the owner answers, not when a later condition or weekly slot is due.
  #confirmedReply(owner: string, row: Request) {
    const { clarification, result } = row;
    if (!clarification) return;
    const reply = this.#input(owner, clarification.id, "resolved");
    if (
      !reply ||
      proof(reply) !== clarification.proof ||
      this.#recipientRequest(reply)?.id !== result.source ||
      !this.#s.store.db
        .prepare("SELECT 1 FROM personal_mail_links WHERE owner=? AND source=? AND request=?")
        .get(owner, reply.id, result.source)
    )
      return;
    return reply;
  }

  async handle(owner: string, source: string, signal?: AbortSignal): Promise<MailResult> {
    const prior = this.result(owner, source);
    if (prior) return prior;
    const { store, timeline, actions, inbox } = this.#s;
    const input = this.#input(owner, source, "pending");
    if (!input || store.binding(owner)?.recovering) return held(source);
    const previous = this.#previous(input);
    const pending = actions
      .list(owner)
      .filter(
        (a) =>
          a.state === "ready" && ["mail:body", "mail:attachment", "mail:weekly"].includes(a.step),
      )
      .map((a) => a.source);
    const timeout = AbortSignal.timeout(30_000);
    const guard = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let result: MailResult;
    try {
      const named = bodyOriginals(store, input, {
        kind: "document",
        named: true,
        referencedCopy: true,
      });
      const candidates = named.length
        ? named
        : bodyOriginals(store, input, { kind: "document", referencedCopy: true }).filter((doc) => {
            if (input.replyTo) return true;
            const origin = timeline.get(owner, doc.sourceMessage);
            return origin && timeline.visible([origin]).length;
          });
      const attachments = attachmentCandidates(this.#s, input);
      const decision = await interpret(this.#options, {
        input: Object.freeze({ ...input }),
        history: timeline.context(owner, input.seq, input.seq),
        reference: input.replyTo ? timeline.get(owner, input.replyTo) : undefined,
        signal: guard,
        pending,
        documentsOmitted: candidates.length > 8,
        attachmentsOmitted: attachments.length > 8,
        attachments: attachments
          .slice(0, 8)
          .map(({ artifactId, title, kind, version }) => ({ artifactId, title, kind, version })),
        findDocument: (title, version) => {
          guard.throwIfAborted();
          if (
            !input.text.includes(title) ||
            !title.trim() ||
            !Number.isSafeInteger(version) ||
            version < 1 ||
            !this.#input(owner, source, "pending")
          )
            return;
          const rows = bodyOriginals(store, input, {
            kind: "document",
            title,
            version,
            named: true,
          });
          if (rows.length !== 1) return;
          return { title, version, artifactId: rows[0].artifactId };
        },
        documents: candidates
          .slice(0, 8)
          .map(({ artifactId, version, title }) => ({ artifactId, version, title })),
        clarification: previous && {
          request: previous.original.id,
          qualifiers: previous.row.choices?.map((c) => c.qualifier) ?? [],
        },
      });
      guard.throwIfAborted();
      checkDecision(input, decision);
      const current = this.#input(owner, source, "pending");
      if (!current || proof(current) !== proof(input) || store.binding(owner)?.recovering)
        return this.result(owner, source) ?? held(source);
      if (decision.op === "conversation") {
        return { source, state: "conversation", impact: decision.pending };
      }
      result = store.write(() => this.#apply(input, decision));
    } catch {
      if (!store.db.isOpen) return held(source);
      const existing = this.result(owner, source);
      if (existing) return existing;
      if (this.#input(owner, source, "pending")) {
        store.write(() => {
          inbox.resolve(owner, input.seq, "uncertain");
          timeline.publish(
            owner,
            `mail-held:${source}`,
            "这条消息暂时无法判断，相关操作已暂停。",
            "status",
            source,
          );
        });
      }
      return held(source);
    }
    if (result.state === "ready") return this.submit(owner, result.source);
    return result;
  }

  #checkContinuation(input: Message, request: string) {
    const { owner, replyTo } = input;
    const { store } = this.#s;
    const rows = store.db
      .prepare(`SELECT a.id,a.step,a.source,h.seq,m.kind,m.text,p.position FROM personal_actions a
        LEFT JOIN personal_action_holds h USING(owner,id)
        LEFT JOIN personal_mail_hold_order p ON p.owner=h.owner AND p.id=h.id AND p.seq=h.seq
        LEFT JOIN personal_messages m ON m.owner=h.owner AND m.seq=h.seq
        WHERE a.owner=? AND a.step IN ('mail:body','mail:attachment','mail:weekly') AND a.state='ready' AND a.seq<?`)
      .all(owner, input.seq);
    const deferred = rows.filter(
      (r) =>
        r.seq !== null && (r.position !== null || r.kind !== "chat" || defersMail(String(r.text))),
    );
    const pending = this.#request(owner, request);
    const id = pending?.result.actionId;
    const step = pending?.weekly
      ? "mail:weekly"
      : pending?.pinned?.attachment
        ? "mail:attachment"
        : "mail:body";
    const matching = rows.filter((r) => r.source === request);
    if (!id || !matching.length || matching.some((r) => r.id !== id || r.step !== step))
      throw Error("No unique pending mail action");
    const event = pending.weekly
      ? `assistant:mail-scheduled:${request}`
      : `assistant:mail-result:${request}:ready`;
    const instruction = mailContinuation(input.text);
    if (!instruction) throw Error("Missing direct continuation");
    if (replyTo && replyTo !== request && this.#receipt(input, request, event) !== replyTo)
      throw Error("Unrelated mail reference");
    if (instruction.position !== undefined) {
      // A missing position on a waiting sibling could have matched this ordinal.
      // Losing old evidence must never make a previously ambiguous choice unique.
      const target = deferred.filter((r) => r.source === request);
      if (
        !target.length ||
        deferred.some((r) => !Number.isSafeInteger(r.position) || Number(r.position) < 1) ||
        target.some((r) => r.position !== instruction.position) ||
        deferred.some((r) => r.source !== request && r.position === instruction.position)
      )
        throw Error("Conflicting mail position");
    } else if (!replyTo && rows.some((r) => r.source !== request)) {
      throw Error("Ambiguous mail continuation");
    }
    return id;
  }

  #apply(input: Message, d: MailDecision): MailResult {
    const { owner, id: source } = input;
    const { inbox, timeline, store, actions } = this.#s;
    const row: Request = {
      result: { ...held(source), trace: trace(input, d) },
      proof: proof(input),
      created: store.now(),
    };
    if (d.op === "uncertain") throw Error("Unknown meaning");
    if (d.op === "stop") {
      inbox.resolve(owner, input.seq, "stop");
      const submitted = actions.list(owner).filter((a) => a.stopped && a.step.startsWith("mail:"));
      const note = submitted.some((a) => a.state === "accepted")
        ? "此前有邮件已受理，无法撤回，是否送达未知。"
        : submitted.some((a) => a.state === "submitting" || a.state === "unknown")
          ? "此前有邮件已提交，结果待核对。"
          : "";
      timeline.publish(owner, `mail-stop:${source}`, `已停止后续操作。${note}`, "status", source);
      row.result.state = "stopped";
      return this.#record(owner, row);
    }
    const resumeId = d.op === "resume" ? this.#checkContinuation(input, d.request) : undefined;
    // A revision has its own target check. A model-supplied pending.stop
    // must never cancel a second rule before that check.
    const revising = d.op === "weekly" && (d.replace !== undefined || revisesWeekly(input.text));
    const note = revising ? undefined : actions.assess(owner, input.seq, d.pending, resumeId);
    inbox.resolve(owner, input.seq, "unrelated");
    if (note) timeline.publish(owner, `mail-pending:${source}`, note, "status", source);
    if (d.op === "advice" || d.op === "compose") {
      const draft = d.op === "compose";
      timeline.publish(
        owner,
        (draft ? "mail-draft:" : "mail-advice:") + source,
        plain(draft ? d.draft : d.answer),
        "chat",
        source,
      );
      row.result.state = draft ? "composed" : "advice";
      return this.#record(owner, row);
    }
    if (d.op === "resume" || d.op === "clarify" || d.op === "supply-recipient") {
      const original = this.#input(owner, d.request, "resolved");
      const pending = original && this.#request(owner, original.id);
      if (!pending || pending.proof !== proof(original)) throw Error("No active mail request");
      if (pending.result.trace && row.result.trace)
        pending.result.trace.continuation = {
          source,
          op: d.op,
          instruction: row.result.trace.instruction,
          recipientRange: row.result.trace.recipientRange,
        };
      let result: MailResult;
      if (d.op === "resume") {
        const ready = this.result(owner, d.request);
        if (ready?.state !== "ready" && ready?.state !== "scheduled")
          throw Error("No pending step");
        this.#record(owner, pending);
        result = this.result(owner, d.request) ?? held(source);
      } else {
        if (this.#previous(input)?.original.id !== d.request)
          throw Error("No current clarification");
        const directory = mailDirectory(this.#options, owner);
        const instruction = this.#instruction(original, pending, directory);
        if (!instruction) throw Error("No verified delivery instruction");
        let choice: Selection;
        const label =
          d.op === "clarify" ? d.qualifier : "name" in d.recipient ? d.recipient.name : undefined;
        if (label && conflictingLabel(label)) {
          this.#publish(owner, row.result, unclearLabel);
          return this.#record(owner, row);
        }
        if (d.op === "supply-recipient") {
          if (pending.recipient || pending.choices?.length)
            throw Error("Cannot replace an existing recipient");
          pending.recipient = d.recipient;
          pending.clarification = { id: input.id, proof: proof(input) };
          choice = select(directory, recipientReply(input, d.recipient), d.recipient);
        } else {
          if (!pending.choices?.length) throw Error("No current choices");
          choice = select(directory, instruction, pending.recipient, {
            choices: pending.choices,
            qualifier: d.qualifier,
          });
          pending.clarification = { id: input.id, proof: proof(input), qualifier: d.qualifier };
        }
        if ("unavailable" in choice) {
          row.result.state = "unavailable";
          this.#publish(owner, row.result, invalidDirectory);
          return this.#record(owner, row);
        }
        if (!("target" in choice)) throw Error("Unverified clarification");
        result = this.#prepare(original, pending, choice);
      }
      store.db
        .prepare("INSERT INTO personal_mail_links VALUES(?,?,?)")
        .run(owner, source, d.request);
      return result;
    }
    if (d.op === "weekly") {
      const weekly = this.#options.weekly;
      if (!weekly) {
        row.result.state = "unavailable";
        this.#publish(owner, row.result);
        return this.#record(owner, row);
      }
      const zone = weekly.timeZone(owner);
      if (typeof zone !== "string" || !zone.trim()) throw Error("Missing owner time zone");
      new Intl.DateTimeFormat("en", { timeZone: zone });
      const { weekday, time, when, title, replace } = d;
      const rule: WeeklyRule = { weekday, time, when, title, replace };
      row.weekly = { rule, zone, entries: [] };
      if (revising && (!replace || (d.pending && d.pending !== "unrelated")))
        return this.#holdRevision(input, row);
      row.recipient = d.recipient;
      return this.#start(input, row);
    }
    if (d.op !== "save" && d.op !== "send" && d.op !== "compose-send")
      throw Error("Unsupported request");
    // Do not publish an invented replacement into the next turn's draft history.
    // Full clause and order checks still gate storage and delivery below.
    if (
      d.op === "compose-send" &&
      !/(?:写|拟|起草)/u.test(input.text.replace(/《[^《》]*》/gu, ""))
    )
      return this.#blocked(input, row, false);
    const body = d.op === "compose-send" ? this.#compose(input, d.draft) : d.body;
    let attachment: AttachmentProof | undefined;
    let blockedAttachment = false;
    if (d.op !== "save" && (d.attachment || asksForAttachment(input.text))) {
      try {
        if (d.attachment) attachment = attachmentAt(this.#s, input, d.attachment).proof;
      } catch {
        // A failed file check blocks the entire submission. It cannot undo a private draft.
      }
      blockedAttachment = !attachment;
    }
    const directory = mailDirectory(this.#options, owner);
    const copy = d.op === "save" ? d.title : d.saveAs;
    const recipient = d.op === "save" ? undefined : d.recipient;
    const evidence = row.result.trace;
    if (evidence) Object.assign(evidence, { body, attachment });
    if (recipient && "name" in recipient && conflictingLabel(recipient.name)) {
      this.#publish(owner, row.result, unclearLabel);
      return this.#record(owner, row);
    }
    const proposal = evidence && {
      trace: evidence,
      title:
        body.kind === "document"
          ? bodyOriginals(store, input, { ...body, referencedCopy: true })[0]?.title
          : undefined,
      savedTitle: copy,
      recipient,
      directory,
      when: d.op === "save" ? undefined : d.when,
      attachment,
    };
    const checked =
      proposal &&
      (copy !== undefined
        ? requestedCopy(input.text, proposal)
        : d.op === "send"
          ? deliveryEvidence(input.text, proposal)
          : undefined);
    if (copy !== undefined && !checked) {
      this.#publish(
        owner,
        row.result,
        d.op === "save"
          ? "未能核实另存要求或完整名称，未保存。"
          : "未能核实另存要求或完整名称，未保存，也未发送。",
      );
      return this.#record(owner, row);
    }
    if (d.op !== "compose-send" && !matchesBody(this.#s, input, body, checked?.reference)) {
      this.#publish(
        owner,
        row.result,
        "请指明要用的文稿和版本，或直接引用原稿。未保存，也未发送。",
      );
      return this.#record(owner, row);
    }
    const { pinned, saved } = pin(
      this.#s,
      input,
      body,
      copy,
      d.op === "compose-send",
      copy !== undefined || (blockedAttachment && (d.op === "compose-send" || !!input.replyTo)),
      attachment,
    );
    row.pinned = pinned;
    row.result.saved = saved;
    if (d.op === "save") {
      row.result.state = "saved";
      this.#publish(owner, row.result);
      return this.#record(owner, row);
    }
    row.recipient = d.recipient;
    row.when = d.when;
    if (blockedAttachment) return this.#blocked(input, row, true);
    return this.#start(input, row, directory);
  }

  #blocked(input: Message, row: Request, attachment: boolean) {
    row.result.state = "held";
    if (attachment && row.result.trace)
      row.result.trace.attachmentRange = attachmentMention(input.text)?.range;
    this.#publish(
      input.owner,
      row.result,
      attachment
        ? row.pinned?.attachment
          ? "未能核实完整的附件清单和发送要求，未发送。"
          : `无法核实或不支持${attachmentLabel(input.text)}，未发送。`
        : "未能核实明确的发送要求和全部条件，未发送。",
    );
    return this.#record(input.owner, row);
  }

  // Rebuild the same destination and authority evidence at selection, clarification
  // and claim. A title may contain a contact, a condition or the delivery verb.
  #instruction(input: Message, row: Request, directory: MailDirectory) {
    const { pinned, weekly, result } = row;
    const evidence = result.trace;
    if (!evidence) return;
    const body = pinned?.body;
    let title = weekly?.rule.title;
    if (body?.kind === "document") {
      const [manifest] = bodyOriginals(this.#s.store, input, {
        ...body,
        referencedCopy: !!pinned?.attachment || !!result.saved,
      });
      if (!manifest) return;
      title = manifest.title;
    }
    const original =
      row.originalRecipient ??
      (row.clarification && !row.clarification.qualifier ? undefined : row.recipient);
    const checked = deliveryEvidence(input.text, {
      trace: evidence,
      title,
      savedTitle: result.saved?.title,
      attachment: pinned?.attachment,
      weekly: weekly?.rule,
      when: row.when,
      recipient: original,
      directory,
    });
    if (
      !checked ||
      (body && !pinned?.composed && !matchesBody(this.#s, input, body, checked.reference))
    )
      return;
    const { reference: _reference, ...ranges } = checked;
    Object.assign(evidence, ranges);
    if (directory.unavailable) return;
    const source = { owner: input.owner, text: input.text, recipientRange: checked.recipientRange };
    if (row.originalRecipient && checked.recipientRange) {
      // A missing contact allowed a direct answer. That answer cannot replace
      // a newly resolvable destination or bypass a new set of choices.
      const current = select(directory, source, row.originalRecipient);
      if (!("choices" in current) || current.choices.length) return;
    }
    return source;
  }

  #start(input: Message, row: Request, directory = mailDirectory(this.#options, input.owner)) {
    const instruction = this.#instruction(input, row, directory);
    if (row.weekly?.rule.replace && !instruction) return this.#holdRevision(input, row);
    if (directory.unavailable) {
      row.result.state = "unavailable";
      this.#publish(input.owner, row.result, "暂时无法读取通讯录，未发送。");
      return this.#record(input.owner, row);
    }
    if (!instruction) {
      if (row.recipient && "name" in row.recipient && conflictingLabel(row.recipient.name)) {
        this.#publish(input.owner, row.result, unclearLabel);
        return this.#record(input.owner, row);
      }
      return this.#blocked(input, row, asksForAttachment(input.text));
    }
    return this.#prepare(input, row, select(directory, instruction, row.recipient));
  }

  #compose(input: Message, text: string) {
    const draft = this.#s.timeline.publish(
      input.owner,
      `mail-draft:${input.id}`,
      plain(text),
      "chat",
      input.id,
    );
    return { kind: "message" as const, id: draft.id, version: draft.version };
  }

  #weeklyRoots(input: Message, row: Request) {
    const { owner, replyTo } = input;
    const roots = this.#s.actions
      .list(owner)
      .filter(
        (a) => a.step === "mail:weekly" && a.seq < input.seq && a.state === "ready" && !a.stopped,
      );
    const named = roots.filter(
      (a) => this.#request(owner, a.source)?.weekly?.rule.title === row.weekly?.rule.title,
    );
    const quoted = replyTo
      ? roots.filter(
          (a) =>
            replyTo === a.source ||
            this.#receipt(input, a.source, `assistant:mail-scheduled:${a.source}`) === replyTo,
        )
      : [];
    return { named, quoted };
  }

  #holdRevision(input: Message, row: Request) {
    const { owner, seq } = input;
    const { named, quoted } = this.#weeklyRoots(input, row);
    // A conflict affects only the owner's possible targets. It cannot move
    // an unrelated rule, and it cannot give a new rule a provider claim.
    const hold = this.#s.store.db.prepare(
      "INSERT OR IGNORE INTO personal_action_holds(owner,id,seq) VALUES(?,?,?)",
    );
    const target = row.account && row.target && targetKey(row.account, row.target);
    const addressed = named.filter((a) => a.target === target);
    const affected = quoted.length ? quoted : addressed.length ? addressed : named;
    for (const item of affected) hold.run(owner, item.id, seq);
    row.result.state = "held";
    row.revisionHold = true;
    this.#publish(
      owner,
      row.result,
      "未能核实要更改的每周发送安排，未改期。请引用原请求或登记回执，写明时间、文稿和收件人。",
    );
    return this.#record(owner, row);
  }

  #replacement(input: Message, row: Request, target: string) {
    const { named, quoted } = this.#weeklyRoots(input, row);
    const matches = input.replyTo ? quoted : named.filter((a) => a.target === target);
    if (matches.length !== 1 || matches[0].source !== row.weekly?.rule.replace) return;
    const guard = matches[0];
    const prior = this.#request(input.owner, guard.source);
    if (
      !prior?.weekly ||
      prior.result.actionId !== guard.id ||
      !this.#weeklyTarget(input.owner, prior, input)
    )
      return;
    return { guard, through: prior.weekly.entries.at(-1)?.period ?? prior.weekly.through };
  }

  #prepare(input: Message, row: Request, selection: Selection) {
    const { owner, id: source } = input;
    const { actions, timeline } = this.#s;
    const { result, pinned } = row;
    if (!pinned && !row.weekly) throw Error("Missing body");
    if (row.weekly?.rule.replace && !("target" in selection)) return this.#holdRevision(input, row);
    if ("unavailable" in selection) {
      result.state = "unavailable";
      this.#publish(owner, result, invalidDirectory);
    } else if ("choices" in selection) {
      result.state = "needs-recipient";
      row.choices = selection.choices;
      // A literal without a verified match is a suggestion, never a bound target.
      if (!selection.choices.length) {
        row.originalRecipient = row.recipient;
        row.recipient = undefined;
      }
      const list = selection.choices.map((c) => c.qualifier).join("、");
      const question = list
        ? `你指的是教哪门课的那位（${list}）？`
        : "收件人是谁？请告诉我姓名或完整邮箱。";
      timeline.publish(
        owner,
        `mail-recipient:${source}`,
        (result.saved ? "已保存。" : "") + question,
        "status",
        source,
      );
    } else {
      const account = verified(this.#options, owner, !!pinned?.attachment);
      if (!account) {
        if (row.weekly?.rule.replace) return this.#holdRevision(input, row);
        result.state = "unavailable";
        this.#publish(
          owner,
          result,
          pinned?.attachment ? `邮箱无法提交${attachmentLabel(input.text)}，未发送。` : undefined,
        );
      } else {
        row.account = account;
        row.target = selection.target;
        if (result.trace)
          result.trace.recipient = selection.target.contact ? "directory" : "owner-address";
        if (row.weekly) {
          const replaces = row.weekly.rule.replace;
          if (replaces) {
            const replacement = this.#replacement(input, row, targetKey(account, row.target));
            if (!replacement) return this.#holdRevision(input, row);
            const { guard, through } = replacement;
            row.weekly.through = through;
            actions.advance(owner, "mandate", guard.mandate, guard.revision + 1);
          }
          result.actionId = actions.prepare(owner, {
            source,
            step: "mail:weekly",
            target: targetKey(account, row.target),
            object: weeklyKey(row.weekly),
            version: 1,
            mandate: `mail:${source}`,
            revision: 1,
          });
          result.state = "scheduled";
          const { rule, zone } = row.weekly;
          timeline.publish(
            owner,
            `mail-scheduled:${source}`,
            "已安排每周" +
              "一二三四五六日"[rule.weekday - 1] +
              " " +
              rule.time +
              "（" +
              zone +
              "）发送《" +
              rule.title +
              "》。仅发送本周符合条件的定稿。",
            "status",
            source,
          );
        } else if (pinned) {
          result.actionId = actions.prepare(owner, {
            source,
            step: pinned.attachment ? "mail:attachment" : "mail:body",
            target: targetKey(account, row.target),
            object: `mail:${digest(JSON.stringify(pinned))}`,
            version: pinned.body.version,
            mandate: `mail:${source}`,
            revision: 1,
          });
          result.state = "ready";
        }
      }
    }
    return this.#record(owner, row);
  }

  #publish(owner: string, result: MailResult, reason?: string) {
    const { source, state, saved } = result;
    const note = {
      ready: "发送条件尚未满足，未提交。",
      saved: "",
      unavailable: "邮箱不可用，未发送。",
      accepted: "邮箱已受理，是否送达未知，是否已读也未知。",
      rejected: "邮箱未受理，未发送。",
      unknown: "提交结果未知，需核对回执。",
      cancelled: "已取消尚未提交的发送。",
    };
    if (!reason && !Object.hasOwn(note, state)) return;
    const text =
      (saved ? `已保存《${saved.title}》第 ${saved.version} 版。` : "") +
      (reason ?? note[state as keyof typeof note]);
    if (this.#s.timeline.get(owner, source)?.kind !== "deleted")
      this.#s.store.write(() => {
        const receipt = this.#s.timeline.publish(
          owner,
          `mail-result:${source}:${state}`,
          text,
          "status",
          source,
        );
        if (saved) linkOriginal(this.#s.store, owner, receipt.id, saved);
      });
  }

  #envelope(owner: string, row: Request) {
    const { source, actionId } = row.result;
    const input = this.#input(owner, source, "resolved");
    if (
      !input ||
      !actionId ||
      row.proof !== proof(input) ||
      !row.pinned ||
      !row.account ||
      verified(this.#options, owner, !!row.pinned.attachment) !== row.account
    )
      return;
    const { clarification, choices } = row;
    const directory = mailDirectory(this.#options, owner);
    let recipientInput = this.#instruction(input, row, directory);
    if (!recipientInput) return;
    if (clarification) {
      const reply = this.#confirmedReply(owner, row);
      if (!reply) return;
      if (!clarification.qualifier) {
        if (!row.recipient) return;
        recipientInput = recipientReply(reply, row.recipient);
      }
    }
    const resolution = select(
      directory,
      recipientInput,
      row.recipient,
      clarification?.qualifier && choices
        ? { choices, qualifier: clarification.qualifier }
        : undefined,
    );
    const step = this.#s.actions.get(owner, actionId);
    if (
      !("target" in resolution) ||
      targetKey(row.account, resolution.target) !== step.target ||
      step.object !== `mail:${digest(JSON.stringify(row.pinned))}` ||
      step.version !== row.pinned.body.version ||
      step.source !== source ||
      step.step !== (row.pinned.attachment ? "mail:attachment" : "mail:body")
    )
      return;
    const pinned = row.pinned;
    const attachment = pinned.attachment && attachmentAt(this.#s, input, pinned.attachment);
    if (attachment && JSON.stringify(attachment.proof) !== JSON.stringify(pinned.attachment))
      return;
    const body = readBody(
      this.#s,
      input,
      pinned.body,
      pinned.composed,
      !!row.result.saved,
      pinned.attachment,
    );
    if (
      digest(body) !== pinned.digest ||
      (pinned.length !== undefined && Buffer.byteLength(body) !== pinned.length)
    )
      return;
    return Object.freeze({
      id: actionId,
      account: row.account,
      to: resolution.target.to,
      body,
      ...(attachment ? { attachment: { ...attachment.proof, bytes: attachment.bytes } } : {}),
    });
  }

  async submit(owner: string, source: string): Promise<MailResult> {
    const { actions, store } = this.#s;
    if (store.db.isTransaction) throw Error("Submission requires a durable claim");
    const current = this.result(owner, source);
    if (!current) return held(source);
    if (
      current.state !== "ready" ||
      !current.actionId ||
      actions.pauseReason(owner, current.actionId)
    )
      return current;
    const row = this.#request(owner, current.source);
    if (!row) return held(source);
    // Recheck records prepared before the current source verifier. An unknown
    // condition cannot reach the callback or pass the envelope check below.
    const supported = !row.when || workflowCondition(row.when);
    if (row.when && supported) {
      let satisfied = false;
      try {
        satisfied = this.#options.satisfied?.(owner, row.when) === true;
      } catch {
        /* Still waiting. */
      }
      if (!satisfied) {
        this.#publish(owner, current);
        return current;
      }
    }
    let envelope: Readonly<MailEnvelope> | undefined;
    try {
      if (supported) envelope = this.#envelope(owner, row);
    } catch {
      /* Missing or corrupt originals fail closed. */
    }
    if (!envelope) {
      const step = actions.get(owner, current.actionId);
      actions.advance(owner, "mandate", step.mandate, step.revision + 1);
    } else {
      await this.#deliver(owner, envelope);
    }
    const result = this.result(owner, current.source) ?? held(source);
    if (result.state !== "ready") this.#publish(owner, result);
    return result;
  }

  #deliver(owner: string, envelope: Readonly<MailEnvelope>) {
    return this.#s.actions.submit(owner, envelope.id, (_step, signal) => {
      const deadline = AbortSignal.timeout(this.#options.timeoutMs ?? 30_000);
      return bounded(
        () => this.#options.send(envelope, AbortSignal.any([signal, deadline])),
        deadline,
      );
    });
  }

  async #lookup(owner: string, account: string, id: string) {
    const lookup = this.#options.lookup;
    if (!lookup || verified(this.#options, owner) !== account) return;
    await this.#s.actions.reconcile(owner, id, async (step) => {
      try {
        return await bounded(
          () => lookup(Object.freeze({ id: step.id, account })),
          AbortSignal.timeout(this.#options.timeoutMs ?? 30_000),
        );
      } catch {
        return { state: "unknown" };
      }
    });
  }

  async reconcile(owner: string, source: string): Promise<MailResult> {
    const result = this.result(owner, source);
    if (!result) return held(source);
    const row = this.#request(owner, result.source);
    if (!row?.account || result.state !== "unknown" || !result.actionId || !this.#options.lookup)
      return result;
    await this.#lookup(owner, row.account, result.actionId);
    const updated = this.result(owner, result.source) ?? result;
    this.#publish(owner, updated);
    return updated;
  }

  occurrences(owner: string, source: string): MailOccurrence[] {
    const schedule = this.#request(owner, source)?.weekly;
    return schedule ? occurrences(this.#s, owner, schedule) : [];
  }

  // A fresh exact revision may supersede an earlier ambiguous revision.
  // Never clear the old holds or allow the old slot to run in the meantime.
  #supersedesRevisions(input: Message | undefined, actionId: string) {
    if (!input?.replyTo || this.#s.actions.pauseReason(input.owner)) return false;
    const holds = this.#s.store.db
      .prepare(`SELECT h.seq,m.id FROM personal_action_holds h
      LEFT JOIN personal_messages m USING(owner,seq) WHERE h.owner=? AND h.id=?`)
      .all(input.owner, actionId);
    return (
      holds.length > 0 &&
      holds.every((h) => {
        if (!h.id || Number(h.seq) >= input.seq) return false;
        const held = this.#request(input.owner, String(h.id));
        const message = this.#input(input.owner, String(h.id), "resolved");
        return (
          !!message &&
          held?.revisionHold === true &&
          held.result.state === "held" &&
          held.proof === proof(message)
        );
      })
    );
  }

  #weeklyTarget(owner: string, row: Request, revision?: Message) {
    const {
      weekly,
      account,
      clarification,
      choices,
      result: { source, actionId },
    } = row;
    const input = this.#input(owner, source, "resolved");
    if (
      !input ||
      proof(input) !== row.proof ||
      !account ||
      !actionId ||
      !weekly ||
      this.#options.weekly?.timeZone(owner) !== weekly.zone ||
      verified(this.#options, owner) !== account
    )
      return;
    const replaced = weekly.rule.replace;
    if (
      replaced &&
      input.replyTo &&
      (!this.#input(owner, replaced, "resolved") ||
        (input.replyTo !== replaced &&
          this.#receipt(input, replaced, `assistant:mail-scheduled:${replaced}`) !== input.replyTo))
    )
      return;
    const guard = this.#s.actions.get(owner, actionId);
    if (
      guard.source !== source ||
      guard.step !== "mail:weekly" ||
      guard.object !== weeklyKey(weekly) ||
      guard.state !== "ready" ||
      guard.stopped ||
      (this.#s.actions.pauseReason(owner, actionId) &&
        !this.#supersedesRevisions(revision, actionId))
    )
      return;
    const reply = this.#confirmedReply(owner, row);
    if (clarification && !reply) return;
    const directory = mailDirectory(this.#options, owner);
    const instruction = this.#instruction(input, row, directory);
    if (!instruction) return;
    const selection = select(
      directory,
      reply && !clarification?.qualifier && row.recipient
        ? recipientReply(reply, row.recipient)
        : instruction,
      row.recipient,
      clarification?.qualifier && choices
        ? { choices, qualifier: clarification.qualifier }
        : undefined,
    );
    if (!("target" in selection) || targetKey(account, selection.target) !== guard.target) return;
    return { guard, account, to: selection.target.to };
  }

  /** Called by a trusted local clock. Never start a listener or a background timer here. */
  async tick(owner: string) {
    const { actions, store } = this.#s;
    if (store.db.isTransaction) throw Error("Clock requires a durable claim");
    if (actions.pauseReason(owner)) return;
    const steps = actions.list(owner);
    for (const step of steps) {
      if (actions.pauseReason(owner)) return;
      if (
        step.state === "unknown" &&
        (step.step === "mail:body" || step.step === "mail:attachment")
      )
        await this.reconcile(owner, step.source);
    }
    if (!this.#options.weekly) return;
    for (const guard of steps.filter((a) => a.step === "mail:weekly")) {
      const { source } = guard;
      const saved = this.#request(owner, source);
      if (!saved?.weekly || !saved.account || saved.result.actionId !== guard.id) continue;
      for (const e of this.occurrences(owner, source)) {
        if (!e.actionId || actions.pauseReason(owner)) continue;
        if (e.state === "ready") {
          // A prior tick ended between preparation and claim. Retire its unique object,
          // never the standing rule. A submitted or unknown step must go through lookup.
          const orphan = actions.get(owner, e.actionId);
          if (
            orphan.state !== "ready" ||
            orphan.source !== source ||
            orphan.mandate !== guard.mandate ||
            orphan.step !== e.step ||
            orphan.started !== null
          )
            continue;
          actions.advance(owner, "object", orphan.object, orphan.version + 1);
        } else if (e.state === "unknown") {
          await this.#lookup(owner, saved.account, e.actionId);
        } else continue;
        const updated = this.occurrences(owner, source).find((o) => o.actionId === e.actionId);
        if (updated && updated.state !== "unknown")
          publishOccurrence(this.#s, owner, source, updated);
      }
      if (guard.state !== "ready" || actions.pauseReason(owner, guard.id)) continue;
      try {
        const outcome = store.write(() => {
          const row = this.#request(owner, source);
          if (!row?.weekly || row.result.actionId !== guard.id) return;
          const schedule = row.weekly;
          const slot = due(schedule, row.created, store.now());
          if (!slot) return;
          if (
            occurrences(this.#s, owner, schedule).some((e) =>
              ["unknown", "submitting", "ready"].includes(e.state),
            )
          )
            return;
          const target = this.#weeklyTarget(owner, row);
          if (!target) throw Error("Weekly mandate no longer matches");
          const { entry, body } = prepareOccurrence(
            this.#s,
            this.#options,
            target.guard,
            schedule,
            slot,
          );
          schedule.entries.push(entry);
          this.#record(owner, row);
          if (!entry.actionId || !body) {
            publishOccurrence(this.#s, owner, source, entry);
            return;
          }
          return {
            envelope: Object.freeze({
              account: target.account,
              to: target.to,
              id: entry.actionId,
              body,
            }),
            row,
          };
        });
        if (!outcome) continue;
        const { row, envelope } = outcome;
        const current = this.#weeklyTarget(owner, row);
        if (!current || current.to !== envelope.to || current.account !== envelope.account) {
          actions.advance(owner, "mandate", guard.mandate, guard.revision + 1);
          continue;
        }
        await this.#deliver(owner, envelope);
        const updated = this.occurrences(owner, source).find((o) => o.actionId === envelope.id);
        if (updated) publishOccurrence(this.#s, owner, source, updated);
      } catch {
        // A broken local snapshot disables only this rule. A durable claim still forbids resending.
        if (!store.db.isOpen) return;
        actions.advance(owner, "mandate", guard.mandate, guard.revision + 1);
        if (this.#s.timeline.get(owner, source)?.kind !== "deleted")
          this.#s.timeline.publish(
            owner,
            `mail-rule-held:${source}`,
            "无法核对定稿或邮箱，已停用这项周期发送。请核对历史回执。",
            "status",
            source,
          );
      }
    }
  }
}
