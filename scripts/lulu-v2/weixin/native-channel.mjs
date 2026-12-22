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
import { download, imageExt } from "./media.mjs";
import { nativeTransport } from "./transport.mjs";
import {
  MessageItemType as Type,
  MessageState,
  MessageType,
} from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/api/types.js";

class InvalidBinding extends Error {}

const digest = (s) => createHash("sha256").update(s).digest("hex");
const textItem = (text) => ({ type: Type.TEXT, text_item: { text } });
const serverId = (x) =>
  typeof x === "string" && /^[1-9]\d{0,19}$/.test(x)
    ? x
    : Number.isSafeInteger(x) && x > 0
      ? String(x)
      : undefined;
// The SDK may supply either ID or both. An explicit invalid value cannot be
// dropped in favour of a different field when deciding an approval.
function quoteId(ref) {
  const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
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
const instructions =
  "请引用对应的审批消息回复「同意」或「拒绝」。不能引用时，发送「待审批」查看应急编号。";
const expired =
  "这条审批已失效或无法核对，未执行。发送「待审批」查看当前请求。";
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

// No new permissions are inferred from a quote's text, a partial selection, or a voice transcript.
export class WeixinChannel {
  id = "weixin";
  capabilities = ["free-text", "files"];
  pending = new Map();
  messages = new Map();
  tools = new Map();
  finishedTools = new Map();
  closed = new Map();
  queue = Promise.resolve();
  constructor({
    open,
    api = nativeTransport,
    status = () => {},
    now = Date.now,
    overBudget = () => false,
    batchAnswer,
  }) {
    Object.assign(this, { open, api, status, now, batchAnswer, overBudget });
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
    this.running = this.listen(this.controller.signal);
  }
  async stop() {
    this.controller?.abort();
    this.pending.clear();
    this.messages.clear();
    this.tools.clear();
    this.finishedTools.clear();
    this.context = undefined;
    await this.running;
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
      this.context = { token: m.context_token, run: randomUUID() };
      if (input.tooLong)
        await this.note("消息超过 3000 字，未执行，请分段发送。");
      else {
        // Only unresolved approvals can cross the first contact boundary.
        // Never replay old desktop conversation, reports or closed decisions.
        for (const request of this.pending.values()) this.offer(request);
        await this.route(m, input);
      }
      store.receipt(input.id, "handled");
    } catch {
      store.receipt(input.id, "unknown");
      await this.note("这条消息处理未完成，请先在桌面核对任务状态。");
    }
  }
  async route(m, input) {
    const item = m.item_list[0],
      quote = item.ref_msg;
    const hasQuote = Object.hasOwn(item, "ref_msg");
    const quoted = quoteId(quote);
    const voice = item.type === Type.VOICE;
    const text = (voice ? item.voice_item?.text : input.text)?.trim() ?? "";
    if (voice && (!text || text.length > 3000))
      return this.note("未取得有效语音转写，请用文字发送。");
    if (isSharedCommand(text) || (/^[/／]/u.test(text) && isTopic(text)))
      return this.note("这条旧版指令在微信共享会话中不可用，未发送给模型。");
    const answer = /^(同意|拒绝)(?:\s+([A-F0-9]{8}))?$/i.exec(text);
    if (
      !answer &&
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
        let code;
        do {
          code = randomBytes(4).toString("hex").toUpperCase();
        } while (used.has(code));
        used.add(code);
        p.code = code;
        p.codeUntil = this.now() + 300000;
        await this.enqueue(
          textItem(
            p.summary +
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
    if (answer) {
      if (
        item.type !== Type.TEXT ||
        hasQuote === !!answer[2] ||
        (hasQuote && (!quoted || Object.hasOwn(quote, "partial_text")))
      )
        return this.note(instructions);
      const candidates = open.filter((p) =>
        hasQuote
          ? p.server === quoted
          : p.codeUntil > this.now() && p.code === answer[2].toUpperCase(),
      );
      if (candidates.length !== 1 || !this.live()) return this.note(expired);
      const [p] = candidates;
      const action = answer[1] === "同意" ? "allow" : "deny";
      if (!p.actions.includes(action)) return this.note(expired);
      this.pending.delete(p.target);
      limited(this.closed, p.target, "answered");
      return this.sink({
        kind: "action",
        from: this.owner,
        target: p.target,
        action,
      });
    }
    if (
      this.batchAnswer(text) ||
      /^(?:同意|拒绝|批准|批|允许|allow|deny|approve)(?:\s|[!！。.，,]|$)/i.test(
        text,
      )
    )
      return this.note(instructions);
    if (hasQuote) {
      const linked = quoted && this.messages.get(quoted);
      if (!linked) return this.note("引用已失效，请重新指定任务。");
      if (linked.approval) return this.note(instructions);
      message.replyTo = linked.ref;
    }
    if (this.live()) await this.sink(message);
  }
  // Serialize only network writes. No tool arguments, paths or results go into progress events.
  enqueue(item, context = this.context, current = () => true, receipt) {
    if (!context || !this.live()) return Promise.resolve();
    const work = this.queue.then(async () => {
      if (!this.live() || !current()) return;
      const a = this.io.store.get();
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
      if (server && current()) receipt?.(server);
      return server;
    });
    this.queue = work.catch((error) => {
      if (!this.live()) return;
      if (/^sendMessage ret=-14(?:\s|$)/u.test(error?.message)) {
        this.controller.abort();
        this.status("expired");
      } else {
        this.sendUnconfirmed = true;
        this.status("send-error");
      }
    });
    return this.queue;
  }
  note(text) {
    return this.enqueue(textItem(text));
  }
  progress({ scope, id, name, phase, status }) {
    if (!this.context || !this.live()) return;
    if (phase === "settle") {
      for (const tool of this.tools.values()) {
        if (tool.scope === scope)
          this.progress({
            scope,
            id: tool.id,
            phase: "end",
            status: "unknown",
          });
      }
      for (const [key, owner] of this.finishedTools) {
        if (owner === scope) this.finishedTools.delete(key);
      }
      return;
    }
    const key = JSON.stringify([scope, id]);
    if (phase === "start") {
      if (this.tools.has(key) || this.finishedTools.has(key) || this.tools.size >= 512) return;
      const call = {
        tool_name: /^[a-zA-Z0-9_.-]{1,64}$/.test(name ?? "") ? name : "tool",
        tool_call_id: randomUUID(),
      };
      this.tools.set(key, { scope, id, call, context: this.context });
      void this.enqueue({
        type: Type.TOOL_CALL_START,
        create_time_ms: this.now(),
        is_completed: false,
        tool_call_start_item: call,
      });
    } else {
      const tool = this.tools.get(key);
      if (!tool) return;
      this.tools.delete(key);
      // A duplicate ACP notification must not overwrite a permission decision.
      limited(this.finishedTools, key, scope);
      void this.enqueue(
        {
          type: Type.TOOL_CALL_RESULT,
          create_time_ms: this.now(),
          is_completed: true,
          tool_call_result_item: {
            ...tool.call,
            status: ["completed", "failed", "blocked"].includes(status)
              ? status
              : "unknown",
          },
        },
        tool.context,
      );
    }
  }
  current(p) {
    return this.pending.get(p.target) === p && p.until > this.now();
  }
  offer(p) {
    if (p.queued || !this.current(p) || !this.context || !this.live()) return;
    // Reserve before queueing. Missing receipts never trigger a second write.
    p.queued = true;
    void this.enqueue(
      textItem("待审批 · " + p.summary + "\n" + instructions),
      this.context,
      () => {
        if (!this.current(p)) return false;
        p.attempted = true;
        return true;
      },
      (server) => {
        p.server = server;
        limited(this.messages, server, { ref: p.ref, approval: true });
      },
    );
  }
  // Return the local reference to PetFeed immediately. A slow phone transport must
  // not hold up the desktop card, its timeout or the next decision in the inbox.
  render(ref, view) {
    if (view.kind !== "item") {
      const text = describe(view);
      if (!text) return;
      const parts = text.match(/[\s\S]{1,3000}/gu) ?? [];
      for (const part of parts.slice(0, 4)) {
        void this.enqueue(textItem(part), this.context, undefined, (server) =>
          limited(this.messages, server, { ref }),
        );
      }
      if (parts.length > 4) void this.note("其余内容请在桌面查看。");
      return;
    }
    for (const line of view.lines ?? [view]) {
      const target = line.itemId,
        prev = this.pending.get(target);
      if (
        this.closed.get(target) === "final" ||
        (!line.final && this.closed.has(target))
      )
        continue;
      const actions = line.options.map((o) => o.action);
      const summary = [
        line.taskLabel,
        line.title,
        line.body,
        line.reason,
        { high: "高风险", medium: "中等风险", low: "低风险" }[line.risk],
      ]
        .filter(Boolean)
        .join("\n");
      if (
        line.final ||
        !actions.includes("allow") ||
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
      if (prev?.summary === summary && prev.until > this.now()) continue;
      this.pending.delete(target);
      if (summary.length > 2800 || /… \d+ more lines/.test(summary)) {
        void this.note("审批内容过长，请在桌面核对完整操作。");
        continue;
      }
      const p = { target, summary, actions, ref, until: this.now() + 3600000 };
      this.pending.set(target, p);
      this.offer(p);
    }
  }
  async send(view, opts = {}) {
    const ref = {
      channelId: this.id,
      id: opts.key ? digest(opts.key) : randomUUID(),
    };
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
  batchAnswer,
}) {
  const root = dirname(home);
  const dir = join(root, "Library/Application Support/MiniHarness-Lulu-Weixin");
  return new WeixinChannel({
    batchAnswer,
    overBudget,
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
