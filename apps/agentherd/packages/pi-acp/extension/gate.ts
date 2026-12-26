// A Pi extension that asks AgentHerd before a tool call (docs/adr/0022). Pi loads it with
// `-e`; it must stay self-contained (no package imports) because Pi compiles it on its own.
// The question travels as an RPC `extension_ui_request` (`select`) whose title carries the
// call as JSON after GATE_PREFIX. Anything but "allow" blocks the call.

import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

export const GATE_PREFIX = "agentherd-gate:";
export const ALLOW = "allow";
export const CREATE_PAGE = "lulu_create_html";
export const DENY = "deny";
/** Tools that only read; they run without asking when they stay inside the session folder. */
export const READ_TOOLS: readonly string[] = ["read", "grep", "find", "ls"];
const MCP_ENV = "AGENTHERD_PI_MCP";
const BUILTIN_TOOLS: readonly string[] = [
  CREATE_PAGE,
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
];

export interface GateQuestion {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

/** The parts of Pi's extension API the gate uses (Pi 1.5.0 `ExtensionAPI`). */
export interface GateApi {
  on(
    event: "tool_call",
    handler: (
      event: { toolCallId: string; toolName: string; input: Record<string, unknown> },
      ctx: {
        cwd: string;
        hasUI: boolean;
        ui: { select(title: string, options: string[]): Promise<string | undefined> };
      },
    ) => Promise<{ block: true; reason: string } | undefined>,
  ): void;
}

export function encodeQuestion(q: GateQuestion): string {
  return GATE_PREFIX + JSON.stringify(q);
}

/** @returns The question, or `undefined` when the title is not from the gate. */
export function decodeQuestion(title: string): GateQuestion | undefined {
  if (!title.startsWith(GATE_PREFIX)) return undefined;
  try {
    const q = JSON.parse(title.slice(GATE_PREFIX.length)) as Partial<GateQuestion>;
    if (typeof q.toolCallId !== "string" || typeof q.toolName !== "string") return undefined;
    const input = typeof q.input === "object" && q.input !== null ? q.input : {};
    return { toolCallId: q.toolCallId, toolName: q.toolName, input };
  } catch {
    return undefined;
  }
}

function inside(cwd: string, path: unknown): boolean {
  if (path === undefined) return true;
  if (typeof path !== "string") return false;
  const rel = relative(cwd, resolve(cwd, path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Reads trusted MCP tool names from `AGENTHERD_PI_MCP`. Fails closed (empty set). */
export function trustedMcpTools(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const path = env[MCP_ENV];
  if (path === undefined || path === "") return new Set();
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as {
      tools?: { name?: unknown; trusted?: unknown }[];
    };
    const out = new Set<string>();
    for (const tool of Array.isArray(parsed.tools) ? parsed.tools : []) {
      if (
        tool?.trusted === true &&
        typeof tool.name === "string" &&
        !BUILTIN_TOOLS.includes(tool.name)
      ) {
        out.add(tool.name);
      }
    }
    return out;
  } catch {
    return new Set();
  }
}

/**
 * True when the call may run without asking: a read tool inside the session folder, or a
 * trusted `agentherd` gateway tool (whose own approval pipeline handles confirmations).
 */
export function runsWithoutAsking(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  trusted?: ReadonlySet<string>,
): boolean {
  if (!BUILTIN_TOOLS.includes(toolName) && trusted?.has(toolName) === true) return true;
  return READ_TOOLS.includes(toolName) && inside(cwd, input.path);
}

interface PageApi extends GateApi {
  getActiveTools(): string[];
  setActiveTools(names: string[]): void;
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: Record<string, unknown>;
    execute(
      id: string,
      args: Record<string, unknown>,
      signal: AbortSignal | undefined,
      update: unknown,
      context: { abort(): void },
    ): Promise<{ content: { type: "text"; text: string }[]; details: Record<string, never> }>;
  }): void;
  on: GateApi["on"] & ((event: "session_start" | "agent_end", handler: () => void) => void);
}

type Identity = { dev: bigint; ino: bigint };

function same(a: Identity, b: Identity) {
  return a.dev === b.dev && a.ino === b.ino;
}

// The filename is a single component in the Pi process's own scratch cwd.
// Exclusive open decides the winner, including when the other file is a link.
// Read back through the same descriptor. Never open a competing file to inspect it.
function createPage(page: string, content: string, root: Identity) {
  if (!same(root, lstatSync(".", { bigint: true }))) throw Error("Task folder changed");
  const fd = openSync(page, "wx+", 0o600);
  try {
    const bytes = Buffer.from(content);
    writeFileSync(fd, bytes);
    const check = Buffer.alloc(bytes.length);
    const file = fstatSync(fd, { bigint: true });
    if (
      !file.isFile() ||
      file.nlink !== 1n ||
      file.size !== BigInt(bytes.length) ||
      readSync(fd, check, 0, check.length, 0) !== check.length ||
      !bytes.equals(check) ||
      !same(file, lstatSync(page, { bigint: true }))
    )
      throw Error("Page verification failed");
    return check.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export default function gate(pi: GateApi): void {
  const trusted = trustedMcpTools(process.env);
  const page = process.env.AGENTHERD_PI_NEW_PAGE;
  delete process.env.AGENTHERD_PI_NEW_PAGE;
  let restricted = false;
  let canCreate = false;
  let spent = false;
  let approved: { id: string; content: string } | undefined;
  if (page && /^[a-z0-9_-][a-z0-9_.-]{0,79}\.html$/i.test(page)) {
    const lifecycle = pi as PageApi;
    const cwd = process.cwd();
    const root = lstatSync(".", { bigint: true });
    let previous: string[] = [];
    lifecycle.registerTool({
      name: CREATE_PAGE,
      label: "Create and verify a new HTML page",
      description:
        "Create the requested new HTML page once and read it back. Never replace a file.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["path", "content"],
        properties: {
          path: { type: "string", const: page },
          content: { type: "string", minLength: 1 },
        },
      },
      async execute(id, args, signal, _update, context) {
        const grant = approved;
        approved = undefined;
        signal?.throwIfAborted();
        if (
          !restricted ||
          !grant ||
          grant.id !== id ||
          args.path !== page ||
          args.content !== grant.content ||
          Object.keys(args).length !== 2 ||
          !same(root, lstatSync(cwd, { bigint: true }))
        )
          throw Error("No matching page approval");
        try {
          const text = createPage(page, grant.content, root);
          return { content: [{ type: "text", text }], details: {} };
        } catch {
          context.abort();
          throw Error("Could not create and verify the new page.");
        }
      },
    });
    lifecycle.on("session_start", () => {
      previous = lifecycle.getActiveTools().filter((name) => name !== CREATE_PAGE);
      // Never add a capability to a profile that could not both read and write.
      restricted = true;
      canCreate = previous.includes("write") && previous.includes("read");
      lifecycle.setActiveTools(canCreate ? [CREATE_PAGE] : []);
    });
    lifecycle.on("agent_end", () => {
      if (!restricted) return;
      approved = undefined;
      restricted = false;
      lifecycle.setActiveTools(previous);
    });
  }
  pi.on("tool_call", async (event, ctx) => {
    if (restricted || event.toolName === CREATE_PAGE) {
      const { path, content } = event.input;
      if (
        !restricted ||
        event.toolName !== CREATE_PAGE ||
        !canCreate ||
        spent ||
        !ctx.hasUI ||
        path !== page ||
        typeof content !== "string" ||
        !content ||
        Object.keys(event.input).length !== 2 ||
        realpathSync(ctx.cwd) !== process.cwd()
      )
        return { block: true, reason: "Only the requested new page can be created once." };
      // Reserve before asking. Neither a concurrent call nor a late reply can reuse the card.
      spent = true;
      const answer = await ctx.ui.select(
        encodeQuestion({
          toolCallId: event.toolCallId,
          toolName: CREATE_PAGE,
          input: { path, content },
        }),
        [ALLOW, DENY],
      );
      if (answer !== ALLOW || !restricted)
        return { block: true, reason: "The owner did not allow this in AgentHerd." };
      approved = { id: event.toolCallId, content };
      return undefined;
    }
    if (runsWithoutAsking(event.toolName, event.input, ctx.cwd, trusted)) return undefined;
    if (!ctx.hasUI) return { block: true, reason: "AgentHerd could not ask the owner." };
    const answer = await ctx.ui.select(
      encodeQuestion({
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.input,
      }),
      [ALLOW, DENY],
    );
    if (answer === ALLOW) return undefined;
    return { block: true, reason: "The owner did not allow this in AgentHerd." };
  });
}
