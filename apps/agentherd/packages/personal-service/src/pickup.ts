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
  version: number;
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
      !Number.isSafeInteger(request.version) ||
      request.version < 1 ||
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
    const matches = originalsAt(store, input, { title: request.title, version: request.version });
    if (matches.length !== 1) {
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
    const original = artifacts.read(owner, matches[0].artifactId, request.version);
    if (!original) throw Error("No original");
    const id = actions.prepare(owner, {
      source,
      step,
      target: identity(binding),
      object: originalKey(original),
      version: original.version,
      mandate: "pickup:" + source,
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
          originalsAt(store, source, { artifactId: String(row.artifact), version: a.version })
            .length === 1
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
          ? "微信已受理原件，是否已打开未知。"
          : result.state === "unknown"
            ? "原件提交结果未知，未自动重发。"
            : result.state === "rejected"
              ? "微信未受理原件。"
              : undefined;
      if (text && timeline.get(owner, a.source)?.kind !== "deleted") {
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
