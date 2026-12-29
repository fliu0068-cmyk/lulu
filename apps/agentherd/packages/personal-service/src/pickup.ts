import type { Actions, Outcome } from "./actions.ts";
import type { Artifact, ArtifactStore } from "./artifacts.ts";
import { bounded } from "./bounded.ts";
import { type Account, matches } from "./inbox.ts";
import { linkOriginal, originalsAt } from "./originals.ts";
import { digest, key, type PersonalStore } from "./store.ts";
import type { Timeline } from "./timeline.ts";
import type { Message } from "./types.ts";

export interface PickupRequest {
  source: string;
  text: string;
  title?: string;
  version?: number;
  date?: string;
  confirmation?: "seen" | "opened";
}
type Route = {
  available: () => boolean;
  send: (step: string, original: Readonly<Artifact>, signal: AbortSignal) => Promise<Outcome>;
};
type Dependencies = {
  store: PersonalStore;
  timeline: Timeline;
  artifacts: ArtifactStore;
  actions: Actions;
};
const identity = ({ owner, bot, sender, generation }: Account) =>
  digest(JSON.stringify([owner, bot, sender, generation]));
const originalKey = (original: Artifact) =>
  digest(JSON.stringify([original.artifactId, original.version, original.digest, original.length]));
const step = "pickup:original";

/** A one-time return of an intact original to its owner's current phone binding. */
export class OwnerPickups {
  readonly #s: Dependencies;
  constructor(service: Dependencies) {
    this.#s = service;
    service.store.db.exec(`CREATE TABLE IF NOT EXISTS personal_pickups(
      owner TEXT NOT NULL,id TEXT NOT NULL,artifact TEXT NOT NULL,version INTEGER NOT NULL,expires INTEGER NOT NULL,
      PRIMARY KEY(owner,id),FOREIGN KEY(owner,id) REFERENCES personal_actions(owner,id))`);
  }

  prepare(input: Message, request: PickupRequest) {
    const { store, actions, timeline, artifacts } = this.#s;
    const { owner, id: source } = input;
    const binding = store.binding(owner);
    if (
      !binding ||
      binding.blocked ||
      binding.recovering ||
      input.source !== "weixin" ||
      request.source !== source ||
      request.text !== input.text ||
      (request.version !== undefined &&
        (!Number.isSafeInteger(request.version) || request.version < 1)) ||
      (!input.replyTo && request.version === undefined) ||
      (request.date !== undefined && !input.text.includes(request.date)) ||
      (request.title !== undefined && !input.text.includes(key(request.title))) ||
      (!input.replyTo && !request.title) ||
      /[“”「」‘’"'«»`]|(?:^|\n)\s*>|https?:\/\//iu.test(input.text)
    )
      throw Error("Unverified original request");
    const row = store.db
      .prepare(`SELECT i.generation,i.originalRef,m.fingerprint FROM personal_inbox i
      JOIN personal_messages m USING(owner,seq) WHERE i.owner=? AND i.seq=? AND m.id=? AND m.kind='chat'
      AND i.status='resolved' AND i.actionable=1`)
      .get(owner, input.seq, source);
    if (
      !row ||
      row.generation !== binding.generation ||
      row.fingerprint !==
        digest(JSON.stringify([input.text, input.replyTo, row.originalRef, false]))
    )
      throw Error("Unverified owner request");
    if (request.confirmation) return this.#confirm(input, request.confirmation, binding);
    const matches = originalsAt(store, input, {
      title: request.title,
      version: request.version,
      date: request.date,
      includeConflicts: true,
    });
    if (matches.length !== 1 || (matches[0].conflict && !input.replyTo)) {
      timeline.publish(
        owner,
        `original-missing:${source}`,
        matches.length
          ? "有多份同名资料，请引用要取的那一份。"
          : "没找到能核对的原件，请检查标题和版本。",
        "status",
        source,
      );
      return;
    }
    const original = artifacts.read(owner, matches[0].artifactId, matches[0].version);
    if (!original) throw Error("No original");
    const allowed = {
      document: /\.(?:txt|md)$/iu,
      html: /\.html?$/iu,
      attachment: /\.(?:pdf|docx|pptx|xlsx|txt|md|png|jpe?g|csv|bin)$/iu,
    };
    const { title, kind } = original;
    if (
      original.length > 8 * 1024 * 1024 ||
      title.trim() !== title ||
      Buffer.byteLength(title) > 200 ||
      /[\p{Cc}\p{Cf}<>:"/\\|?*]|^\.|\.$/u.test(title) ||
      (title.includes(".") && !allowed[kind].test(title))
    ) {
      timeline.publish(
        owner,
        `original-unsupported:${source}`,
        "此原件的名称、格式或大小不支持微信取件。可以在电脑的“我的原件”中另存。",
        "status",
        source,
      );
      return;
    }
    const id = actions.prepare(owner, {
      source,
      step,
      target: identity(binding),
      object: originalKey(original),
      version: original.version,
      mandate: `pickup:${source}`,
      revision: 1,
    });
    store.db
      .prepare("INSERT OR IGNORE INTO personal_pickups VALUES(?,?,?,?,?)")
      .run(owner, id, original.artifactId, original.version, store.now() + 15 * 60_000);
    const receipt = timeline.publish(
      owner,
      `original-ready:${source}`,
      `已找到《${original.title}》第 ${original.version} 版，等待提交到本人微信。取件请求 15 分钟内有效。`,
      "status",
      source,
    );
    linkOriginal(store, owner, receipt.id, original);
    return id;
  }

  status(owner: string, id: string) {
    const { store, actions, timeline } = this.#s;
    const row = store.db
      .prepare(`SELECT p.artifact,p.version,json_extract(v.meta,'$.digest') AS digest,
        json_extract(v.meta,'$.length') AS length FROM personal_pickups p
        LEFT JOIN pa_versions v USING(owner,artifact,version) WHERE p.owner=? AND p.id=?`)
      .get(owner, id);
    if (!row) return;
    const action = actions.get(owner, id);
    const evidence = (kind: string) => {
      const receipt = timeline.findEvent(owner, `assistant:pickup-${kind}:${id}`);
      const reply = receipt && timeline.get(owner, receipt.id);
      const source = reply?.replyTo && timeline.get(owner, reply.replyTo);
      return !!source && reply?.kind === "status" && source.kind === "chat";
    };
    const opened = evidence("opened");
    return {
      state: action.state,
      digest: row.digest,
      length: row.length,
      artifactId: String(row.artifact),
      version: Number(row.version),
      seen: opened || evidence("seen"),
      opened,
    };
  }

  #confirm(input: Message, kind: "seen" | "opened", binding: Account) {
    const { actions, timeline } = this.#s;
    const { owner, replyTo } = input;
    const phrase = kind === "seen" ? "我看到了原件" : "我已打开原件";
    const action = actions
      .list(owner)
      .find(
        (a) =>
          a.step === step &&
          a.state === "accepted" &&
          a.target === identity(binding) &&
          timeline.findEvent(owner, `assistant:original-result:${a.id}`)?.id === replyTo,
      );
    if (
      !replyTo ||
      !action ||
      input.text.replace(/[。！!]$/u, "") !== phrase ||
      timeline.get(owner, replyTo)?.kind !== "status"
    )
      throw Error("Unverified pickup confirmation");
    const status = this.status(owner, action.id);
    if (!status || status[kind]) return;
    timeline.publish(
      owner,
      `pickup-${kind}:${action.id}`,
      `已记录你确认${kind === "seen" ? "看到了" : "打开了"}第 ${status.version} 版原件。`,
      "status",
      input.id,
    );
  }

  /** Recheck after asynchronous upload and before releasing the final file envelope. */
  current(account: Account, id: string, item: Readonly<Artifact>) {
    const { actions, store, artifacts, timeline } = this.#s;
    const { owner } = account;
    const binding = store.binding(owner);
    const action = actions.get(owner, id);
    const source = timeline.get(owner, action.source);
    const row = store.db
      .prepare("SELECT * FROM personal_pickups WHERE owner=? AND id=?")
      .get(owner, id);
    if (
      !row ||
      !source ||
      !binding ||
      !matches(binding, account) ||
      binding.blocked ||
      binding.recovering ||
      action.state !== "submitting" ||
      action.stopped ||
      action.target !== identity(binding) ||
      actions.pauseReason(owner, id) ||
      store.now() >= Number(row.expires) ||
      row.artifact !== item.artifactId ||
      row.version !== item.version ||
      action.object !== originalKey(item) ||
      originalsAt(store, source, {
        artifactId: item.artifactId,
        version: item.version,
        includeConflicts: true,
      }).length !== 1
    )
      return false;
    const fresh = artifacts.read(owner, item.artifactId, item.version);
    return (
      !!fresh &&
      fresh.title === item.title &&
      fresh.kind === item.kind &&
      originalKey(fresh) === action.object &&
      Buffer.from(fresh.bytes).equals(item.bytes)
    );
  }

  async flush(account: Account, route: Route) {
    const { actions, store, artifacts, timeline } = this.#s;
    const { owner } = account;
    let calls = 0;
    for (const a of actions.list(owner)) {
      if (a.step !== step || a.state !== "ready") continue;
      const binding = store.binding(owner);
      if (!binding || !matches(binding, account) || binding.blocked || actions.pauseReason(owner))
        break;
      const row = store.db
        .prepare("SELECT * FROM personal_pickups WHERE owner=? AND id=?")
        .get(owner, a.id);
      const source = timeline.get(owner, a.source);
      let original: Artifact | undefined;
      try {
        if (
          row &&
          source &&
          a.target === identity(binding) &&
          store.now() < Number(row.expires) &&
          a.version === row.version &&
          originalsAt(store, source, {
            artifactId: String(row.artifact),
            version: a.version,
            includeConflicts: true,
          }).length === 1
        )
          original = artifacts.read(owner, String(row.artifact), a.version);
      } catch {
        /* Missing or changed data invalidates this operation. */
      }
      if (!original || a.object !== originalKey(original)) {
        actions.advance(owner, "mandate", a.mandate, a.revision + 1);
        if (source && source.kind !== "deleted")
          timeline.publish(
            owner,
            `original-expired:${a.id}`,
            "取件请求已过期或原件已不可用，未发送。",
            "status",
            a.source,
          );
        continue;
      }
      if (!route.available()) break;
      const frozen = Object.freeze(original);
      const result = await actions.submit(owner, a.id, (_claim, signal) => {
        calls++;
        const timeout = AbortSignal.timeout(30_000);
        return bounded(() => route.send(a.id, frozen, AbortSignal.any([signal, timeout])), timeout);
      });
      const text =
        result.state === "accepted"
          ? `微信已受理《${frozen.title}》第 ${frozen.version} 版原件，是否已打开未知。可引用此消息回复“我看到了原件”或“我已打开原件”。`
          : result.state === "unknown"
            ? "原件提交结果未知，未自动重发。"
            : result.state === "rejected"
              ? "微信未受理原件。"
              : undefined;
      if (
        text &&
        matches(store.binding(owner), account) &&
        timeline.get(owner, a.source)?.kind !== "deleted"
      ) {
        store.write(() => {
          const receipt = timeline.publish(
            owner,
            `original-result:${a.id}`,
            text,
            "status",
            a.source,
          );
          linkOriginal(store, owner, receipt.id, frozen);
        });
      }
    }
    return calls;
  }
}
