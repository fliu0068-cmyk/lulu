// The desktop pet is the sole owner ingress. PetFeed already stores cards and
// forwards local messages, so this transport never opens a second listener.
import { createHash, randomUUID } from "node:crypto";
import type {
  Channel,
  ChannelBinding,
  ChannelCapability,
  InboundSink,
  MessageRef,
  SendOptions,
  View,
} from "@agentherd/protocol";
import type { CliConfig } from "./config.ts";

export const LOCAL = "local";

export function withLocalBinding(config: CliConfig): CliConfig {
  const ownerId = config.localOwnerId ?? randomUUID();
  return {
    ...config,
    mode: config.mode ?? "observe",
    localOwnerId: ownerId,
    channel: { channelId: LOCAL, ownerId, data: {} },
  };
}

export class LocalChannel implements Channel {
  readonly id = LOCAL;
  readonly capabilities: ChannelCapability[] = ["buttons", "free-text", "update-message"];
  private owner?: string;
  private readonly keyed = new Map<string, MessageRef>();

  async setup(): Promise<ChannelBinding> {
    return { channelId: LOCAL, ownerId: this.owner ?? randomUUID(), data: {} };
  }

  async start(binding: ChannelBinding, _sink: InboundSink): Promise<void> {
    if (binding.channelId !== LOCAL || !binding.ownerId) throw new Error("本机身份不可用");
    this.owner = binding.ownerId;
  }

  async stop(): Promise<void> {
    delete this.owner;
    this.keyed.clear();
  }

  // PetChannel handles delivery after this returns. The same reference is
  // returned on retries so the visible card cannot be reopened by a duplicate.
  async send(_view: View, opts?: SendOptions): Promise<MessageRef> {
    if (!this.owner) throw new Error("本机通道已停止");
    if (opts?.key === undefined) return { channelId: LOCAL, id: randomUUID() };
    const existing = this.keyed.get(opts.key);
    if (existing) return existing;
    const id = createHash("sha256").update(this.owner).update("\0").update(opts.key).digest("hex");
    const ref = { channelId: LOCAL, id };
    this.keyed.set(opts.key, ref);
    return ref;
  }

  async update(ref: MessageRef, _view: View): Promise<void> {
    // Past references may be restored from herd.db. The feed updates that row in place.
    if (!this.owner || ref.channelId !== LOCAL || !ref.id) throw new Error("本机消息不可用");
  }

  async pin(): Promise<void> {
    throw new Error("本机通道不支持置顶");
  }
}
