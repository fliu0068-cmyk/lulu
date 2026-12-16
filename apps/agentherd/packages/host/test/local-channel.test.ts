import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeChannel } from "@agentherd/channel-fake";
import { describe, expect, it } from "vitest";
import { readConfig, secretFile, writeConfig } from "../src/config.ts";
import { Host } from "../src/host.ts";

function hostAt(home: string) {
  return new Host({
    home,
    userHome: home,
    localDefault: true,
    env: {},
    profiles: () => [],
    secrets: secretFile(home),
    createChannel: () => new FakeChannel(),
  });
}
describe("Lulu local channel", () => {
  it.each([undefined, "assist"] as const)(
    "preserves identity and mode over two restarts (initial %s)",
    async (mode) => {
      const home = mkdtempSync(join(tmpdir(), "lu-"));
      try {
        if (mode) writeConfig(home, { mode });
        let owner: string | undefined;
        for (let i = 0; i < 3; i++) {
          const host = hostAt(home);
          try {
            await host.start();
            const config = readConfig(home);
            owner ??= config.localOwnerId;
            expect(owner).toBeTruthy();
            expect(config.channel?.ownerId).toBe(owner);
            expect(host.status().channel.connected).toBe(true);
            expect(config.mode).toBe(mode ?? "observe");
            expect(host.status().mode).toBe(mode ?? "observe");
          } finally {
            await host.stop();
          }
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
  it("keeps the optional channel on restart and restores the local owner on return", async () => {
    const home = mkdtempSync(join(tmpdir(), "lu-"));
    let host = hostAt(home);
    try {
      await host.start();
      const owner = readConfig(home).localOwnerId;
      host.setupFeishu();
      await expect.poll(() => host.status().channel).toEqual({ bound: true, connected: true });
      expect(readConfig(home).channel?.channelId).toBe("fake");
      await host.stop();
      host = hostAt(home);
      await host.start();
      expect(readConfig(home).channel?.channelId).toBe("fake");
      await host.setupLocal();
      expect(readConfig(home).channel).toMatchObject({ channelId: "local", ownerId: owner });
      expect(host.status().mode).toBe("observe");
    } finally {
      await host.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("boots with no credentials and receives a desktop reply", async () => {
    const home = mkdtempSync(join(tmpdir(), "lu-"));
    const host = hostAt(home);
    try {
      await host.start();
      expect(host.status().channel).toEqual({ bound: true, connected: true, local: true });
      await host.petSay("你好");
      await expect.poll(() => host.pet().last?.id ?? 0).toBeGreaterThan(0);
      expect(readConfig(home).channel?.channelId).toBe("local");
    } finally {
      await host.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
