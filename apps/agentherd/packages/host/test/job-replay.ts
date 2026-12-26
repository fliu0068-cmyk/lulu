// A synthetic response in the Tencent reader's wire format. No transport,
// personal model, live vacancy or prewritten pet line is involved.
import type { Completer, Store } from "@agentherd/core";
import { discoveryOriginal } from "../src/discovery-source.ts";

export const intent = "我在找 Java 后端实习，想做 Agent 工具调用";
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
export function seedJob(db: Store, location: string) {
  db.addHerderTurn("owner", "我在课程项目里做过 Java 接口。");
  db.addHerderTurn("owner", intent);
  db.addHerderTurn("owner", location);
}

export function replayJob(
  fields: Record<string, unknown> = {},
  changes: Record<string, unknown> = {},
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
            refs: ["turn:2"],
            question: "有能做工具调用的 Java 后端实习吗？",
            validUntil: new Date(Date.now() + 2 * 86400000).toISOString(),
          },
    );
    replies.push(reply);
    return reply;
  };
  return { read, complete, requests, replies };
}
