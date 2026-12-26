// Private window metadata never becomes a model result, task or recovery entry.
import { createHash, randomUUID } from "node:crypto";
import { uploadWindow } from "./media.mjs";
import { MessageItemType as Type } from "./node_modules/@tencent-weixin/openclaw-weixin/dist/src/api/types.js";

const expired = "单窗确认已失效，未执行。请重新指定应用窗口。";
const ask = "没有截图。请告诉我要截哪个应用的窗口，只能截一个窗口并发回本人微信。";
const failed = "无法核实原窗口，未改截其他窗口。请检查 Mac 后重新发起。";
const changed = "窗口已关闭或发生变化，未截图。请重新指定。";
const textItem = (text) => ({ type: Type.TEXT, text_item: { text } });
const captureWords = /截图|截屏|截取|截.{0,12}(?:给我|图|窗口|发我|一下|一张)|(?:窗口|画面|屏幕).{0,12}(?:截|给我|发我|捎回|快照)|screen ?shot/iu;
const full = /全屏|整个?(?:桌面|屏幕)|全部窗口|所有窗口|full.?screen|entire (?:screen|desktop)/iu;
const advice = /如何|怎么|能截图吗|能截屏吗|可以截图吗|步骤|教程|方法|网页预览|网页.{0,6}预览|how (?:do|can|to)/iu;
const restricted = /(?:不要|先别|别|不用|不许|禁止|不想|取消|停止|假如|如果|他说|她说|转发|发给(?:别人|他|她|同事|朋友|群)|发到群|发给我(?:的)?(?:朋友|同事)|聊天记录|消息内容|会话内容|最后一条|正文|剪贴板)/u;
const elsewhere = /(?:发给|传给|寄给|转给|寄到|发到|传到|发往|分享给)(?!我(?:的?微信|本人|看看|看下|瞧瞧|手机|一下|[吧啊哦呀吗！。？，、,.!? ]|$)|本人(?:的?微信|手机|[吧啊哦呀吗！。？，、,.!? ]|$))|(?:群里|群聊|工作群|朋友圈|收件人|邮箱)/u;
const generic = /^(?:电脑|屏幕|桌面|应用|窗口|界面|显示器|全屏|mac|macbook|desktop|screen|window)$/iu;
const ownerChoice = /^(?:选|我要|就选)?(?:截图|截屏|窗口|单窗)(?:那件|那项|那个|这一项|这件|这项)$/u;

export class WindowRequests {
  proposals = new WeakMap();
  deliveries = new Set();
  async settled() {
    await Promise.all([...this.deliveries]);
  }
  constructor(channel) { this.channel = channel; }
  clear() {
    this.choice = undefined;
    this.running?.abort();
    for (const [key, p] of this.channel.pending) if (p.window) this.channel.pending.delete(key);
  }
  current(snapshot) {
    const c = this.channel;
    if (!c.live() || snapshot.io !== c.io || c.now() >= snapshot.until) return false;
    const a = c.io.store.get();
    return a.owner === snapshot.owner && a.bot === snapshot.bot && a.since === snapshot.since;
  }
  attach(message, text, at) {
    const c = this.channel;
    const context = c.context;
    const { owner, bot, since } = c.io.store.get();
    const snapshot = { owner, bot, since, at, io: c.io, until: at + 300000 };
    // This is a side-effect fence, not an app parser. The Herder decides
    // what the owner means, and can propose only words in this exact input.
    const visual = captureWords.test(text);
    const adviceOnly = visual && advice.test(text);
    const expected = visual && !adviceOnly;
    if (expected) this.clear();
    let consumed = false;
    this.proposals.set(message, {
      expected, adviceOnly,
      propose: async (app) => {
        if (consumed || c.context !== context || !this.current(snapshot) || c.now() - at >= 60000) return;
        consumed = true;
        if (adviceOnly)
          return c.note("在 Mac 上可按 ⇧⌘4，再按空格选择窗口。也可以告诉我应用名称，核对并同意后再截取一个窗口。");
        if (full.test(text)) return c.note("只能截取指定应用的一个窗口，不能截取整个屏幕或桌面。");
        if (!visual || restricted.test(text) || elsewhere.test(text))
          return c.note("没有截图。单窗截图需要本人另行确认，只能发回本人微信。");
        if (typeof app !== "string" || !app.trim() || app !== app.trim() ||
            !text.includes(app) || generic.test(app) || app.length > 96 || /[\/\\\p{C}\p{Zl}\p{Zp}]/u.test(app))
          return c.note(ask);
        // Fence a redelivered original with a different network envelope.
        const key = createHash("sha256").update(JSON.stringify(["window", bot, owner, since, at, text])).digest("hex");
        if (!c.io.store.claim(key, at)) return;
        c.io.store.receipt(key, "handled");
        this.clear();
        const request = { ...snapshot, app };
        const result = await this.list(request);
        if (c.context !== context || !this.current(request)) return;
        if (!result.windows) return c.note(result.error);
        const windows = result.windows;
        if (windows.length === 1) return this.offer(request, windows[0]);
        const rows = windows.map((item, i) => (i + 1) + ". " + item.label);
        const epoch = c.speech.epoch + 1;
        return c.enqueue(textItem(["「" + app + "」有多个窗口。请先选第几个，选择不会截图。", ...rows].join("\n")),
          context, () => c.context === context && this.current(request), (server) => {
            if (c.speech.epoch === epoch && !c.messages.has(server))
              this.choice = { request, windows: [...windows], server, at: c.now(), epoch };
          });
      },
    });
  }
  async list(request, signal) {
    try {
      const r = await this.channel.windowCapture.list(request.app, signal);
      if (!r.error && r.windows?.length > 0 && r.windows.length <= 9) return r;
      return { error: r.error ?? changed };
    } catch { return { error: failed }; }
  }
  offer(request, item) {
    const c = this.channel;
    if (!this.current(request)) return;
    const target = "window:" + randomUUID();
    const p = {
      target, ref: { channelId: c.id, id: target }, window: { ...request, id: item.id, label: item.label },
      summary: "仅截取「" + request.app + "」的这个窗口（" + item.label +
        "）。确认后截取当时画面一次，发回本人微信。可能包含私聊，发出后无法撤回。",
      voiceReady: true, actions: ["allow", "deny"], until: request.until,
    };
    c.pending.set(target, p);
    c.offer(p);
    return c.queue;
  }
  async answer({ text, previous, verified, quoted, hasQuote, at, intent }) {
    const c = this.channel;
    const selection = this.choice;
    this.choice = undefined;
    const context = c.context;
    const withdraw = /(?:取消|撤销|停止|放弃|不用|不要|别)(?:这次|本次|当前|刚才的|那个|这个)?(?:窗口|单窗)?(?:截图|截屏|截取|截了)/u.test(text);
    const revise = withdraw || /(?:别|不要|不许|先不|不准|不用)(?:再)?(?:截|发|传|拍|回传)|(?:改|换|转)(?:为|成)?(?:发给|发到|寄给|传给)|只截不发/u.test(text);
    const deny = intent.kind === "deny" || intent.kind === "revise" || revise;
    if (this.running && verified && !hasQuote && deny && (revise || !c.pending.size)) {
      this.running.abort();
      await c.note("已停止后续截图和发送步骤。已发出的图片无法撤回，请核对微信。");
      return true;
    }
    if (selection && verified && deny && (!hasQuote || quoted === selection.server)) {
      await c.note("已取消单窗选择，未截图。");
      return true;
    }
    if (selection && (intent.kind === "select" || quoted === selection.server || /^[1-9]$/u.test(text))) {
      const item = selection.windows[(intent.index ?? Number(text)) - 1];
      if (!verified || at <= selection.at || !item || !this.current(selection.request) ||
          (hasQuote ? quoted !== selection.server : c.speech.epoch !== selection.epoch + 1)) {
        await c.note(expired);
        return true;
      }
      const result = await this.list(selection.request);
      if (c.context !== context || !this.current(selection.request)) return true;
      if (result.windows?.some((row) => row.id === item.id && row.label === item.label))
        await this.offer(selection.request, item);
      else await c.note(result.error ?? changed);
      return true;
    }
    const open = [...c.pending.values()].filter((p) => c.current(p));
    const window = open.find((p) => p.window);
    if (!window) return false;
    const ref = quoted && c.messages.get(quoted);
    const named = ownerChoice.test(text);
    const original = quoted && window.server === quoted && ref?.display === window.display;
    const selected = quoted && ref?.selection && ref.selection === window.display && at > ref.at;
    const focused = c.speech.target(previous, open, at, intent) === window;
    const affirmative = intent.kind === "allow" || intent.kind === "send";
    if (!original && !selected && !named && !((affirmative || deny || intent.kind === "select") && !hasQuote))
      return false;
    // A current withdrawal must also retire an offer still waiting for
    // a receipt. No receipt can make a withdrawal into a positive decision.
    if (verified && !hasQuote && deny && (withdraw || open.length === 1 || focused) &&
        at >= window.window.at) {
      await c.decide(window, "deny", window.window);
      return true;
    }
    if (!verified || !window.server || !(window.shownAt < at) ||
        c.messages.get(window.server)?.display !== window.display ||
        (hasQuote && !original && !selected)) {
      await c.note(expired);
      return true;
    }
    if (!hasQuote && (named || (intent.kind === "select" && focused))) {
      await c.speechQuestion("请确认这项操作，尚未执行。\n" + window.summary, open, window);
      return true;
    }
    if (!hasQuote && !focused && !(deny && open.length === 1)) {
      if (open.length > 1) return false; // Let the shared speech picker list all current operations.
      await c.note("请引用完整的单窗确认消息，尚未截图。");
      return true;
    }
    if (!affirmative && !deny) {
      await c.note("尚未截图。请引用单窗确认消息，明确同意或拒绝。");
      return true;
    }
    await c.decide(window, deny ? "deny" : "allow", window.window);
    return true;
  }
  finish(p, action) {
    if (action !== "allow") return this.channel.note("已取消这次单窗截图，未发送。");
    // Do not hold the incoming poll while checking the window or uploading.
    // A later owner cancellation can still stop work that has not left the Mac.
    const delivery = this.deliver(p)
      .catch(() => this.channel.status("send-error"))
      .finally(() => this.deliveries.delete(delivery));
    this.deliveries.add(delivery);
  }
  async deliver(p) {
    const c = this.channel;
    const w = p.window;
    const context = c.context;
    const controller = new AbortController();
    this.running = controller;
    const signal = AbortSignal.any([controller.signal, c.controller.signal]);
    const current = () => !signal.aborted && c.context === context && this.current(w);
    let data;
    let sending = false;
    try {
      if (!current()) return;
      const found = await this.list(w, signal);
      if (!current()) return;
      if (!found.windows?.some((item) => item.id === w.id && item.label === w.label))
        return c.note(found.error ?? changed);
      const image = await c.windowCapture.capture(w.app, w.id, signal);
      data = image.data;
      if (!current()) return;
      if (!data) return c.note(image.error ?? failed);
      sending = true;
      const wire = await uploadWindow({ api: c.api, account: c.io.store.get(), data, current, signal });
      if (!current()) return;
      const receipt = await c.enqueue(wire, context, current);
      if (!receipt && current()) await c.note("截图发送结果不明，请先核对微信。不会自动重发。");
    } catch {
      if (current()) await c.note(sending ? "截图发送结果不明，请先核对微信。不会自动重发。" : failed);
    } finally {
      data?.fill(0);
      if (this.running === controller) this.running = undefined;
    }
  }
}
