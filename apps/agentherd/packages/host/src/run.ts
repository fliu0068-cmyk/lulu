// Start one desktop host with the selected native channel.

import { existsSync } from "node:fs";
import { FeishuChannel } from "@agentherd/channel-feishu";
import { parseBatchAnswer } from "@agentherd/core";
import { feishuSecrets, secretFile } from "./config.ts";
import { Host, type HostOptions } from "./host.ts";
import { mcpSocketPath, serveMcp } from "./mcp-socket.ts";
import { searchPath } from "./profiles.ts";
import { applySystemProxy } from "./proxy.ts";
import { type ApiServer, serveApi, socketPath } from "./server.ts";
import { titleQuery } from "./visible-titles.ts";
import { windowCapture } from "./window-capture.ts";

export interface RunHostOptions {
  home: string;
  script?: string;
  log?: (line: string) => void;
}

export interface RunningHost {
  host: Host;
  server: ApiServer;
  stop(): Promise<void>;
}

export async function runHost(opts: RunHostOptions): Promise<RunningHost> {
  const log = opts.log ?? ((line: string) => console.log(line));
  applySystemProxy(process.env);
  // An app opened from Finder gets a short PATH; find agents and let agents find `node` like a
  // terminal would.
  process.env.PATH = searchPath(process.env);
  const mcpSocket = mcpSocketPath(opts.home);
  // The signed trial layout keeps Tencent's ESM dependencies beside its adapter.
  // No plugin path, credentials or arbitrary code are accepted from a profile.
  const selection = process.env.LULU_NATIVE_WEIXIN;
  delete process.env.LULU_NATIVE_WEIXIN;
  let createWeixin: HostOptions["createWeixin"];
  if (selection) {
    const { binding, prior, session, home } = JSON.parse(selection);
    if (home !== opts.home || !/^[a-f0-9]{64}$/.test(binding))
      throw Error("Invalid Weixin profile");
    const entry = new URL(
      "../../../../trial/scripts/lulu-v2/weixin/native-channel.mjs",
      import.meta.url,
    );
    const source = new URL(
      "../../../../../scripts/lulu-v2/weixin/native-channel.mjs",
      import.meta.url,
    );
    const { createNativeChannel } = await import((existsSync(entry) ? entry : source).href);
    createWeixin = (overBudget, pages) =>
      createNativeChannel({
        home,
        binding,
        prior,
        session,
        overBudget,
        pages,
        batchAnswer: parseBatchAnswer,
        titleQuery: titleQuery(),
        windowCapture: windowCapture(),
      });
  }
  const host = new Host({
    ...(createWeixin ? { createWeixin } : {}),
    home: opts.home,
    mcpSocket,
    ...(process.env.AGENTHERD_AGENTS ? { agentsDir: process.env.AGENTHERD_AGENTS } : {}),
    localDefault: true,
    memoryJobs: true,
    secrets: secretFile(opts.home),
    createChannel: (locale) =>
      new FeishuChannel({
        locale,
        ...feishuSecrets(opts.home),
        onError: (error) => log(`[feishu] ${error.message}`),
      }),
    ...(opts.script === undefined ? {} : { script: opts.script }),
    log,
  });
  const server = await serveApi(host, socketPath(opts.home));
  log(`[host] API on ${server.path}`);
  // After serveApi: it refuses to start beside another host, which owns the MCP socket too.
  const mcp = await serveMcp(mcpSocket, (token, msg) => host.mcp(token, msg));
  log(`[host] agent MCP on ${mcp.path}`);
  await host.start();
  return {
    host,
    server,
    async stop() {
      host.beginShutdown();
      await server.close();
      await mcp.close();
      await host.stop();
    },
  };
}
