// Only an explicit work statement can become cross-channel context. Never import a chat log.
const area = "(短剧|营销|小游戏|项目开发|求职)";
const teach = new RegExp(
  "^(?:以后|今后|往后)(?:帮我)?(?:分析|评估|做)" +
    area +
    "(?:剧本|方案)?(?:时)?[，,]?(?:都)?(?:按照|按|依照)(.{2,145}?)(?:来分析|分析|来做|执行)[。！!]?$",
  "u",
);
const habit = new RegExp(
  "^我(?:平时|一般|通常|一直)?(?:分析|做|写)" +
    area +
    "(?:时|的时候)?[，,]?(?:更喜欢|偏好|习惯|希望)(.{2,130})$",
  "u",
);
const progress = new RegExp(
  "^(?:我)?(?:最近|这阵子|这段时间|目前|这几天|近来)(?:一直|主要|都)?在(?:忙|搞|做|研究|筹备|负责)" +
    area +
    "(?=.{2,240}$)(?!项目[，,]?(?:目前|以后|现在|已经))[^\n]*$",
  "u",
);
const again =
  /^(?:请|帮我)?(?:按|用|沿用)上次的([\p{L}\p{N}_-]{0,24}?)(?:方法|流程|方式)(?:[，,：:]|继续|分析|处理)([\s\S]+)$/u;
const follow =
  /^(?:接着聊|继续上个话题|接着上次的话题|继续刚才的话题|刚才那(?:几|两|三|四|五|六|七|八|九|十|\d+)个)[，,：:]?([\s\S]*)$/u;
export function workIntent(text: string) {
  const s = text.trim();
  const query =
    /^(?:你还记得)?我(?:的|做)(短剧|营销|小游戏|项目开发|求职)(?:的)?(?:工作背景|目标市场|工作偏好)(?:是什么|是哪里|有哪些|吗)?[？?]?$/u.exec(
      s,
    );
  if (query) return { kind: "recall", name: query[1] } as const;
  const f = follow.exec(s);
  if (f) return { kind: "follow", body: f[1] || "总结进展和下一步" } as const;
  const r = again.exec(s);
  if (r) return { kind: "reuse", name: r[1], body: r[2]?.trim() || "" } as const;
  if (
    /[?？“”「」"'\n]|(?:这次|仅限|假设|如果|举例|比如|取消|不要记|不想|不用|能否|是否)|(?:吗|呢|么)[。！!]?$/u.test(
      s,
    )
  )
    return;
  if (/(?:密码|密钥|验证码|手机号|身份证|银行卡|地址|客户|隐私|保密|https?:|@|\d{6})/iu.test(s))
    return;
  const t = teach.exec(s);
  if (t) return { kind: "teach", name: t[1], body: t[2] } as const;
  const h = habit.exec(s);
  if (h) return { kind: "habit", name: h[1], body: h[2] } as const;
  const p = progress.exec(s);
  if (
    p &&
    /(?:主要|重点|面向|市场|目标|受众|偏好|喜欢|习惯|风格)/u.test(s) &&
    !/(?:请你|帮我|你觉得|告诉我|给我|发给|不要|别记|不记|无需保存|他说|她说)/iu.test(s)
  )
    return { kind: "work", name: p[1], body: s } as const;
}
