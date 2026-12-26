// A model may propose pickup and point to words the owner used. Require a
// first-person request and account for the *whole* utterance independently.
// A name can narrow a valid choice, never stand in for a request to send.
const compact = (s: string) =>
  s
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[ \t]+/gu, "");
const unsafe =
  /[\p{C}?!？“”「」"'<>/\\:;,，、]|(?:别|不|没|停|撤|拒|禁止|取消|算了|等等|稍后|先放|如果|假如|要是|怎么|如何|是否|可以吗|能否|说|问|转发|他|她|它们|同事|群里|朋友|别人|之前|旧版|原先|上次|截图|屏幕|窗口|预览|代码|源码|链接|邮箱|邮件)/iu;
const direction =
  /(?:发(?:送)?|传|寄|递|回传|推送)(?:一份|一下|过来)?(?:给|到)?我(?:的?微信(?:上|里)?)?|给我|让我(?:看|瞧)|我(?:想要|要|想看|想收)/u;
// No unknown qualifier may disappear merely because there is just one page.
const contextWord =
  /^(?:请|麻烦|帮忙|劳驾|帮我|就|直接|再|重新|先|现在|把|将|刚(?:才|刚)?|最新|当前|这|那|一|个|件|份|版|张|页|的|改好|修改好|做好|做完|生成好|完成|改完|成品|结果|网页|页面|html|文件|原件|附件|看一看|看看|看下|看一下|看|瞧瞧|瞧|一下|一次|一遍|次|遍|过来|吧|呀|哈|啊|啦|谢谢)/iu;
function described(s: string) {
  while (s) {
    const token = contextWord.exec(s)?.[0];
    if (!token) return false;
    s = s.slice(token.length);
  }
  return true;
}

export function ownerPageRequest(
  words: string,
  choosing: boolean,
  targetWords?: string,
): "request" | "choice" | undefined {
  if (words.length > 140 || (targetWords !== undefined && typeof targetWords !== "string")) return;
  let s = compact(words).replace(/[。.!！]$/u, "");
  if (!s || unsafe.test(s)) return;
  // "Give me the revised one" requests an object. "Revise it for me"
  // requests work, even if the model copied part of that work as a title.
  if (
    /(?:改好|修改好|做好|做完|生成好|完成|改完)(?!的|那份|这份)/u.test(s) ||
    /(?:给我|我要|我想要)(?:改|修改|创建|做|写|生成|完成|编辑|检查)(?!好的)/u.test(s)
  )
    return;
  const target = targetWords && compact(targetWords);
  if (targetWords !== undefined) {
    if (!target || target.length > 45 || !s.includes(target) || direction.test(target)) return;
    s = s.replace(target, "");
  }
  const send = direction.exec(s);
  if (send) {
    const rest = s.replace(send[0], "");
    if (described(rest) && (rest || target || /发|传|寄|递/u.test(send[0]))) return "request";
    return;
  }
  if (choosing && target && described(s)) return "choice";
}

export function pageChoice(
  pages: readonly { title: string }[],
  targetWords: string,
  choosing: boolean,
): number | undefined {
  const target = compact(targetWords);
  if (!target || unsafe.test(target)) return;
  const ordinal = /^第([一二三四五1-5])(?:个|页|份)?$/u.exec(target);
  if (choosing && ordinal) {
    const pos = "一二三四五".indexOf(ordinal[1] ?? "");
    const index = pos < 0 ? Number(ordinal[1]) - 1 : pos;
    return index < pages.length ? index : undefined;
  }
  if (target.length < 2 || described(target)) return;
  const matches = pages.flatMap((p, i) => (compact(p.title).includes(target) ? [i] : []));
  return matches.length === 1 ? matches[0] : undefined;
}
