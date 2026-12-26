// A deliberately small vocabulary for the offline internship replay. Unknown
// wording cannot justify an interruption. No owner text leaves this check.
import type { Clue } from "./discovery-context.ts";
import type { Candidate } from "./discovery-planner.ts";
import type { Original } from "./discovery-source.ts";

export interface JobDemo {
  /** Only the offline pet supplies this. Never read or retain the draft text. */
  draft?: () => { active: boolean; at: number };
  compared: (comparison: {
    kind: "match" | "conflict" | "uncertain";
    id: string;
    version: string;
    requested: string;
    location: string;
  }) => void;
}

export function matchDemoJob(
  demo: JobDemo,
  candidate: Candidate,
  original: Original,
  recent: Clue[],
  relevance: string,
  duty: string,
): "conflict" | { invitation: string } | undefined {
  const job = original.opportunity;
  if (
    job?.kind !== "job" ||
    candidate.source.topic !== "jobs:tencent" ||
    !/^jobs:tencent:[1-9]\d{0,20}$/.test(original.id) ||
    original.url !==
      "https://careers.tencent.com/jobdesc.html?postId=" + original.id.split(":").at(-1)
  )
    return;

  // The planner may cite an old turn. Look at newer constraints even when
  // they are absent from its basis. SQLite can timestamp two turns alike.
  const turns = recent
    .filter((c) => c.role === "owner")
    .sort((a, b) => b.at.localeCompare(a.at) || Number(b.ref.slice(5)) - Number(a.ref.slice(5)));
  const index = turns.findIndex(
    (turn) =>
      turn.text.includes(relevance) &&
      candidate.basis.some((c) => c.role === "owner" && c.ref === turn.ref && c.at === turn.at),
  );
  if (index < 0) return;
  const intent =
    /^我(?:正在|在|想)找\s*(Java|Python|Go)\s*后端(?:开发)?实习[，,]\s*想?做\s*(Agent)\s*工具调用[。！]?$/u.exec(
      turns[index].text,
    );
  if (!intent || !relevance.includes("实习") || !relevance.includes(intent[1])) return;
  const newer = turns.slice(0, index);
  if (
    newer.some((c) => /已投|投过|已申请|不再找|不找实习|只找全职/u.test(c.text)) ||
    /全职|社招|[一二三四五六七八九十\d]+年.*经验/u.test(job.title + job.requirements)
  )
    return "conflict";

  const role = /^(Java|Python|Go)\s*后端(?:开发)?实习生$/u.exec(job.title);
  const task = /^(?:负责)?用\s*(Java|Python|Go)\s*开发\s*Agent\s*(工具调用)服务[。.]?$/u.exec(duty);
  if (
    !role ||
    role[1] !== intent[1] ||
    !task ||
    task[1] !== intent[1] ||
    job.duties !== duty ||
    !/^要求连续实习[一二三四五六七八九十\d]+个月[。.]?$/u.test(job.requirements)
  )
    return;

  let requested: string | undefined;
  let exclusive = false;
  for (const turn of newer) {
    const city =
      /^(?:只看([\p{Script=Han}]{2,4})|([\p{Script=Han}]{2,4})也可以(?:去)?)[。！]?$/u.exec(
        turn.text,
      );
    if (!city) return;
    if (!requested) {
      requested = city[1] ?? city[2];
      exclusive = !!city[1];
    }
  }
  if (!requested || !/^[\p{Script=Han}]{2,4}$/u.test(job.location)) return;
  const { id, version } = original;
  const { location } = job;
  const kind = requested === location ? "match" : exclusive ? "conflict" : "uncertain";
  demo.compared({ kind, id, version, requested, location });
  if (kind === "conflict") return "conflict";
  if (kind !== "match") return;
  return {
    invitation: `刚看到${location}有个 ${task[1]} 后端实习，写明了要给 ${intent[2]} 做${task[2]}。想看看吗？`,
  };
}
