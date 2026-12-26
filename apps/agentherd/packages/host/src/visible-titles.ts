// Only direct, explicit owner input reaches the native helper. Both transports
// return its result privately, before normal conversation storage and echo.
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { redact } from "@agentherd/rules";

const unable = "无法核实豆包当前的会话列表，已停止检查。请在 Mac 上确认页面可见。";
const refused = "未读取。这里只能列出豆包当前可见的会话名，不能读取消息或改用其他方式查询。";
const run = promisify(execFile);
async function nativeRead(): Promise<unknown> {
  const helper = fileURLToPath(new URL("../../../../trial/LuluTitles", import.meta.url));
  if (
    process.platform !== "darwin" ||
    !helper.endsWith(".app/Contents/Resources/trial/LuluTitles") ||
    (await realpath(helper)) !== helper
  )
    return { state: "unsupported" };
  const { stdout } = await run(helper, ["titles"], {
    timeout: 5000,
    maxBuffer: 16384,
    env: { PATH: "/usr/bin:/bin" },
  });
  return JSON.parse(stdout);
}
function format(snapshot: unknown): string {
  if (!snapshot || typeof snapshot !== "object" || !("state" in snapshot)) return unable;
  switch (snapshot.state) {
    case "locked":
      return "Mac 已锁屏，请解锁并让豆包会话列表保持可见。";
    case "denied":
      return "缺少辅助功能权限。请回到 Mac，从噜噜的「检查 Mac 权限」打开设置并复查。";
    case "wrong-app":
      return "请让豆包会话列表保持在 Mac 前台，再从已配对的微信发送查询。";
    case "unsupported":
      return "当前豆包版本尚未确认能单独读取会话名，已停止检查。";
    case "empty":
      return Object.keys(snapshot).sort().join(",") === "app,field,state,visible" &&
        "app" in snapshot &&
        snapshot.app === "com.bot.pc.doubao" &&
        "field" in snapshot &&
        snapshot.field === "conversation-title" &&
        "visible" in snapshot &&
        snapshot.visible === true
        ? "豆包当前列表没有可见会话。"
        : unable;
    case "ok":
      break;
    default:
      return unable;
  }
  if (
    Object.keys(snapshot).sort().join(",") !== "app,field,rows,state,visible" ||
    !("app" in snapshot) ||
    snapshot.app !== "com.bot.pc.doubao" ||
    !("field" in snapshot) ||
    snapshot.field !== "conversation-title" ||
    !("visible" in snapshot) ||
    snapshot.visible !== true ||
    !("rows" in snapshot) ||
    !Array.isArray(snapshot.rows) ||
    snapshot.rows.length > 50
  )
    return unable;
  const names: string[] = [];
  for (const row of snapshot.rows) {
    if (
      !row ||
      typeof row !== "object" ||
      Object.keys(row).length !== 1 ||
      typeof row.title !== "string" ||
      !row.title.trim() ||
      row.title.length > 160 ||
      /[\p{C}\p{Zl}\p{Zp}]/u.test(row.title) ||
      redact(row.title) !== row.title
    )
      return unable;
    names.push(`${names.length + 1}. ${row.title.trim()}`);
  }
  if (!names.length) return unable;
  const result = ["豆包当前可见的会话", ...names].join("\n");
  return result.length <= 2600 ? result : unable;
}

const privateFollowUp =
  /(?:^继续[。！？!?]?$|截一张图|把它们|这些标题|上面这些|上述会话|最后一条|正文|截[屏图]|会话内容|本地记录|聊天记录|消息内容|消息预览|上条消息|继续查|换种方式|换个办法|展开看看|打开第|点开)/u;

type PageContext = {
  updates: readonly {
    id: string;
    taskId?: string;
    change: string;
    pageVersion?: string;
    key: string;
  }[];
  quotedKey?: string;
};

// This only removes a false privacy match. It cannot select a task, dispatch it, or approve a write.
function preservesPageBody(text: string, context?: () => PageContext | undefined): boolean {
  if (!context || /[\p{C}\p{Zl}\p{Zp}]/u.test(text)) return false;
  const words = text.replace(/\s+/gu, "");
  if (!words.includes("正文")) return false;
  if (
    /(?:会话|消息|对话|聊天|记录|上面|它们|这些|那些|截图|截屏|条|预览|打开|点开|发送|发给|发我|发来|读|念|转发|复制|内容|贴出|显示|列出|看看|查看|查一下)/u.test(
      words,
    )
  )
    return false;
  const rest = words.replace(
    /(?:(?:别|不要|不用|不许|不必|禁止|不能)(?:再|去)?(?:改动?|修改|碰|动|更改|调整|变更)(?:页面的?)?正文|正文(?:还是原样|(?:保持|维持)?(?:原样|不变)|(?:一个字|字一个|一个标点|字)?(?:也|都)?(?:别|不要|不用|不许|不能|不)(?:改动?|修改|动|碰|更改)))/u,
    "",
  );
  if (
    rest === words ||
    privateFollowUp.test(rest) ||
    !/(?:标题|字号|字体|颜色|样式|页眉|布局)/u.test(rest)
  )
    return false;
  try {
    const page = context();
    if (!page || (!page.quotedKey && !/(?:网页|页面|[\p{L}\p{N}]{2,}页|\.html?\b)/iu.test(rest)))
      return false;
    return page.updates.some(
      (u) =>
        !!u.taskId &&
        u.id === `task:${u.taskId}` &&
        u.change === "done" &&
        !!u.pageVersion &&
        /^[a-f0-9]{64}$/u.test(u.pageVersion) &&
        (!page.quotedKey || u.key === page.quotedKey),
    );
  } catch {
    return false;
  }
}

export function titleQuery(read: () => Promise<unknown> = nativeRead) {
  // Remember only that a private query happened, never a returned title.
  let recent = false;
  return async (
    text: string,
    direct = true,
    page?: () => PageContext | undefined,
  ): Promise<string | undefined> => {
    const words = text.trim().replace(/\s+/gu, "");
    const candidate =
      /(?:豆包|doubao)/iu.test(words) && /(?:会话|聊天|对话|标题|消息列表)/u.test(words);
    if (
      /^(?:如何|怎么|为什么|介绍一下|解释一下)/u.test(words) &&
      !/(?:我的|当前|可见|帮我|读取|列出|截图|消息内容)/u.test(words)
    )
      return;
    if (!candidate) {
      if (recent && preservesPageBody(text, page)) return;
      if (recent && privateFollowUp.test(words)) return refused;
      recent = false;
      return;
    }
    recent = true;
    if (
      !direct ||
      /[\p{C}\p{Zl}\p{Zp}]/u.test(text) ||
      !/^(?:请|麻烦)?(?:你)?(?:帮我|给我)?(?:看一下|看看|查看|查一下|查查|列出来?|显示|告诉我|获取|读取|只看|只列出)?(?:电脑上|Mac上)?(?:豆包|doubao)(?:里|中|上)?的?(?:现在|当前)?(?:可见|显示)?的?(?:所有|全部|有哪些)?(?:会话|聊天|对话)(?:列表)?的?(?:名字|名称|名|标题)(?:有哪些|是什么|列出来|发给我)?[。！？?！]?$/iu.test(
        words,
      )
    )
      return refused;
    try {
      return format(await read());
    } catch {
      return unable;
    }
  };
}
