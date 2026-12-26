// A separate, profile-scoped transcript. Never feed an external excerpt, a
// finding or its replies into the Herder, an approval or an owner memory.
import { randomBytes } from "node:crypto";
import type { DiscoveryItem, PetLine } from "./api.ts";
import type { DiscoveryPost, DiscoveryRef, DiscoveryStore } from "./discovery-store.ts";

export interface DiscoveryReceipt {
  status: "accepted" | "unavailable" | "unknown";
  serverId?: string;
}
export type DiscoverySend = (text: string, current: () => boolean) => Promise<DiscoveryReceipt>;
export interface ConversationOptions {
  show: (line: PetLine) => void;
  send?: DiscoverySend;
  busy: () => boolean;
  latest: () => string | undefined;
  demoTurn?: () => number;
  safe: (text: string) => boolean;
  changed: () => void;
  live: () => boolean;
  quiet: () => boolean;
  valid: (item: DiscoveryItem, delivering: boolean) => boolean;
  act: (item: DiscoveryItem, action: "stop" | "resolve" | "correct", correction?: string) => void;
}

const codePattern = /^发现\s*[#＃]?([0-9a-f]{8})(?:[\s，,：:]+|$)/iu;
export const isDiscoveryReference = (text: string) => codePattern.test(text.trim());
const done =
  /^(?:我)?(?:(?:已经|已)(?:解决|处理|完成|提交|投递|投过|交过|做完|搞定)(?:好了|过了|了)?|(?:解决|处理|完成|提交|投递|投过|交过|做完|搞定)(?:好了|过了|了)|投过|交过|搞定)$/u;
const stop =
  /^(?:(?:这家(?:公司)?|这个来源|这个方向|这门课|这条|这个|它)(?:我)?(?:不用|别|不要|不再)(?:再)?(?:看|跟|查|关注|提醒|推送)(?:我)?了?|(?:暂停|停止)(?:这个)?(?:来源|提醒|关注)|别再提醒我了)$/u;
const question =
  /^(?:我?还差什么|我还缺什么|还缺哪些材料|我需要做什么|和我有什么关系|为什么(?:告诉我|提醒我|推荐这个)|哪里变了|有什么变化|改了什么|什么时候截止|截止时间(?:呢|是什么)?|原文(?:呢|在哪儿?)?|出处呢|有什么要求|需要什么材料|具体说说|展开说说|怎么回事|这条呢|还有什么不确定的)$/u;
const correction = /^(?:纠正(?:一下)?|更正(?:一下)?)[：:,，\s]+(.+)$/u;
const last = (s: string) => s.trim().replace(/[！!。.?？]+$/u, "");
const title = (i: DiscoveryItem) => i.opportunity?.title ?? i.academic?.title ?? i.source;
const source = (i: DiscoveryItem) => i.url || "设置 → 主动发现 → 课业与导师通知 → " + title(i);
const label = (ref: DiscoveryRef) => "发现 " + ref.code;
const matches = (r: DiscoveryRef, i: DiscoveryItem) =>
  r.id === i.id && r.version === i.version && i.messageId === r.code;
function describe(i: DiscoveryItem, ref: DiscoveryRef) {
  return [
    label(ref) + " · " + title(i),
    "原文摘录「" + i.fact + "」",
    "与你的关系：" + i.reason,
    "待确认：" + i.unknown,
    "出处：" + source(i),
  ].join("\n");
}
function answer(i: DiscoveryItem, words: string) {
  const a = i.academic,
    job = i.opportunity?.kind === "job" ? i.opportunity : undefined;
  if (/原文|出处|链接/u.test(words))
    return i.source + " · " + source(i) + "\n原文摘录「" + i.fact + "」";
  if (/时间|截止|哪天|几点/u.test(words))
    return (
      (a?.timing ?? job?.deadline ?? "现有原文片段没有可确认的时间。") + "\n出处：" + source(i)
    );
  if (/为什么|关系|推荐/u.test(words)) return i.reason + "\n待确认：" + i.unknown;
  return [
    a?.previous && "此前「" + a.previous + "」",
    "这次「" + i.fact + "」",
    a?.material && "你提供的材料「" + a.material + "」",
    a?.audience && "适用对象「" + a.audience + "」",
    job?.requirement && "条件「" + job.requirement + "」",
    job?.location && "地点：" + job.location,
    i.reason,
    "待确认：" + i.unknown,
  ]
    .filter(Boolean)
    .join("\n");
}

export class DiscoveryConversation {
  private readonly journal: DiscoveryStore;
  private readonly opts: ConversationOptions;
  private generation = 0;
  private interrupted?: number;

  /** Local pet commands can finish without writing a Herder turn. */
  otherPetInput() {
    if (!this.opts.demoTurn) return;
    this.interrupted = this.posts.at(-1)?.seq;
    this.invalidate();
  }

  invalidate() {
    this.generation++;
  }
  constructor(journal: DiscoveryStore, opts: ConversationOptions) {
    this.journal = journal;
    this.opts = opts;
  }
  private get posts() {
    return this.journal.state.posts ?? [];
  }
  /** The immediately preceding material version may differ after an edit is reverted. */
  priorInvitation(id: string, version: string) {
    if (!this.opts.demoTurn) return null;
    const post = this.posts.findLast(
      (p) =>
        p.invitationTurn !== undefined &&
        p.refs.length === 1 &&
        p.refs[0].id === id &&
        p.refs[0].version === version,
    );
    return post?.refs[0].code ?? null;
  }

  history(): PetLine[] {
    if (!this.opts.live()) return [];
    return this.posts.map(({ seq, at, kind, text, refs }) => ({
      id: -seq,
      at,
      kind,
      text,
      discoveryCodes: refs
        .filter((ref) => {
          const item = this.journal.item(ref.id);
          return (
            this.active() &&
            item &&
            matches(ref, item) &&
            !item.resolved &&
            !this.journal.paused(item.topic)
          );
        })
        .slice(0, 6)
        .map((ref) => ref.code),
    }));
  }
  active() {
    const s = this.journal.state;
    return this.opts.live() && s.enabled && s.conversation === true;
  }
  private append(
    refs: DiscoveryRef[],
    text: string,
    owner?: string,
    items?: DiscoveryItem[],
    invitationTurn?: number,
  ) {
    const at = new Date().toISOString();
    let seq = this.journal.state.sequence ?? 0;
    const posts = this.posts.slice();
    if (owner) posts.push({ seq: ++seq, at, kind: "owner", text: owner, refs });
    const post: DiscoveryPost = {
      seq: ++seq,
      at,
      kind: "say",
      text,
      refs,
      ...(invitationTurn !== undefined ? { invitationTurn } : {}),
    };
    posts.push(post);
    // Commit the association and transcript before notifying either surface.
    this.journal.save({ sequence: seq, posts: posts.slice(-128), ...(items ? { items } : {}) });
    this.opts.show({ id: -seq, at, kind: "say", text, discoveryCodes: refs.map((r) => r.code) });
    this.opts.changed();
    return post;
  }

  // Capture activity before any asynchronous planning or reading. A toggle,
  // a new turn or a discovery reply retires this one chance to interrupt.
  invitationWindow() {
    const { demoTurn, latest } = this.opts;
    if (!demoTurn || !this.active() || this.opts.quiet() || this.opts.busy()) return;
    const generation = this.generation;
    const turn = demoTurn(),
      at = latest(),
      sequence = this.journal.state.sequence;
    return () =>
      generation === this.generation &&
      demoTurn() === turn &&
      latest() === at &&
      this.journal.state.sequence === sequence;
  }

  publish(candidates: DiscoveryItem[], mode: "now" | "digest" | { invitation: string } = "now") {
    if (!this.active() || this.opts.quiet() || this.opts.busy()) return;
    const invite = typeof mode === "object";
    if (
      invite &&
      (!this.opts.demoTurn ||
        this.opts.send ||
        this.journal.state.weixin ||
        candidates.length !== 1 ||
        candidates[0].opportunity?.kind !== "job")
    )
      return;
    const rows = candidates.filter(
      (i) =>
        !i.messageId &&
        this.opts.valid(i, true) &&
        i.decision === (mode === "now" ? "now" : "digest"),
    );
    if (!rows.length) return;
    const refs = rows.map(({ id, version }) => ({
      id,
      version,
      code: randomBytes(4).toString("hex"),
    }));
    const text = invite
      ? mode.invitation
      : (mode === "digest" ? "发现摘要 · " + rows.length + " 条\n" : "") +
        rows.map((row, index) => describe(row, refs[index])).join("\n\n") +
        "\n可以问「我还差什么」，也可以回复「发现 " +
        refs[0].code +
        " 已解决」。";
    const paired = this.journal.state.weixin === true && !!this.opts.send;
    const items = this.journal.state.items.map((i) => {
      const index = rows.indexOf(i);
      return index < 0
        ? i
        : {
            ...i,
            messageId: refs[index].code,
            delivery: paired ? ("unknown" as const) : undefined,
          };
    });
    const post = this.append(
      refs,
      text,
      undefined,
      items,
      invite ? this.opts.demoTurn?.() : undefined,
    );
    if (paired) this.forward(post, true);
    return true;
  }

  private forward(post: DiscoveryPost, proactive: boolean, evidence = false) {
    const generation = this.generation;
    const send = this.opts.send;
    const current = () =>
      generation === this.generation &&
      this.active() &&
      this.journal.state.weixin === true &&
      this.posts.some((p) => p.seq === post.seq) &&
      (!proactive || (!this.opts.quiet() && !this.opts.busy())) &&
      (!(proactive || evidence) ||
        post.refs.every((ref) => {
          const i = this.journal.item(ref.id);
          return i && matches(ref, i) && this.opts.valid(i, proactive);
        }));
    if (!send || !current()) return;
    // Phone notices never include private excerpts, titles, links or model text.
    const text = proactive
      ? "噜噜 · " +
        (post.refs.length > 1 ? "发现摘要" : "新发现") +
        "\n" +
        post.refs.map(label).join("\n") +
        "\n请在桌宠查看原文和与你的关系。可引用这条消息追问，或回复「发现 " +
        post.refs[0].code +
        " 已解决」。"
      : post.text;
    void send(text, current)
      .then((receipt) => {
        if (!this.opts.live() || !this.posts.some((p) => p.seq === post.seq)) return;
        const posts = this.posts.map((p) =>
          p.seq === post.seq && receipt.status === "accepted" && receipt.serverId
            ? { ...p, serverId: receipt.serverId }
            : p,
        );
        this.journal.save({
          posts,
          ...(proactive
            ? {
                items: this.journal.state.items.map((i) =>
                  post.refs.some((ref) => matches(ref, i)) ? { ...i, delivery: receipt.status } : i,
                ),
              }
            : {}),
        });
        this.opts.changed();
      })
      .catch(() => {
        /* Unknown delivery is durable. Never replay an uncertain send. */
      });
  }

  /** Return false only for unrelated input. A quoted finding cannot select a task. */
  reply(input: string, phone = false, quoted?: string, fresh = true): boolean {
    if (!this.opts.live()) return false;
    const msg = input.trim();
    const target = quoted ? this.posts.find((p) => p.serverId === quoted) : undefined;
    if (quoted && !target) return false;
    const explicit = codePattern.exec(msg);
    const words = last(msg.slice(explicit?.[0].length ?? 0));
    const fix = correction.exec(words)?.[1]?.trim();
    const direct = !!target || !!explicit;
    const s = this.journal.state;
    if (!this.active() || (phone && (s.weixin !== true || !fresh))) return direct;
    const recent = this.posts.at(-1);
    const whichJob =
      !direct &&
      !phone &&
      words === "哪个岗位" &&
      !!this.opts.demoTurn &&
      recent?.kind === "say" &&
      recent.seq !== this.interrupted &&
      recent.invitationTurn !== undefined;
    if (!direct) {
      if (!whichJob && !question.test(words) && !stop.test(words) && !done.test(words) && !fix)
        return false;
      if (
        !recent ||
        Date.now() - Date.parse(recent.at) > 86400000 ||
        this.opts.busy() ||
        (this.opts.latest() ?? "") > recent.at
      )
        return false;
    }
    const respond = (refs: DiscoveryRef[], text: string, owner?: string, evidence = false) => {
      const post = this.append(refs, text, owner);
      if (phone) this.forward(post, false, evidence);
      return true;
    };
    if (whichJob) {
      const ref = recent.refs.length === 1 ? recent.refs[0] : undefined;
      const item = ref && this.journal.item(ref.id);
      const job = item?.opportunity;
      if (
        !ref ||
        !item ||
        job?.kind !== "job" ||
        !matches(ref, item) ||
        this.opts.demoTurn?.() !== recent.invitationTurn ||
        !this.opts.valid(item, true)
      )
        return respond([], "这条发现的引用已失效，请在桌宠查看最新记录。");
      return respond(
        [ref],
        [
          job.location + "的「" + job.title + "」。",
          "原文写着「" + item.fact + "」，" + job.requirement + "。",
          item.unknown,
          "出处：" + item.source + "（模拟原文） · " + label(ref),
        ].join("\n"),
        msg,
      );
    }
    const options = s.items
      .filter((i) => i.messageId && this.opts.valid(i, false))
      .map((i) => ({ id: i.id, version: i.version, code: i.messageId! }));
    const refs = options.filter(
      (r) =>
        (!explicit || r.code === explicit[1].toLowerCase()) &&
        (!target ||
          target.refs.some((t) => t.code === r.code && t.id === r.id && t.version === r.version)),
    );
    if (!refs.length)
      return direct ? respond([], "这条发现的引用已失效，请在桌宠查看最新记录。") : false;
    if (refs.length > 1)
      return respond(
        refs,
        "你指哪一条？请带上发现编号。\n" +
          refs
            .slice(0, 6)
            .map((r) => label(r) + (phone ? "" : " · " + title(this.journal.item(r.id)!)))
            .join("\n"),
      );
    const item = this.journal.item(refs[0].id);
    if (!item) return false;
    // Never reinterpret a repeated completion as acting on a different item.
    if (!direct && !this.posts.at(-1)?.refs.some((ref) => matches(ref, item)))
      return respond(refs, "上一条发现已失效。请注明要处理的发现编号。");
    if (words.startsWith("这家公司") && item.opportunity?.kind !== "job")
      return respond(refs, "这条发现不是招聘岗位，请指定要暂停的公司对应的发现编号。");
    if (!this.opts.safe(msg)) return respond(refs, "请去掉敏感内容后再说，未记录这条回复。");
    if (stop.test(words)) {
      this.opts.act(item, "stop");
      return respond(
        refs,
        phone ? "已暂停这条发现的来源。" : "已暂停「" + item.source + "」，其他来源不变。",
        msg,
      );
    }
    if (done.test(words) || fix) {
      this.opts.act(item, fix ? "correct" : "resolve", fix);
      return respond(
        refs,
        fix ? "已记录你对这件事的纠正，停止按原结论提醒。" : "这条发现已标为已解决。",
        msg,
      );
    }
    if (
      !question.test(words) &&
      /提交|投递|发给|联系|发送|发邮件|执行|同意|批准|授权|拒绝|删除|转发|运行/u.test(words)
    )
      return respond(refs, "这里只能核对发现，未执行任务或审批。如需实际操作，请另发独立指令。");
    return respond(refs, label(refs[0]) + "\n" + answer(item, words), msg, true);
  }
}
