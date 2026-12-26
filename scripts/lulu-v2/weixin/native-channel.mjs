// The phone is a transport for the desktop Herd. Only this adapter owns iLink.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, lstatSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  desktopLink,
  previewName,
} from "../../../apps/agentherd/packages/herder/src/lulu-link.ts";
import { herdUiPlain } from "../../../apps/agentherd/packages/protocol/src/herd-ui.ts";
import { isSharedCommand } from "../../../apps/agentherd/packages/herder/src/lulu-shared.ts";
import { isTopic } from "../../../apps/agentherd/packages/herder/src/lulu-topic.ts";
import { inbound, openState } from "./bridge.mjs";
import { ownerPageRequest, pageChoice } from "../../../apps/agentherd/packages/host/src/page-pickup.ts";
import { download, imageExt, uploadPage } from "./media.mjs";
import { SpokenDecisions, spokenChoice, spokenIntent } from "./spoken-decisions.mjs";
import { nativeTransport } from "./transport.mjs";
import { WindowRequests } from "./window-request.mjs";
import {
  MessageItemType as Type,
  MessageState,
  MessageType,
} from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/api/types.js";

class InvalidBinding extends Error {}

const digest = (s) => createHash("sha256").update(s).digest("hex");
function pageVersion(page) {
  return digest(JSON.stringify([page.taskId, page.version]));
}
// The owner can match a fresh list to an earlier report even when the
// order changes. This display label is never parsed as a pickup code.
function pageLabel(page) {
  const id = pageVersion(page).slice(0, 12).toUpperCase();
  const mark = id.slice(0, 4) + "-" + id.slice(4, 8) + "-" + id.slice(8);
  return page.name + " · " + page.size + " 字节 · 版本 " + mark;
}
const textItem = (text) => ({ type: Type.TEXT, text_item: { text } });
// These are explicit requests for a file. A bare verb, a filename, a
// negation or a request to send to someone else cannot select a version.
const fileRequest =
  /^(?:请[ \t]*)?(?:直接[ \t]*)?(?:发给我|(?:发给我|给我|发我|发送)[ \t]*(?:html[ \t]*)?(?:文件|原件)|把[ \t]*(?:html[ \t]*)?文件发给我)$/iu;
const serverId = (x) =>
  typeof x === "string" && /^[1-9]\d{0,19}$/.test(x)
    ? x
    : Number.isSafeInteger(x) && x > 0
      ? String(x)
      : undefined;
// The SDK may supply either ID or both. An explicit invalid value cannot be
// dropped in favour of a different field when deciding an approval.
function quoteId(ref) {
  const record = (v) =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  if (!record(ref)) return;
  const item = ref.message_item;
  if (Object.hasOwn(ref, "message_item") && !record(item)) return;
  const direct = serverId(ref.svr_id);
  if (Object.hasOwn(ref, "svr_id") && !direct) return;
  if (!item || !Object.hasOwn(item, "msg_id")) return direct;
  const nested = serverId(item.msg_id);
  if (direct && direct !== nested) return;
  return nested;
}
// A scope card requires its explicit choice, even when it only offers one step.
const grantWords = new Map([
  ["仅允许本步", "grant-step"],
  ["按目录允许", "grant-folders"],
  ["始终允许这个项目", "grant-project"],
  ["本次整机全权", "grant-machine"],
  ["仅运行受限测试", "grant-restricted"],
  ["修改并运行受限测试", "grant-checked"],
  ["拒绝", "deny"],
]);
function grantHint(p, code, target = "本条") {
  const choices = [...grantWords]
    .filter(([, action]) => p.actions.includes(action))
    .map(([word]) => "「" + word + (code ? " " + code : "") + "」")
    .join("、");
  return code
    ? "五分钟内回复" + choices + "。"
    : "请引用" + target + "回复" + choices + "。可用语音决定，多种范围请说清选项。无法引用时发送「待审批」。";
}
const approvalInstructions =
  "请引用对应的审批消息回复「同意」或「拒绝」。不能引用时，发送「待审批」查看应急编号。";
const quoteInstructions =
  "请引用本条回复「同意」或「拒绝」。如仅有这一项，可直接用语音决定。无法引用时，发送「待审批」获取编号。";

// Keep the whole body verbatim. Pi uses the first command line as the title,
// or repeats the full path after a verb. Never deduplicate lines inside a script.
function operation(title, body) {
  if (!body) return title;
  if (!title || body === title || body.startsWith(title + "\n")) return body;
  const verbs = { Write: "写入", Edit: "编辑", Read: "读取", List: "列出目录" };
  for (const [verb, label] of Object.entries(verbs)) {
    if (!body.includes("\n") && title === verb + " " + body)
      return label + " " + body;
  }
  return title + "\n" + body;
}

const expired =
  "这条审批已失效或无法核对，本次回复未生效。发送「待审批」查看当前请求。";
function limited(map, key, value) {
  map.set(key, value);
  if (map.size > 512) map.delete(map.keys().next().value);
}
function describe(v) {
  switch (v.kind) {
    case "text":
      return [
        v.taskLabel,
        herdUiPlain(v.text),
        ...((!v.chosen && v.options) || []).map((o) => o.label),
      ]
        .filter(Boolean)
        .join("\n");
    case "ask":
      return [v.text, ...(v.options ?? []).map((o) => o.label)].join("\n");
    case "report":
      return [v.title, v.subtitle, herdUiPlain(v.body)]
        .filter(Boolean)
        .join("\n");
    case "relay":
      return (v.active ? "已接入任务 " : "已结束转接 ") + v.taskLabel;
    case "board":
      return (
        v.rows.map((r) => r.task + " · " + r.stage).join("\n") || "暂无任务。"
      );
  }
}

// There is one writer. A group consists of the consecutively enqueued
// fragments of one view. Choose another lane only at a group boundary.
const decisionLane = 0, replyLane = 1, progressLane = 2;
// These limits apply only to optional tool hints. Card and message
// reservations are independent. Reserve both halves before showing a start.
const maxTurns = 32, maxCallsPerTurn = 1024, maxOutstandingPairs = 2048;
class Outgoing {
  lanes = [[], [], []];
  idle = Promise.resolve();
  busy = false;
  urgent = 0;
  aheadOfProgress = 0;
  add(lane, group, send) {
    const list = this.lanes[lane];
    const previous = list.at(-1);
    const next = group && previous?.group === group ? previous : { group, writes: [] };
    if (next !== previous) list.push(next);
    const sent = Promise.withResolvers();
    next.writes.push({ send, sent });
    if (!this.busy) {
      this.busy = true;
      this.idle = Promise.resolve().then(() => this.drain());
    }
    return sent.promise;
  }
  pick() {
    const [decisions, replies, progress] = this.lanes;
    // Reserve both turns. A progress write must not restart the wait
    // for a file that has already yielded to eight decisions.
    if (progress.length && this.aheadOfProgress >= 24) return progressLane;
    if (decisions.length && this.urgent < 8) return decisionLane;
    if (replies.length) return replyLane;
    if (progress.length) return progressLane;
    if (decisions.length) return decisionLane;
  }
  async drain() {
    try {
      for (;;) {
        const lane = this.pick();
        if (lane === undefined) return;
        if (lane === decisionLane) this.urgent++;
        else if (lane === replyLane || !this.lanes[replyLane].length) this.urgent = 0;
        this.aheadOfProgress = lane === progressLane ? 0 : this.aheadOfProgress + 1;
        for (const { send, sent } of this.lanes[lane].shift().writes) {
          try { sent.resolve(await send()); }
          catch (error) { sent.reject(error); }
        }
      }
    } finally {
      this.busy = false;
      this.urgent = this.aheadOfProgress = 0;
    }
  }
}

// A decision must resolve to one current action offered to this binding.
export class WeixinChannel {
  id = "weixin";
  capabilities = ["free-text", "files"];
  pending = new Map();
  speech = new SpokenDecisions();
  windows = new WindowRequests(this);
  windowRequest(message) {
    return this.windows.proposals.get(message);
  }
  // Trusted metadata stays off the public message contract and cannot be
  // reconstructed by a model, a relay or a quoted instruction.
  sentAt = new WeakMap();
  ownerSentAt(message) {
    return this.sentAt.get(message);
  }
  messages = new Map();
  pickups = new Map();
  progressTurns = new Map();
  outstandingPairs = 0;
  scopeLimitReported = false;
  progressNotice = false;
  pageRequests = new WeakMap();
  pageReports = new Map();
  attachmentReceipts = new Map();
  pageTopic = { reports: [] };
  pageEpoch = 0;
  pagePickup(message) {
    const grant = this.pageRequests.get(message);
    this.pageRequests.delete(message);
    return grant;
  }
  resetPageTopic(competing = false) {
    this.pageTopic = { reports: [], competing };
    this.pageEpoch++;
  }
  closed = new Map();
  outgoing = new Outgoing();
  get queue() { return this.outgoing.idle; }
  constructor({
    open,
    followUpScope,
    api = nativeTransport,
    status = () => {},
    now = Date.now,
    overBudget = () => false,
    traceProgress,
    pages,
    batchAnswer,
    titleQuery,
    windowCapture,
  }) {
    Object.assign(this, {
      open,
      followUpScope,
      api,
      status,
      now,
      batchAnswer,
      titleQuery,
      windowCapture,
      overBudget,
      traceProgress,
      pages,
    });
  }
  async setup() {
    throw Error("请在噜噜设置中绑定本人微信");
  }
  async start(binding, sink) {
    if (this.controller || binding.channelId !== this.id || !binding.ownerId)
      throw Error("微信通道配置无效");
    this.owner = binding.ownerId;
    this.sink = sink;
    this.controller = new AbortController();
    this.started = this.now();
    if (this.followUps) {
      this.followUps.pageVersionFor = (id) => {
        if (!this.pages || !this.live()) return;
        const pages = this.pageList(id);
        return pages.length === 1 ? pageVersion(pages[0]) : undefined;
      };
    }
    this.running = this.listen(this.controller.signal);
  }
  async stop() {
    this.controller?.abort();
    this.speech.interrupt();
    this.windows.clear();
    this.pending.clear();
    this.messages.clear();
    this.pickups.clear();
    this.progressTurns.clear();
    this.pageReports.clear();
    this.attachmentReceipts.clear();
    this.resetPageTopic();
    this.pageCursor = undefined;
    this.context = undefined;
    await this.running;
    await this.windows.settled();
    this.status("stopped");
  }
  async listen(signal) {
    let failures = 0;
    let timeoutMs = 35000;
    while (!signal.aborted) {
      try {
        if (!this.io) this.io = this.open();
        const { store, valid } = this.io;
        if (!valid()) {
          this.status("invalid-link");
          break;
        }
        const a = store.get();
        const r = await this.api.getUpdates({
          baseUrl: a.baseUrl,
          token: a.token,
          get_updates_buf: a.cursor,
          timeoutMs,
          abortSignal: signal,
        });
        if (signal.aborted) break;
        if (!valid()) {
          this.status("invalid-link");
          break;
        }
        if (r.ret === -14 || r.errcode === -14) {
          this.status("expired");
          break;
        }
        if (
          typeof r !== "object" ||
          Array.isArray(r) ||
          (r.ret !== undefined && r.ret !== 0) ||
          (r.errcode !== undefined && r.errcode !== 0) ||
          r.errmsg ||
          r.error ||
          (r.msgs !== undefined && !Array.isArray(r.msgs)) ||
          (r.get_updates_buf !== undefined &&
            typeof r.get_updates_buf !== "string")
        )
          throw Error("poll");
        if (
          Number.isSafeInteger(r.longpolling_timeout_ms) &&
          r.longpolling_timeout_ms > 0
        )
          timeoutMs = Math.min(55000, Math.max(5000, r.longpolling_timeout_ms));
        failures = 0;
        this.status(this.sendUnconfirmed ? "send-error" : "online");
        for (const m of r.msgs ?? []) {
          if (signal.aborted || !valid()) break;
          await this.receive(m);
        }
        if (!signal.aborted && valid() && r.get_updates_buf)
          store.advance(r.get_updates_buf, this.now());
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof InvalidBinding || (this.io && !this.io.valid())) {
          this.status("invalid-link");
          break;
        }
        this.status("offline");
        failures++;
      }
      await sleep(
        failures ? Math.min(15000, 1000 * 2 ** Math.min(failures, 4)) : 400,
        undefined,
        { signal },
      ).catch(() => {});
    }
    this.context = undefined;
    this.io?.store.close();
    this.io = undefined;
  }
  live() {
    return !this.controller?.signal.aborted && this.io?.valid();
  }
  canEcho() {
    return !!this.context && !!this.live();
  }
  async receive(m) {
    const { store } = this.io;
    const input = inbound(m, store.get(), this.now(), true, true);
    if (!input || !this.live() || !store.claim(input.id, input.at)) return;
    try {
      if (input.at < this.started - 2000) {
        store.receipt(input.id, "ignored");
        return;
      }
      // Some retries receive a new envelope ID. Claim the stable media reference
      // as well, without storing a transcript, media location or decryption key.
      const media = input.media?.type === Type.VOICE && input.media.voice_item?.media;
      const clip = media?.encrypt_query_param || media?.full_url;
      if (typeof clip === "string" && clip.trim()) {
        const key = digest(JSON.stringify(["voice", store.get().bot, clip]));
        if (!store.claim(key, input.at)) {
          store.receipt(input.id, "ignored");
          return;
        }
        store.receipt(key, "handled");
      }
      const previous = this.speech.interrupt();
      const topic = this.pageTopic;
      this.resetPageTopic();
      this.context = { token: m.context_token, run: randomUUID() };
      if (input.tooLong)
        await this.note("消息超过 3000 字，未执行，请分段发送。");
      else {
        // Only unresolved approvals can cross the first contact boundary.
        // Never replay old desktop conversation, reports or closed decisions.
        for (const request of this.pending.values()) this.offer(request);
        await this.route(m, input, previous, topic);
        // Let this input settle before adding candidates. Do not block incoming approvals.
        if (this.followUps && this.live() && this.context?.token) {
          const context = this.context;
          this.recovery = this.followUps
            .recover((update) => {
              const { key, summary } = update;
              if (!this.live() || context !== this.context) return;
              const ref = { channelId: this.id, id: digest(key) };
              this.render(ref, { kind: "text", text: summary }, update);
            })
            .catch(() => this.status("send-error"));
        }
      }
      store.receipt(input.id, "handled");
    } catch {
      store.receipt(input.id, "unknown");
      await this.note("这条消息处理未完成，请先在桌面核对任务状态。");
    }
  }
  async route(m, input, previous, topic) {
    const item = m.item_list[0],
      quote = item.ref_msg;
    const hasQuote = Object.hasOwn(item, "ref_msg");
    const quoted = quoteId(quote);
    const arrival = this.context;
    const epoch = this.pageEpoch;
    const voice = item.type === Type.VOICE;
    const raw = voice ? item.voice_item?.text : input.text;
    const text = typeof raw === "string" ? raw.trim() : "";
    const standalone = (voice || item.type === Type.TEXT) &&
      !Object.keys(item).some((key) => key.endsWith("_item") && key !== (voice ? "voice_item" : "text_item"));
    if ((voice || item.type === Type.TEXT) &&
        Object.keys(item).some((key) => key.endsWith("_item") && key !== (voice ? "voice_item" : "text_item")))
      return this.note("请单独发送一段文字或语音，未执行混合请求。");
    const verified = standalone && !!serverId(m.message_id) && typeof m.context_token === "string" &&
      !!m.context_token.trim() && input.at >= this.started && input.at <= this.now() &&
      this.now() - input.at < 60000 && (m.message_state === undefined || m.message_state === MessageState.FINISH) &&
      (!hasQuote || (!!quoted && !Object.hasOwn(quote, "partial_text")));
    // Only a fresh, owner-authenticated text can update a discovery. Preserve
    // native task and approval quotes. Never interpret the text of a quote.
    if (item.type === Type.TEXT && standalone && (!hasQuote || (quoted && !this.messages.has(quoted))) &&
        this.discoveryReply?.(text, quoted, verified)) return;
    if (this.windowCapture && await this.windows.answer({
      text, previous, verified, quoted, hasQuote, at: input.at, intent: spokenIntent(raw, grantWords),
    })) return;
    if (voice && (!text || text.length > 3000))
      return this.note("没有听清，未执行。请再说一次，或用文字回复。");
    if (voice) {
      const intent = spokenIntent(raw, grantWords);
      const linked = quoted && this.messages.get(quoted);
      const decision = intent.kind !== "unclear";
      const possible = decision || /(?:同意|批准|答应|允许|拒绝|准许|取消|都批|别发|执行吧|就按|没问题|说可以|可以[不吗？?。！]?$)/u.test(text);
      if (linked?.approval || (hasQuote && possible) ||
          ((possible || (previous && /^(?:嗯|好|行|[.。…])(?:[,.。，…！!？? ]*)$/u.test(text))) &&
            [...this.pending.values()].some((p) => this.current(p))))
        return this.decideSpeech(m, input, previous, intent, hasQuote, quoted);
    }
    // The transport can attest acceptance only. Owner feedback must quote
    // the actual file, never a completion report or a previous attempt.
    if (item.type === Type.TEXT && quoted && !Object.hasOwn(quote, "partial_text") &&
        input.at >= this.started && input.at <= this.now() + 2000 && this.now() - input.at < 60000 &&
        this.attachmentReceipts.has(quoted)) {
      const { version, at } = this.attachmentReceipts.get(quoted);
      const feedback = /^(?:我)?(?:已经|已)?(?:正常|成功)?打开(?:了|啦)[。.!！]?$/u.test(text)
        ? "opened" : /^(?:我)?(?:已经|已)?收到(?:了|啦)[。.!！]?$/u.test(text) ? "received" : undefined;
      const state = this.io.store.pageAttempt(version);
      if (feedback && input.at >= at && this.now() - at < 86400000 &&
          ["accepted", "received", "opened"].includes(state)) {
        if (state !== "opened" && state !== feedback)
          this.io.store.recordPage(version, this.now(), feedback);
        return this.note(state === "opened" || feedback === "opened"
          ? "已记下你确认打开了这份网页。" : "已记下你确认收到这份网页，打开情况还未确认。");
      }
    }
    if (this.live() && this.titleQuery && text) {
      const context = this.context;
      const addressed = typeof context?.token === "string" && !!context.token.trim();
      const direct = addressed && !hasQuote && item.type === Type.TEXT &&
        input.at >= this.started && input.at <= this.now() + 2000 &&
        this.now() - input.at < 60000 && m.item_list.length === 1;
      const reply = await this.titleQuery(text, direct, () => {
        if (!addressed || item.type !== Type.TEXT || m.item_list.length !== 1 ||
            input.at < this.started || input.at > this.now() + 2000 || this.now() - input.at >= 60000)
          return;
        const linked = quoted && this.messages.get(quoted);
        if (hasQuote && (!linked?.followKey || linked.approval || Object.hasOwn(quote, "partial_text")))
          return;
        return {
          updates: this.followUps?.pageEvidence(hasQuote ? linked.followKey : undefined) ?? [],
          ...(hasQuote ? { quotedKey: linked.followKey } : {}),
        };
      });
      if (reply !== undefined) {
        this.resetPageTopic(true);
        // No recovery entry, quote target, task history, shared echo or retry.
        if (addressed)
          return this.enqueue(textItem(reply), context, () => context === this.context);
        return;
      }
    }
    if (isSharedCommand(text) || (/^[/／]/u.test(text) && isTopic(text)))
      return this.note("这条旧版指令在微信共享会话中不可用，未发送给模型。");
    if (this.pages) {
      const words = text.replace(/[。！!]$/u, "");
      if (fileRequest.test(words) && (hasQuote || !this.followUps || !topic?.reports.length))
        return this.requestPage("发给我", item, hasQuote, quoted);
      if (/^(?:取文件|文件列表|取件下一页|取件(?:\s.*)?)$/u.test(words))
        return this.requestPage(words, item, hasQuote, quoted);
    }
    // A keyboard may end a refusal with a period. Keep positive choices exact.
    const reply = /^(拒绝)(?:[ \t]+([A-F0-9]{8}))?[。.!！]$/iu.exec(text) ??
      /^(\S+)(?:\s+([A-F0-9]{8}))?$/i.exec(text);
    const answer = reply && (reply[1] === "同意" || grantWords.has(reply[1])) ? reply : undefined;
    if (/^(?:调整目录|调整缓存|调整测试|按月份?归档|(?:修改文案|核对文案|安装依赖并测试|整机运行测试|运行受限测试)\s*「|撤销授权|授权项目|查看项目授权|撤销项目授权)/u.test(text) &&
        (item.type !== Type.TEXT || hasQuote))
      return this.note("请单独发送文字指令，未执行文件操作。");
    if (
      !answer &&
      !/^(?:撤销授权|撤销项目授权|查看项目授权)(?:\s|$)/u.test(text) &&
      !/^撤销授权[。.!！]$/u.test(text) &&
      !["待审批", "任务列表", "/status", "status", "/end", "/help"].includes(
        text,
      ) &&
      this.overBudget()
    )
      return this.note(
        "今日已报费用达到预算，暂停新对话。可在桌宠用 /每日预算 调整。",
      );
    const ref = { channelId: this.id, id: "in-" + input.id };
    const message = { kind: "message", from: this.owner, text, ref };
    if (item.type === Type.IMAGE || item.type === Type.FILE) {
      const source = item.image_item ?? item.file_item;
      const data = await download(source, fetch);
      if (!this.live() || data.length > 8 * 1024 * 1024) throw Error("media");
      if (item.type === Type.IMAGE) {
        const ext = imageExt(data);
        message.images = [
          {
            data,
            mimeType: ext === ".jpg" ? "image/jpeg" : "image/" + ext.slice(1),
          },
        ];
      } else {
        const name = source.file_name;
        if (
          typeof name !== "string" ||
          !/^[^/\\\p{C}]{1,170}\.(pdf|docx|txt|md|png|jpe?g|webp|csv|json)$/iu.test(
            name,
          )
        )
          return this.note("暂不接收这种文件，请在桌面查看。");
        message.files = [{ name, data }];
      }
    }
    if (text === "/status" || text === "任务列表") message.text = "status";
    const open = [...this.pending.values()].filter((p) => p.until > this.now());
    if (text === "待审批") {
      if (!open.length) return this.note("当前没有可在微信处理的审批。");
      const used = new Set(open.map((p) => p.code));
      for (const p of open) {
        if (this.pending.get(p.target) !== p) continue;
        if (p.window) {
          await this.note("请引用原单窗确认消息回复，或重新指定窗口。");
          continue;
        }
        let code;
        do {
          code = randomBytes(4).toString("hex").toUpperCase();
        } while (used.has(code));
        used.add(code);
        p.code = code;
        p.codeUntil = this.now() + 300000;
        await this.question(
          textItem(
            p.grant ? p.summary + "\n" + grantHint(p, code) : p.summary +
              "\n五分钟内应急回复「同意 " +
              code +
              "」或「拒绝 " +
              code +
              "」。",
          ),
          this.context,
          () => this.current(p) && p.code === code && p.codeUntil > this.now(),
        );
      }
      return;
    }
    const instructions = open.some((p) => p.grant)
      ? "请引用原审批消息，用文字回复卡片上的完整选项。无法引用时发送「待审批」，再回复对应选项和编号。"
      : approvalInstructions;
    if (answer) {
      if (
        item.type !== Type.TEXT ||
        hasQuote === !!answer[2] ||
        (hasQuote && (!quoted || Object.hasOwn(quote, "partial_text")))
      )
        return this.note(instructions);
      const candidates = open.filter((p) =>
        hasQuote
          ? p.server === quoted || (!!p.display && this.messages.get(quoted)?.selection === p.display)
          : p.codeUntil > this.now() && p.code === answer[2].toUpperCase(),
      );
      if (candidates.length !== 1 || !this.live()) return this.note(expired);
      const [p] = candidates;
      const action = p.grant
        ? grantWords.get(answer[1])
        : answer[1] === "同意" ? "allow" : answer[1] === "拒绝" ? "deny" : undefined;
      if (p.window) return this.note(expired);
      if (!action || !p.actions.includes(action))
        return this.note(p.grant ? grantHint(p, undefined, "原审批消息") : expired);
      return this.decide(p, action);
    }
    if (
      grantWords.has(text.split(/[\s!！。.，,]/u, 1)[0]) ||
      this.batchAnswer(text) ||
      /^(?:同意|拒绝|批准|批|允许|allow|deny|approve)(?:\s|[!！。.，,]|$)/i.test(
        text,
      )
    )
      return this.note(instructions);
    if (hasQuote) {
      const linked = quoted && this.messages.get(quoted);
      if (
        !linked ||
        (linked.followKey &&
          !this.followUps
            ?.current()
            .some((update) => update.key === linked.followKey))
      )
        return this.note("引用已失效，请重新指定任务。");
      if (linked.approval) return this.note(instructions);
      message.replyTo = linked.ref;
    }
    if (item.type === Type.TEXT && !hasQuote && input.at >= this.started && input.at <= this.now())
      this.sentAt.set(message, input.at);
    if (this.windowCapture && verified && !hasQuote && arrival === this.context)
      this.windows.attach(message, text, input.at);
    if (this.pages && this.followUps && topic && !hasQuote && !open.length &&
        this.context === arrival && this.pageEpoch === epoch &&
        (item.type === Type.TEXT || voice) && typeof arrival?.token === "string" && arrival.token.trim() &&
        input.at >= this.started && input.at <= this.now() + 2000 && this.now() - input.at < 60000)
      this.pageRequests.set(message, this.pageProposal(text, input.at, topic));
    if (this.live()) await this.sink(message);
  }
  // Diagnostics are opt-in. Only the random wire pair ID, relative time and
  // bounded status fields may leave the adapter, never task IDs or arguments.
  trace(item, state) {
    if (!this.traceProgress) return;
    const start = item.tool_call_start_item;
    const part = start ?? item.tool_call_result_item;
    if (!part) return;
    try {
      this.traceProgress({
        pair: part.tool_call_id,
        phase: start ? "start" : "end",
        outcome: start ? "pending" : part.status,
        state,
        ms: Math.max(0, this.now() - this.started),
      });
    } catch {
      // Diagnostics must not change delivery, decisions or task execution.
    }
  }
  // Serialize only network writes. No tool arguments, paths or results go into progress events.
  enqueue(
    item,
    context = this.context,
    current = () => true,
    receipt,
    { delivery, lane = replyLane, group } = {},
  ) {
    if (!context || !this.live()) return Promise.resolve();
    const interactive = item.type === Type.TEXT || item.type === Type.IMAGE || item.type === Type.FILE;
    if (interactive) this.speech.interrupt();
    const epoch = this.speech.epoch;
    this.trace(item, "queued");
    const write = async () => {
      if (!this.live() || !current()) return this.trace(item, "skipped");
      const a = this.io.store.get();
      const batch = delivery?.batch;
      if (batch) {
        if (batch.done || !context.token || context !== this.context) {
          if (batch.attempt && !batch.done)
            this.finishDelivery(batch, "unknown");
          return;
        }
        if (delivery.index === 0)
          batch.attempt = this.followUps?.claim(batch.key);
        if (!batch.attempt || !this.followUps?.owns(batch.key, batch.attempt))
          return;
      }
      // An older reply can now be sent after a newer approval. It must
      // take away bare speech focus without invalidating a full quote.
      if (interactive && epoch !== this.speech.epoch &&
          (this.speech.focus || this.windows.choice?.epoch === this.speech.epoch))
        this.speech.interrupt();
      const r = await this.api.sendMessage({
        baseUrl: a.baseUrl,
        token: a.token,
        timeoutMs: 7000,
        body: {
          msg: {
            from_user_id: "",
            to_user_id: a.owner,
            client_id: randomUUID(),
            message_type: MessageType.BOT,
            message_state: MessageState.FINISH,
            item_list: [item],
            context_token: context.token,
            run_id: context.run,
          },
        },
      });
      if (
        batch &&
        delivery.index === 0 &&
        !serverId(r?.message_id) &&
        [r?.ret, r?.errcode].some((v) => Number.isInteger(v) && v !== 0) &&
        [r?.ret, r?.errcode].every(
          (v) => v === undefined || (Number.isInteger(v) && v !== 0),
        )
      )
        this.finishDelivery(batch, "pending");
      if (r?.ret === -14 || r?.errcode === -14)
        throw Error("sendMessage ret=-14");
      if (
        !r ||
        typeof r !== "object" ||
        Array.isArray(r) ||
        r.ret ||
        r.errcode ||
        r.errmsg ||
        r.error ||
        !this.live()
      )
        throw Error("rejected");
      this.sendUnconfirmed = false;
      const server = serverId(r.message_id);
      this.trace(
        item,
        server || r.ret === 0 || r.errcode === 0 ? "accepted" : "unconfirmed",
      );
      if (batch) {
        const ok =
          (server || r.ret === 0 || r.errcode === 0) &&
          [r.ret, r.errcode].every((n) => n === undefined || n === 0);
        if (!ok) {
          this.finishDelivery(batch, "unknown");
          return;
        }
        if (delivery.index === batch.count - 1)
          this.finishDelivery(batch, "accepted");
      }
      if ((server || r.ret === 0 || r.errcode === 0) &&
          [r.ret, r.errcode].every((n) => n === undefined || n === 0))
        delivery?.accepted?.();
      if (server && current()) receipt?.(server);
      return server;
    };
    return this.outgoing.add(lane, group, () => write().catch((error) => {
      if (delivery?.batch?.attempt && !delivery.batch.done) {
        try {
          this.finishDelivery(delivery.batch, "unknown");
        } catch {
          /* Restart fences an uncommitted receipt. */
        }
      }
      this.trace(item, "unconfirmed");
      if (!this.live()) return;
      if (/^sendMessage ret=-14(?:\s|$)/u.test(error?.message)) {
        this.controller.abort();
        this.status("expired");
      } else {
        this.sendUnconfirmed = true;
        this.status("send-error");
      }
    }));
  }
  question(item, context, current, receipt) {
    return this.enqueue(item, context, current, receipt, { lane: decisionLane });
  }
  note(text) {
    return this.question(textItem(text), this.context);
  }
  // A file is sent only on an explicit owner request bound to a specific
  // result. Names, paths and model-written text are never used for routing.
  pageList(taskId) {
    try {
      return this.pages(taskId).filter((p) => !taskId || p.taskId === taskId);
    } catch {
      return [];
    }
  }
  offerPage(page, followKey) {
    for (const [key, value] of this.pickups)
      if (value.until <= this.now()) this.pickups.delete(key);
    let code;
    do {
      code = randomBytes(4).toString("hex").toUpperCase();
    } while (this.pickups.has(code));
    const entry = {
      version: page.version,
      taskId: page.taskId,
      ...(followKey ? { followKey } : {}),
      name: page.name,
      code,
      until: this.now() + 300000,
    };
    limited(this.pickups, code, entry);
    return entry;
  }
  currentPageOffer(pick) {
    return !pick.followKey ||
      (!!pick.attempt && this.followUps?.current().some((u) =>
        u.key === pick.followKey && u.taskId === pick.taskId &&
        u.status === "accepted" && u.attempt === pick.attempt,
      ));
  }
  // Capture the previous topic before routing this owner message. A different
  // inbound object, a replacement report or another topic retires this proposal.
  pageProposal(text, at, topic) {
    const ctx = this.context;
    const epoch = this.pageEpoch;
    const question = topic.question;
    const choosing = !!question && question.until > this.now() && at >= question.at;
    let used = false;
    const current = () => this.live() && this.context === ctx && this.pageEpoch === epoch &&
      this.now() - at < 60000 && ![...this.pending.values()].some((p) => this.current(p));
    return {
      choosing,
      expected: !!ownerPageRequest(text, false),
      propose: async (targetWords) => {
        if (used || !current()) return "No current request. No attachment sent.";
        used = true;
        const intent = ownerPageRequest(text, choosing, targetWords);
        if (!intent) {
          await this.note("没有发送网页。如需原件，请说明要发给自己的网页。");
          return "No verified request. No attachment sent.";
        }
        // A redelivery may carry a different message ID. The same paired
        // utterance at the same source timestamp is still one owner turn.
        const account = this.io.store.get();
        const envelope = digest(JSON.stringify(["pickup", account.bot, account.owner, account.since, at, text]));
        if (!this.io.store.reserveNative(envelope, this.now())) {
          this.pageTopic = topic;
          return "Already handled. No second attachment.";
        }
        const pages = new Map(this.pageList().map((page) => [pageVersion(page), page]));
        const resolve = (key) => {
          const pick = this.pageReports.get(key);
          const page = pages.get(key);
          if (!pick || !page || at < pick.at || !this.currentPageOffer(pick)) return;
          return { key, pick, title: page.title.replace(/[\p{C}]/gu, " ").slice(0, 45), page };
        };
        const keys = choosing ? question.keys : topic.reports;
        const options = keys.map(resolve);
        // Keep positions stable. Never narrow a stale list down to the survivor.
        if (options.some((p) => !p) || (choosing && this.now() >= question.until)) {
          await this.note("这次要的网页已变化或失效，未发送。请发「取文件」重新选择。");
          return "Stale report. Nothing sent.";
        }
        const index = targetWords
          ? pageChoice(options, targetWords, choosing)
          : !choosing && !topic.competing && options.length === 1 ? 0 : undefined;
        if (index !== undefined && (!choosing || index < 5) && options[index]) {
          const { pick, key } = options[index];
          // An explicit new request can outlive the report's single-use code.
          // It can never outlive its own inbound turn or replace the old version.
          const result = await this.sendPage({ ...pick, until: at + 60000 }, undefined, current);
          if (current() && this.currentPageOffer(pick)) this.pageTopic.reports = [key];
          return result;
        }
        const candidates = options.length ? options : [...pages.keys()].map(resolve).filter(Boolean);
        if (!candidates.length) {
          await this.note("没有可关联的完成报告，未发送网页。请发「取文件」检查当前可取版本。");
          return "No verified current report.";
        }
        const shown = candidates.slice(0, 5);
        const lines = shown.map(({ title, page }, i) => (i + 1) + ". " + title + " · " + pageLabel(page));
        let accepted = false;
        await this.enqueue(textItem(
          "你要哪份网页？回复标题中能区分它的词，或说第几个。五分钟内有效。\n" +
          lines.join("\n") + (candidates.length > 5 ? "\n还有其他版本，发「取文件」可逐页查看。" : ""),
        ), ctx, current, undefined, { lane: decisionLane, delivery: { accepted: () => { accepted = true; } } });
        if (accepted && current()) this.pageTopic.question = {
          // The visible slice cannot establish uniqueness. Keep all keys in
          // their original order and allow ordinals only for the shown rows.
          keys: candidates.map((p) => p.key), at: this.now(), until: this.now() + 300000,
        };
        return accepted ? "Asked the owner to select a page." : "Choice delivery unknown.";
      },
    };
  }
  async requestPage(text, item, hasQuote, quoted) {
    if (item.type !== Type.TEXT)
      return this.note("取文件请用文字回复，语音不会发送文件。");
    const code = /^取件\s+([A-F0-9]{8})$/i.exec(text)?.[1]?.toUpperCase();
    const linked =
      hasQuote &&
      quoted &&
      !Object.hasOwn(item.ref_msg, "partial_text") &&
      this.messages.get(quoted);
    if (hasQuote && (!linked?.page || text !== "发给我"))
      return this.note("这条引用无法取件。请单独发「取文件」查看可取的网页。");
    const pick = hasQuote ? linked.page : code && this.pickups.get(code);
    if (!hasQuote && !code) {
      const more = text === "取件下一页";
      if (!more && text.startsWith("取件"))
        return this.note("请发「取文件」获取新编号。");
      const cursor = this.pageCursor;
      this.pageCursor = undefined;
      if (more && (!cursor || cursor.until <= this.now()))
        return this.note("这份列表已结束或过期。请发「取文件」刷新。");
      // Keep only version fingerprints between pages. Check each offer again.
      // New or reordered reports cannot slip into an existing selection.
      const current = new Map(this.pageList().map(page => [pageVersion(page), page]));
      const keys = more ? cursor.keys.filter(key => current.has(key)) : [...current.keys()];
      const pages = keys.slice(0, 5).map(key => current.get(key));
      if (keys.length > 5)
        this.pageCursor = { keys: keys.slice(5), until: more ? cursor.until : this.now() + 300000 };
      if (!pages.length)
        return this.note(
          "暂时没有可核对的网页。仅支持最近 24 小时在独立任务中新写入、内容未变的 HTML 文件。",
        );
      const lines = pages.map((page) => {
        const p = this.offerPage(page);
        const title = page.title.replace(/[\p{C}]/gu, " ").slice(0, 45);
        return [title, pageLabel(page), "回复「取件 " + p.code + "」"].join("\n");
      });
      return this.note(
        "选择要发到本人微信的网页。请对照完成报告中的版本，取件编号 5 分钟内有效。\n\n" +
          lines.join("\n\n") +
          (this.pageCursor ? "\n还有其他版本，回复「取件下一页」继续查看。" : ""),
      );
    }
    if (
      !pick ||
      this.pickups.get(pick.code) !== pick ||
      this.now() >= pick.until
    )
      return this.note("取件已失效，请重新发「取文件」。");
    return this.sendPage(pick, linked);
  }
  async sendPage(pick, linked, current = () => true) {
    const currentOffer = () => current() && this.currentPageOffer(pick);
    if (!currentOffer())
      return this.note("取件已失效，请重新发「取文件」。");
    // Consume only this task's accepted version before any await.
    for (const [key, value] of this.pickups)
      if (value.taskId === pick.taskId && value.version === pick.version)
        this.pickups.delete(key);
    const currentPage = () =>
      currentOffer() && this.pageList(pick.taskId).find(
        (p) => p.version === pick.version && p.name === pick.name,
      );
    const page = currentPage();
    if (!page)
      return this.note("文件已变化或不可用，未发送。请发「取文件」重新选择。");
    const ctx = this.context;
    const store = this.io.store;
    const account = store.get();
    const version = digest(JSON.stringify([account.bot, account.owner, account.since, pageVersion(page)]));
    const previous = store.pageAttempt(version);
    if (previous === "sending") {
      await this.note("该网页正在发送中，请稍等。");
      return "Already sending.";
    }
    const valid = () =>
      this.live() &&
      this.now() < pick.until &&
      this.io.store.get()?.owner === account.owner &&
      !!currentPage();
    for (const [server, prior] of this.attachmentReceipts)
      if (prior.version === version) this.attachmentReceipts.delete(server);
    store.recordPage(version, this.now(), "sending");
    try {
      if (previous === "unknown")
        await this.note("上次发送结果未知。这次按你的新要求重新核对并发送，可能会收到两份。");
      const data = page.read();
      if (!valid()) throw Error("expired");
      const attachment = await uploadPage({
        api: this.api,
        account,
        name: page.name,
        data,
        current: valid,
        signal: this.controller.signal,
      });
      let accepted = false;
      await this.enqueue(attachment, ctx, valid, (server) => {
        limited(this.attachmentReceipts, server, { version, at: this.now() });
        if (linked?.ref) limited(this.messages, server, { ref: linked.ref });
      }, { delivery: { accepted: () => { accepted = true; } } });
      if (!this.live()) return "Attachment result unknown.";
      store.recordPage(version, this.now(), accepted ? "accepted" : "unknown");
      if (accepted) return "Service accepted the attachment. Phone receipt and opening unverified.";
      await this.note("没有拿到附件回执，结果未知。请检查微信。若没收到，可重新索取。");
    } catch {
      if (this.live()) {
        store.recordPage(version, this.now(), "unknown");
        await this.note("网页附件发送未完成，结果未知，原文件已保留。需要时请重新索取。");
      }
    }
    return "Attachment result unknown. No automatic retry.";
  }
  sendProgress(item, context) {
    this.trace(item, "observed");
    return this.enqueue(item, context, undefined, undefined, { lane: progressLane });
  }
  limitedProgress() {
    if (this.progressNotice) return;
    this.progressNotice = true;
    // One shared notice while the writer is behind. Never guess how many
    // distinct calls were omitted once we stop retaining their identifiers.
    void this.enqueue(textItem("进度较多，部分工具提示未逐条显示。执行结果请以任务报告为准。"))
      .finally(() => { this.progressNotice = false; });
  }
  finishProgress(tool, status) {
    void this.sendProgress({
      type: Type.TOOL_CALL_RESULT,
      create_time_ms: this.now(),
      is_completed: true,
      tool_call_result_item: {
        ...tool.call,
        status: ["completed", "failed", "blocked"].includes(status) ? status : "unknown",
      },
    }, tool.context).finally(() => { this.outstandingPairs--; });
  }
  progress({ scope, id, name, phase, status }) {
    if (!this.context || !this.live()) return;
    if (typeof scope !== "string" || (phase !== "settle" && typeof id !== "string")) return;
    const owner = digest(scope);
    let turn = this.progressTurns.get(owner);
    if (phase === "settle") {
      if (!turn) return;
      this.progressTurns.delete(owner);
      this.scopeLimitReported = false;
      for (const tool of turn.calls.values())
        if (tool) this.finishProgress(tool, "unknown");
      return;
    }

    const key = digest(id);
    if (phase === "end") {
      const tool = turn?.calls.get(key);
      if (!tool) return;
      // A tombstone lives until this turn settles. A later ACP replay
      // cannot overwrite an earlier permission outcome or start a new pair.
      turn.calls.set(key, null);
      this.finishProgress(tool, status);
      return;
    }
    if (phase !== "start" || turn?.limited || turn?.calls.has(key)) return;
    if (!turn) {
      if (this.progressTurns.size >= maxTurns) {
        if (!this.scopeLimitReported) this.limitedProgress();
        this.scopeLimitReported = true;
        return;
      }
      turn = { calls: new Map(), limited: false };
      this.progressTurns.set(owner, turn);
    }
    if (turn.calls.size >= maxCallsPerTurn || this.outstandingPairs >= maxOutstandingPairs) {
      turn.limited = true;
      this.limitedProgress();
      return;
    }
    const call = {
      tool_name: /^[a-zA-Z0-9_.-]{1,64}$/.test(name ?? "") ? name : "tool",
      tool_call_id: randomUUID(),
    };
    this.outstandingPairs++;
    turn.calls.set(key, { call, context: this.context });
    void this.sendProgress({
      type: Type.TOOL_CALL_START,
      create_time_ms: this.now(),
      is_completed: false,
      tool_call_start_item: call,
    }, this.context);
  }
  decide(p, action, confirmedWindow) {
    // A generic decision, code or stale quote cannot skip the private checks.
    if (p.window && confirmedWindow !== p.window) return this.note(expired);
    if (!this.live() || !this.current(p) || !p.actions.includes(action)) return;
    // Consume synchronously before the shared Host can answer or start another turn.
    this.pending.delete(p.target);
    this.speech.interrupt();
    limited(this.closed, p.target, "answered");
    if (p.window) return this.windows.finish(p, action);
    return this.sink({ kind: "action", from: this.owner, target: p.target, action });
  }
  speechQuestion(text, open, selected, numbered = false) {
    const context = this.context;
    const epoch = this.speech.epoch + 1;
    return this.question(textItem(text), context,
      () => this.context === context && open.every((p) => this.current(p)),
      (server) => {
        if (this.messages.has(server)) return;
        const at = this.now();
        if (selected)
          limited(this.messages, server, { ref: selected.ref, approval: true, selection: selected.display, at });
        this.speech.show(epoch, open, at, selected, numbered);
      });
  }
  async decideSpeech(m, input, previous, intent, hasQuote, quoted) {
    const item = m.item_list[0], now = this.now();
    const open = [...this.pending.values()].filter((p) => this.current(p));
    if (!this.live() || !serverId(m.message_id) || typeof m.context_token !== "string" ||
        !m.context_token.trim() || input.at < this.started || input.at > now ||
        now - input.at >= 60000 || (m.message_state !== undefined && m.message_state !== MessageState.FINISH) ||
        item.text_item || item.file_item || item.image_item || !item.voice_item ||
        (hasQuote && (!quoted || Object.hasOwn(item.ref_msg, "partial_text"))))
      return this.note("无法核对这条语音和原审批，未执行。请引用完整的当前审批再说一次。");
    const selection = hasQuote && this.messages.get(quoted);
    const shown = (p) => p.voiceReady && p.server && p.shownAt !== undefined && p.shownAt < input.at &&
      this.messages.get(p.server)?.display === p.display;
    const p = hasQuote
      ? open.find((entry) => shown(entry) && (entry.server === quoted ||
          (selection?.selection === entry.display && input.at > selection.at)))
      : this.speech.target(previous, open, input.at, intent);
    if (!p || !shown(p)) {
      if (!hasQuote && open.length > 1 && open.length <= 9 && open.every(shown)) {
        const options = open.map((entry, i) => (i + 1) + ". " + entry.summary).join("\n");
        if (options.length <= 2500)
          return this.speechQuestion("有多项审批，请先说选第几项，或引用对应审批。选择不会执行。\n" + options, open, undefined, true);
      }
      return this.note(expired);
    }
    if (intent.kind === "unclear")
      return this.note("没有听到明确决定，未执行。请引用对应审批再说一次，或发送「待审批」。");
    const action = spokenChoice(intent, p.actions, p.summary);
    if (!action || intent.kind === "select") {
      const hint = p.grant ? grantHint(p) : "请说同意或拒绝。";
      return this.speechQuestion("请确认这项操作和范围，尚未执行。\n" + p.summary + "\n" + hint, open, p);
    }
    await this.decide(p, action);
    if (intent.kind === "revise")
      await this.note("没有批准原范围。请说明修改后的要求，核对新方案后再决定。");
  }
  current(p) {
    return this.pending.get(p.target) === p && p.until > this.now() &&
      (!p.window || this.windows.current(p.window));
  }
  offer(p) {
    if (p.queued || !this.current(p) || !this.context || !this.live()) return;
    // Reserve before queueing. Missing receipts never trigger a second write.
    p.queued = true;
    const epoch = this.speech.epoch + 1;
    return this.question(
      textItem("待审批 · " + p.summary + "\n" + (p.window ?
        "五分钟内回复「同意」或「拒绝」，也可用语音。多项待批时请引用本条。" :
        p.grant ? grantHint(p) : quoteInstructions)),
      this.context,
      () => {
        if (!this.current(p)) return false;
        p.attempted = true;
        return true;
      },
      (server) => {
        if (this.messages.has(server)) {
          this.messages.delete(server);
          return;
        }
        p.server = server;
        p.shownAt = this.now();
        p.display = Symbol();
        limited(this.messages, server, { ref: p.ref, approval: true, display: p.display });
        if (!p.revised && p.voiceReady) this.speech.show(epoch, [p], p.shownAt, p);
      },
    );
  }
  // Return the local reference to PetFeed immediately. A slow phone transport must
  // not hold up the desktop card, its timeout or the next decision in the inbox.
  finishDelivery(batch, status) {
    this.followUps?.settle(batch.key, batch.attempt, status);
    if (batch.page) {
      if (status === "accepted") {
        batch.page.attempt = batch.attempt;
        const { taskId, name, version, followKey, attempt } = batch.page;
        const key = pageVersion(batch.page);
        if (this.currentPageOffer(batch.page)) {
          limited(this.pageReports, key, { taskId, name, version, followKey, attempt, at: this.now() });
          if (batch.topic === this.pageTopic) {
            this.pageTopic.reports = this.pageTopic.reports.filter((id) =>
              this.pageReports.get(id)?.taskId !== taskId);
            this.pageTopic.reports.push(key);
          }
        }
      } else {
        // A newer completion may be visible even if its receipt was lost.
        // It must never turn an earlier page into the apparent sole result.
        if (batch.topic === this.pageTopic) this.resetPageTopic(true);
        if (this.pickups.get(batch.page.code) === batch.page)
          this.pickups.delete(batch.page.code);
      }
    }
    batch.done = true;
  }
  render(ref, view, update) {
    const key = update?.key;
    if (view.kind !== "item") {
      let text = describe(view);
      if (!text) return;
      let page;
      // Recovery passes a short summary. It can offer only the version
      // captured with this turn, even after a failed send or a restart.
      const taskId = view.kind === "report" && view.result === "done"
        ? view.taskId
        : update?.change === "done" ? update.taskId : undefined;
      if (this.pages && taskId) {
        const pages = this.pageList(taskId);
        if (pages.length === 1 && (!update || (
          update.taskId === taskId && update.pageVersion === pageVersion(pages[0])
        ))) {
          const file = pages[0];
          page = this.offerPage(file, key);
          text = text.replace(/^📄 [^\n]*\.html\s*$/gimu, "").trimEnd();
          text = [
            pageLabel(file),
            ...(key ? ["要这份网页，可以直接说「发我看看」。"] : []),
            "5 分钟内引用本条回复「发给我」，或回复「取件 " +
              page.code +
              "」，即可把原件发到本人微信。过期后发「取文件」。",
            "",
            text,
          ].join("\n");
        } else if (update && (pages.length || update.pageVersion))
          text += "\n无法核对原报告的唯一版本。发「取文件」查看当前可取的网页。";
        else if (pages.length > 1)
          text += "\n发「取文件」选择要发到本人微信的网页。";
      }
      const parts = text.match(/[\s\S]{1,3000}/gu) ?? [];
      if (key && parts.length > 4)
        parts[3] =
          [...parts[3]].slice(0, 2970).join("") + "\n其余内容请在桌面查看。";
      if (key && page) {
        if (this.pageTopic.question) this.resetPageTopic(true);
        else this.pageEpoch++;
      } else this.resetPageTopic();
      const batch = key ? { key, page, topic: this.pageTopic, count: Math.min(4, parts.length) } : undefined;
      const group = {};
      const needsAttention = view.kind === "ask" ||
        (view.kind === "text" && (view.tone === "alarm" || view.tone === "error" || view.options?.length)) ||
        (view.kind === "report" && ["failed", "blocked", "stopped"].includes(view.result));
      const lane = needsAttention ? decisionLane : replyLane;
      for (const [index, part] of parts.slice(0, 4).entries()) {
        void this.enqueue(
          textItem(part),
          this.context,
          undefined,
          (server) =>
            limited(this.messages, server, {
              ref,
              ...(key ? { followKey: key } : {}),
              ...(page && index === 0 ? { page } : {}),
            }),
          { delivery: batch ? { batch, index } : undefined, lane, group },
        );
      }
      if (parts.length > 4 && !batch)
        void this.enqueue(textItem("其余内容请在桌面查看。"), this.context, undefined, undefined, { lane, group });
      return;
    }
    this.resetPageTopic();
    for (const line of view.lines ?? [view]) {
      const target = line.itemId,
        prev = this.pending.get(target);
      if (
        this.closed.get(target) === "final" ||
        (!line.final && this.closed.has(target))
      )
        continue;
      const grant = target.startsWith("grant:");
      const actions = line.options
        .map((o) => o.action)
        .filter((a) => grant ? [...grantWords.values()].includes(a) : a === "allow" || a === "deny");
      const summary = [
        line.taskLabel,
        operation(line.title, line.body),
        line.reason,
        { high: "高风险", medium: "中等风险", low: "低风险" }[line.risk],
      ]
        .filter(Boolean)
        .join("\n");
      if (
        line.final ||
        (grant ? !actions.some((a) => a.startsWith("grant-")) : !actions.includes("allow")) ||
        !actions.includes("deny")
      ) {
        this.pending.delete(target);
        if (line.final) {
          const notify =
            prev?.attempted || this.closed.get(target) === "answered";
          limited(this.closed, target, "final");
          if (notify) void this.note(line.title + " · " + line.final);
        } else void this.note(summary + "\n请在桌面处理。");
        continue;
      }
      // Presentation can collapse different source fields into the same text.
      // A changed operation must retire its old quote and one-use code.
      const voiceReady = !!(line.title?.trim() || line.body?.trim()) &&
        line.options.every((o) => actions.includes(o.action) || o.action === "skip");
      const version = digest(
        JSON.stringify([
          line.taskLabel,
          line.title,
          line.body,
          line.reason,
          line.risk,
          voiceReady,
          actions,
        ]),
      );
      if (prev?.version === version && prev.until > this.now()) continue;
      this.pending.delete(target);
      if (summary.length > 2800 || /… \d+ more lines/.test(summary)) {
        void this.note("审批内容过长，请在桌面核对完整操作。");
        continue;
      }
      const p = {
        target,
        version,
        revised: !!prev,
        voiceReady,
        summary,
        actions,
        ref,
        grant,
        until: this.now() + (grant ? 300000 : 3600000),
      };
      this.pending.set(target, p);
      this.offer(p);
    }
  }
  // A local Channel.send ref is not a delivery receipt. Do not replay a
  // discovery after restart or wait for the owner's next contact to send it.
  async sendDiscovery(text, current) {
    const context = this.context;
    const valid = () => context === this.context && this.live() && current();
    if (!context?.token || !valid()) return { status: "unavailable" };
    let accepted = false;
    let serverId;
    await this.enqueue(textItem(text), context, valid, (id) => { serverId = id; }, {
      delivery: { accepted: () => { accepted = true; } },
    });
    if (!accepted) return { status: "unknown" };
    return { status: "accepted", ...(serverId ? { serverId } : {}) };
  }

  async send(view, opts = {}) {
    const ref = {
      channelId: this.id,
      id: opts.key ? digest(opts.key) : randomUUID(),
    };
    if (opts.key?.startsWith("follow:")) {
      const update = this.followUps?.current().find((u) => u.key === opts.key);
      if (update?.status === "pending" && this.live() && this.context)
        this.render(ref, view, update);
      return ref;
    }
    if ((!this.live() || !this.context) && view.kind !== "item") return ref;
    if (opts.key && this.io && !this.io.store.reserveNative(ref.id, this.now()))
      return ref;
    this.render(ref, view);
    return ref;
  }
  async update(ref, view) {
    if (ref.channelId !== this.id || view.kind === "board") return;
    if (
      (view.kind === "ask" && view.final !== undefined) ||
      (view.kind === "text" && view.chosen !== undefined)
    )
      return;
    this.render(ref, view);
  }
  async pin() {
    /* Personal Weixin has no board pin operation. */
  }
}

export function createNativeChannel({
  home,
  binding,
  prior,
  session,
  overBudget,
  pages,
  batchAnswer,
  titleQuery,
  windowCapture,
}) {
  const root = dirname(home);
  const dir = join(root, "Library/Application Support/MiniHarness-Lulu-Weixin");
  return new WeixinChannel({
    followUpScope: binding,
    traceProgress:
      process.env.LULU_WEIXIN_PROGRESS_TRACE === "1"
        ? (event) => console.error("[weixin-progress]", JSON.stringify(event))
        : undefined,
    batchAnswer,
    titleQuery,
    windowCapture,
    overBudget,
    pages,
    status(state) {
      try {
        const path = join(root, "native-weixin.json");
        writeFileSync(
          path + ".tmp",
          JSON.stringify({ session, state, at: Date.now() }),
          { mode: 0o600 },
        );
        renameSync(path + ".tmp", path);
      } catch {
        /* A missing heartbeat is shown as disconnected. */
      }
    },
    open() {
      const path = prior || join(dir, "channel.sqlite");
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (!st?.isFile() || st.uid !== process.getuid() || st.mode & 0o077)
        throw new InvalidBinding();
      const store = openState(dirname(path));
      const valid = () => {
        try {
          const a = store.get();
          return (
            !!a &&
            !!a.token &&
            join(root, previewName(a)) === home &&
            desktopLink(home, a) === binding &&
            readFileSync(join(dir, "desktop.link"), "utf8") === binding
          );
        } catch {
          return false;
        }
      };
      // listen checks the link before polling and owns closing the store.
      return { store, valid };
    },
  });
}
