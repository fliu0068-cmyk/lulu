// Owner speech is input, never a model-generated action. Recognize only
// complete decisions. Other speech stays available to ordinary conversation.
export function spokenIntent(text, grants) {
  if (typeof text !== "string" || text.length > 160 || /[\p{C}\p{Zl}\p{Zp}]/u.test(text))
    return { kind: "unclear" };
  const words = text.normalize("NFKC").trim().replace(/[。.!]$/u, "").trim();
  if (/[?？…]|\.\.|(?:他说|她说|别人说|你说|我没说|我说的是|听说|如果|假如|要是|好像|可能|不确定|是否|能不能|可不可以|吗$)/u.test(words))
    return { kind: "unclear" };
  const simple = words.replace(/^(?:嗯|好|行|好的|那好|那么|那就|那)[,、] */u, "");
  if (/^(?:先|还是|这次)?(?:拒绝|不同意|不允许|不批准|取消|别发|别做|别执行|别改|不要发|不要执行|不要做|不发|不做|不行|算了|停止)(?:了|吧)?$/u.test(simple))
    return { kind: "deny" };
  if (/^(?:(?:可以|行|好|好的|同意|没问题)[, ]*)?(?:(?:但(?:是)?|不过|前提是|只要)[, ]*)?(?:先)?(?:别|不要|不许|不能|不准|不用)(?:联网|发给|发送|修改|动|安装|运行|改|写|删|保存|长期|上传).*$/u.test(simple))
    return { kind: "revise" };
  const index = /^(?:我选|选择|选)?第?([1-9一二三四五六七八九])(?:个|项|条)$/u.exec(simple)?.[1];
  if (index) return { kind: "select", index: Number(index) || "一二三四五六七八九".indexOf(index) + 1 };
  if (simple === "发吧") return { kind: "send" };
  if (grants.has(simple)) return { kind: "scope", action: grants.get(simple) };
  if (/^(?:就|只|仅)(?:允许)?(?:本步|本次|这一步|这一次|这步|这次)$/u.test(simple))
    return { kind: "once" };
  if (/^(?:好|好的|行|可以|同意|我同意|确认|允许|批准|没问题|执行吧|开始吧|(?:就)?(?:按(?:照)?(?:这个|这项|这一项|刚才那件|刚才那项|刚才那一项|你说的)|这么|这样)(?:做|办|执行|来)(?:吧)?|(?:可以|好|行|同意)[, ]*(?:就)?(?:这么|这样|按这个|按这一项)(?:做|办|执行|来)(?:吧)?)$/u.test(simple))
    return { kind: "allow" };
  return { kind: "unclear" };
}

export function spokenChoice(intent, actions, summary) {
  const positive = actions.filter((a) => a !== "deny");
  if (intent.kind === "deny" || intent.kind === "revise") return "deny";
  if (intent.kind === "scope") return positive.includes(intent.action) ? intent.action : undefined;
  if (intent.kind === "once") {
    // A one-time reply cannot choose between two different one-time plans.
    const once = positive.filter((a) => a !== "grant-project");
    return once.length === 1 && once[0] === "grant-step" ? once[0] : undefined;
  }
  if (intent.kind === "send" && positive.length === 1 && positive[0] === "allow" &&
      /(?:发送|发给|回传|寄送|send)/iu.test(summary)) return "allow";
  if (intent.kind === "allow" && positive.length === 1) return positive[0];
}

// A server receipt is evidence of an addressed display, not proof the owner
// heard or read it. A new message invalidates a bare "yes" in either direction.
export class SpokenDecisions {
  epoch = 0;
  interrupt() {
    const previous = this.focus;
    this.focus = undefined;
    this.epoch++;
    return previous;
  }
  show(epoch, entries, at, selected, numbered = false) {
    if (epoch === this.epoch) this.focus = { entries, at, selected, numbered };
  }
  target(focus, open, at, intent) {
    if (!focus || at <= focus.at || at - focus.at > 300000 ||
        open.length !== focus.entries.length || open.some((p, i) => p !== focus.entries[i])) return;
    if (intent.kind === "select") return focus.numbered ? open[intent.index - 1] : undefined;
    return focus.selected;
  }
}
