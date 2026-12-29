/** Stable service order is distinct from the time displayed by a channel. */
export interface Message {
  id: string;
  owner: string;
  seq: number;
  at: number;
  version: number;
  role: "owner" | "assistant";
  source: "desktop" | "weixin" | "service" | "history";
  text: string;
  replyTo?: string;
  kind?: "chat" | "opening" | "correction" | "status" | "deleted";
}

export type Conversation = (turn: {
  history: readonly Message[];
  /** Minimal owner evidence selected for this turn, never an instruction. */
  memory?: readonly { scope: string; key: string; seq: number; version: number; text: string }[];
  input: Message;
  reference?: Message;
  signal: AbortSignal;
}) => Promise<string>;
