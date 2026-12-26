// This is the only Host entry point for the internship replay. It owns a
// fresh profile and never starts a transport, discovers credentials or uses
// a configured model. The caller owns the test clock and fixture teardown.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeConfig } from "../src/config.ts";
import type { JobDemo } from "../src/discovery-job-demo.ts";
import { Host } from "../src/host.ts";
import { withLocalBinding } from "../src/local-channel.ts";
import { jobChat, replayJob } from "./job-replay.ts";

export function jobDemo(location: string, beforeReply?: () => void) {
  const home = mkdtempSync(join(tmpdir(), "lulu-job-demo-"));
  const config = withLocalBinding({ pet: { quietHours: "" } });
  if (!config.localOwnerId) throw Error("Missing local demo owner");
  writeConfig(home, config);
  const chat = jobChat(location);
  const followUp = [
    "那我简历上怎么写？",
    "挑一个你写过的接口，说清楚谁会调它、传什么参数、出错时怎么处理。",
  ] as const;
  const turns = [...chat, followUp];
  let step = 0;
  let draft = { active: false, at: 0 };
  const replay = replayJob();
  const comparisons: Parameters<JobDemo["compared"]>[0][] = [];
  const blocked = (): never => {
    throw Error("Offline demo");
  };
  const host = new Host({
    home,
    userHome: home,
    env: {},
    profiles: () => [],
    fetch: blocked,
    secrets: { get: () => undefined, set: blocked, delete: blocked },
    createChannel: blocked,
    discoveryJobDemo: {
      owner: config.localOwnerId,
      draft: () => draft,
      herder: (port) => {
        let sent = Promise.resolve();
        return {
          ownerMessage(text) {
            const turn = turns[step];
            if (!turn || turn[0] !== text) throw Error("Unexpected demo message");
            step++;
            port.recordTurn("owner", text);
            beforeReply?.();
            port.recordTurn("herder", turn[1]);
            sent = port.say(turn[1]);
          },
          ownerAnswer: blocked,
          event() {},
          stop: () => sent,
        };
      },
      compared: (result) => comparisons.push(result),
    },
    discoveryComplete: replay.complete,
    discoveryRead: replay.read,
  });
  const enable = () => {
    const { session } = host.discovery();
    host.changeDiscovery(session, { kind: "enable", enabled: true });
    host.changeDiscovery(session, { kind: "conversation", enabled: true });
  };
  const edit = (active: boolean) => {
    draft = { active, at: Date.now() };
  };
  return { host, home, enable, comparisons, replay, chat, followUp, edit };
}
