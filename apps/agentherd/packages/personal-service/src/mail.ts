import { installMailHoldOrder } from "./actions.ts";
import { bounded } from "./bounded.ts";
import { type MailService, type PinnedBody, pin, readBody } from "./mail-body.ts";
import {
  type Choice,
  checkDecision,
  defersMail,
  type MailDecision,
  type MailEnvelope,
  type MailOptions,
  type MailResult,
  type MailTurn,
  mailContinuation,
  plain,
  type Recipient,
  type Selection,
  select,
  type Target,
  verified,
} from "./mail-policy.ts";
import { linkOriginal, originalsAt } from "./originals.ts";
import { digest } from "./store.ts";
import type { Message } from "./types.ts";

export type {
  MailAccount,
  MailBody,
  MailContact,
  MailDecision,
  MailEnvelope,
  MailIntent,
  MailOptions,
  MailResult,
  MailTurn,
  Recipient,
} from "./mail-policy.ts";

interface Request {
  result: MailResult;
  proof: string;
  created: number;
  pinned?: PinnedBody;
  recipient?: Recipient;
  account?: string;
  choices?: Choice[];
  clarification?: { id: string; proof: string; qualifier: string };
  target?: Target;
  when?: string;
}

const proof = (input: Message) =>
  digest(JSON.stringify([input.id, input.seq, input.text, input.version, input.replyTo]));
const targetKey = (account: string, target: Target) =>
  digest(JSON.stringify([account, target.contact, target.to]));
const held = (source: string): MailResult => ({ source, state: "held" });
const clarificationWindow = 15 * 60_000;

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
    return { ...result, state, stopped, receipt };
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

  #previous(input: Message) {
    const { store } = this.#s;
    const old = store.db
      .prepare(`SELECT m.id FROM personal_messages m JOIN personal_inbox i USING(owner,seq)
      WHERE m.owner=? AND m.seq<? ORDER BY m.seq DESC LIMIT 1`)
      .get(input.owner, input.seq);
    if (!old) return;
    const original = this.#input(input.owner, String(old.id), "resolved");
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

  async handle(owner: string, source: string, signal?: AbortSignal): Promise<MailResult> {
    const prior = this.result(owner, source);
    if (prior) return prior;
    const { store, timeline, actions, inbox } = this.#s;
    const input = this.#input(owner, source, "pending");
    if (!input || store.binding(owner)?.recovering) return held(source);
    const previous = this.#previous(input);
    const pending = actions
      .list(owner)
      .filter((a) => a.state === "ready" && a.step === "mail:body")
      .map((a) => a.source);
    const timeout = AbortSignal.timeout(30_000);
    const guard = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let result: MailResult;
    try {
      const named = originalsAt(store, input, {
        kind: "document",
        named: true,
        referencedCopy: true,
      });
      const candidates = named.length
        ? named
        : originalsAt(store, input, { kind: "document", referencedCopy: true });
      const decision = await interpret(this.#options, {
        input: Object.freeze({ ...input }),
        history: timeline.recent(owner, input.seq),
        reference: input.replyTo ? timeline.get(owner, input.replyTo) : undefined,
        signal: guard,
        pending,
        documentsOmitted: candidates.length > 8,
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
          const rows = originalsAt(store, input, { kind: "document", title, version });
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
    const { store, timeline } = this.#s;
    const rows = store.db
      .prepare(`SELECT a.source,h.seq,m.kind,m.text,p.position FROM personal_actions a
        LEFT JOIN personal_action_holds h USING(owner,id)
        LEFT JOIN personal_mail_hold_order p ON p.owner=h.owner AND p.id=h.id AND p.seq=h.seq
        LEFT JOIN personal_messages m ON m.owner=h.owner AND m.seq=h.seq
        WHERE a.owner=? AND a.step='mail:body' AND a.state='ready' AND a.seq<?`)
      .all(owner, input.seq);
    const deferred = rows.filter(
      (r) =>
        r.seq !== null && (r.position !== null || r.kind !== "chat" || defersMail(String(r.text))),
    );
    if (!deferred.length) return;
    const instruction = mailContinuation(input.text);
    if (!instruction) throw Error("Missing direct continuation");
    if (replyTo && replyTo !== request) {
      const receipt = timeline.get(owner, replyTo);
      if (
        receipt?.kind !== "status" ||
        receipt.role !== "assistant" ||
        receipt.source !== "service" ||
        receipt.replyTo !== request ||
        timeline.findEvent(owner, `assistant:mail-result:${request}:ready`)?.id !== replyTo ||
        store.db
          .prepare(
            `SELECT 1 FROM personal_messages WHERE owner=? AND replyTo=? AND kind='correction'`,
          )
          .get(owner, replyTo)
      )
        throw Error("Unrelated mail reference");
    }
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
  }

  #apply(input: Message, d: MailDecision): MailResult {
    const { owner, id: source } = input;
    const { inbox, timeline, store, actions } = this.#s;
    const row: Request = { result: held(source), proof: proof(input), created: store.now() };
    if (d.op === "uncertain") throw Error("Unknown meaning");
    if (d.op === "stop") {
      inbox.resolve(owner, input.seq, "stop");
      const submitted = actions.list(owner).filter((a) => a.stopped && a.step === "mail:body");
      const note = submitted.some((a) => a.state === "accepted")
        ? "此前有邮件已受理，无法撤回，是否送达未知。"
        : submitted.some((a) => a.state === "submitting" || a.state === "unknown")
          ? "此前有邮件已提交，结果待核对。"
          : "";
      timeline.publish(owner, `mail-stop:${source}`, `已停止后续操作。${note}`, "status", source);
      row.result.state = "stopped";
      return this.#record(owner, row);
    }
    if (d.op === "resume") this.#checkContinuation(input, d.request);
    const note = actions.assess(
      owner,
      input.seq,
      d.pending,
      d.op === "resume" ? d.request : undefined,
    );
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
    if (d.op === "resume" || d.op === "clarify") {
      const original = this.#input(owner, d.request, "resolved");
      const pending = original && this.#request(owner, original.id);
      if (!pending || pending.proof !== proof(original)) throw Error("No active mail request");
      let result: MailResult;
      if (d.op === "resume") {
        const ready = this.result(owner, d.request);
        if (ready?.state !== "ready") throw Error("No pending step");
        result = ready;
      } else {
        if (this.#previous(input)?.original.id !== d.request || !pending.choices?.length)
          throw Error("No current clarification");
        const choice = select(this.#options, original, pending.recipient, {
          choices: pending.choices,
          qualifier: d.qualifier,
        });
        if (!("target" in choice)) throw Error("Unverified clarification");
        pending.clarification = { id: input.id, proof: proof(input), qualifier: d.qualifier };
        result = this.#prepare(original, pending, choice);
      }
      store.db
        .prepare("INSERT INTO personal_mail_links VALUES(?,?,?)")
        .run(owner, source, d.request);
      return result;
    }
    if (d.op !== "save" && d.op !== "send" && d.op !== "compose-send")
      throw Error("Unsupported request");
    const body = d.op === "compose-send" ? this.#compose(input, d.draft) : d.body;
    const { pinned, saved } = pin(
      this.#s,
      input,
      body,
      d.op === "save" ? d.title : d.saveAs,
      d.op === "compose-send",
      d.op === "save",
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
    return this.#prepare(input, row, select(this.#options, input, d.recipient));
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

  #prepare(input: Message, row: Request, selection: Selection) {
    const { owner, id: source } = input;
    const { actions, timeline } = this.#s;
    const { result, pinned } = row;
    if (!pinned) throw Error("Missing body");
    if ("unavailable" in selection) {
      result.state = "unavailable";
      this.#publish(owner, result);
    } else if ("choices" in selection) {
      result.state = "needs-recipient";
      row.choices = selection.choices;
      const list = selection.choices.map((c) => c.qualifier).join("、");
      const question = list
        ? `你指的是教哪门课的那位（${list}）？`
        : "未找到可信的收件人。请重新说明要发送的内容和收件人姓名或完整邮箱。";
      timeline.publish(
        owner,
        `mail-recipient:${source}`,
        (result.saved ? "已保存。" : "") + question,
        "status",
        source,
      );
    } else {
      const account = verified(this.#options, owner);
      if (!account) {
        result.state = "unavailable";
        this.#publish(owner, result);
      } else {
        row.account = account;
        row.target = selection.target;
        result.actionId = actions.prepare(owner, {
          source,
          step: "mail:body",
          target: targetKey(account, row.target),
          object: `mail:${digest(JSON.stringify(pinned))}`,
          version: pinned.body.version,
          mandate: `mail:${source}`,
          revision: 1,
        });
        result.state = "ready";
      }
    }
    return this.#record(owner, row);
  }

  #publish(owner: string, result: MailResult) {
    const { source, state, saved } = result;
    const note = {
      ready: "发送条件尚未满足，未提交。",
      saved: "",
      unavailable: "邮箱不可用，未发送。",
      accepted: "邮箱已受理，是否送达未知。",
      rejected: "邮箱未受理，未发送。",
      unknown: "提交结果未知，需核对回执。",
      cancelled: "已取消尚未提交的发送。",
    };
    if (!Object.hasOwn(note, state)) return;
    const text =
      (saved ? `已保存《${saved.title}》第 ${saved.version} 版。` : "") +
      note[state as keyof typeof note];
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
      verified(this.#options, owner) !== row.account
    )
      return;
    const { clarification, choices } = row;
    if (clarification) {
      const reply = this.#input(owner, clarification.id, "resolved");
      if (!reply || clarification.proof !== proof(reply)) return;
    }
    const resolution = select(
      this.#options,
      input,
      row.recipient,
      clarification && choices ? { choices, qualifier: clarification.qualifier } : undefined,
    );
    const step = this.#s.actions.get(owner, actionId);
    if (
      !("target" in resolution) ||
      targetKey(row.account, resolution.target) !== step.target ||
      step.object !== `mail:${digest(JSON.stringify(row.pinned))}` ||
      step.version !== row.pinned.body.version ||
      step.source !== source ||
      step.step !== "mail:body"
    )
      return;
    const body = readBody(this.#s, input, row.pinned.body, row.pinned.composed);
    if (digest(body) !== row.pinned.digest) return;
    return Object.freeze({ id: actionId, account: row.account, to: resolution.target.to, body });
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
    if (row.when) {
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
      envelope = this.#envelope(owner, row);
    } catch {
      /* Missing or corrupt originals fail closed. */
    }
    if (!envelope) {
      const step = actions.get(owner, current.actionId);
      actions.advance(owner, "mandate", step.mandate, step.revision + 1);
    } else {
      const exact = envelope;
      await actions.submit(owner, current.actionId, (_step, signal) => {
        const deadline = AbortSignal.timeout(this.#options.timeoutMs ?? 30_000);
        return bounded(
          () => this.#options.send(exact, AbortSignal.any([signal, deadline])),
          deadline,
        );
      });
    }
    const result = this.result(owner, current.source) ?? held(source);
    if (result.state !== "ready") this.#publish(owner, result);
    return result;
  }

  async reconcile(owner: string, source: string): Promise<MailResult> {
    const result = this.result(owner, source);
    if (!result) return held(source);
    const lookup = this.#options.lookup;
    if (result.state !== "unknown" || !result.actionId || !lookup) return result;
    const account = this.#request(owner, result.source)?.account;
    if (!account || account !== verified(this.#options, owner)) return result;
    await this.#s.actions.reconcile(owner, result.actionId, async (step) => {
      try {
        return await bounded(
          () => lookup(Object.freeze({ id: step.id, account })),
          AbortSignal.timeout(this.#options.timeoutMs ?? 30_000),
        );
      } catch {
        return { state: "unknown" };
      }
    });
    const updated = this.result(owner, result.source) ?? result;
    this.#publish(owner, updated);
    return updated;
  }
}
