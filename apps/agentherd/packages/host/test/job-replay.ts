// A synthetic response in the Tencent reader's wire format. No transport,
// personal model, live vacancy or prewritten invitation is involved.
import type { Completer, Store } from "@agentherd/core";
import { discoveryOriginal } from "../src/discovery-source.ts";

export const intent = "我想找 Java 后端实习，做 Agent 工具调用";
export const post = {
  PostId: "999999999999999999999",
  RecruitPostName: "Java 后端开发实习生",
  LocationName: "武汉",
  Responsibility: "用 Java 开发 Agent 工具调用服务",
  Requirement: "要求连续实习三个月",
};
export const assessment = {
  decision: "digest",
  fact: post.Responsibility,
  requirement: post.Requirement,
  relevance: intent,
  reason: "这份后端实习能做你想尝试的工具调用。",
  unknown: "还不知道你的时间能否满足要求。",
};
export function jobChat(location: string) {
  return [
    ["南京这几个实习都写 AI，看不出进去要干啥。", "光看标题确实分不出来。你想做哪一块？"],
    [intent, "那就看是让你写工具接口，还是只调现成的。地点只看南京吗？"],
    [location, "好。再碰到写得含糊的，发我看看，我帮你一起挑。"],
  ] as const;
}

// Worker-only fixtures have no desktop. The pet replay sends each turn
// through the local channel instead.
export function seedJob(db: Store, location: string) {
  for (const [text, reply] of jobChat(location)) {
    db.addHerderTurn("owner", text);
    db.addHerderTurn("herder", reply);
  }
}

export function replayJob(
  fields: Record<string, unknown> = {},
  changes: Record<string, unknown> = {},
  search = intent,
) {
  const requests: string[] = [];
  const replies: string[] = [];
  const read = discoveryOriginal((s) => s, {
    resolve: async () => ["1.1.1.1"],
    fetch: async (input) => {
      const url = new URL(String(input));
      requests.push(url.pathname);
      if (url.hostname === "careers.tencent.com") {
        if (url.pathname.endsWith("/Query"))
          return Response.json({ Code: 200, Data: { Count: 1, Posts: [{ PostId: post.PostId }] } });
        if (url.pathname.endsWith("/ByPostId") && url.searchParams.get("postId") === post.PostId)
          return Response.json({ Code: 200, Data: { ...post, ...fields } });
      }
      throw Error("unexpected lookup");
    },
  });
  const complete: Completer = async (_, raw) => {
    const data = JSON.parse(raw);
    const reply = JSON.stringify(
      data.original
        ? { ...assessment, ...changes }
        : {
            index: data.sources.find((s: { source: string }) => s.source === "腾讯招聘 · 后端开发")
              .index,
            refs: [data.clues.find((c: { text: string }) => c.text === search).ref],
            question: "有能做工具调用的 Java 后端实习吗？",
            validUntil: new Date(Date.now() + 2 * 86400000).toISOString(),
          },
    );
    replies.push(reply);
    return reply;
  };
  return { read, complete, requests, replies };
}
