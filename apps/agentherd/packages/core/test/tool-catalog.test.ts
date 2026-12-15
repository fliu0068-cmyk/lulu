// The catalog over every source (docs/spec/09-agent-tools.md §1b, ADR 0110): one list of tools,
// the read-only rule as the Herder's door, search over what is on, and a skill's files with their
// digest checked on every read.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppHints } from "@agentherd/protocol";
import { describe, expect, it } from "vitest";
import type { AppToolInfo, AppTools } from "../src/mcp-gateway.ts";
import {
  CALL_READ_MAX,
  type CatalogSource,
  isReadOnly,
  resultText,
  SEARCH_MAX,
  TOOL_CALL,
  TOOL_SEARCH,
  TOOL_SEARCH_TOOL,
  TOOL_SHOW,
  ToolCatalog,
} from "../src/tool-catalog.ts";

const hints = (patch: Partial<AppHints> = {}): AppHints => ({
  readOnly: true,
  create: false,
  update: false,
  destructive: false,
  ...patch,
});

interface FakeTool {
  name: string;
  description?: string;
  toolkit?: string;
  hints?: AppHints;
  schema?: unknown;
}

/** A source whose tools are fixed and whose describe answers from the same list. */
function source(
  tools: FakeTool[],
  opts: { connection?: string; calls?: { name: string; args: unknown }[] } = {},
): CatalogSource {
  const apps: AppTools = {
    list: async () =>
      tools.map((t) => ({
        name: t.name,
        description: t.description ?? "",
        inputSchema: t.schema ?? {},
      })),
    describe: async (slugs) => {
      const out = new Map<string, AppToolInfo>();
      for (const slug of slugs) {
        const t = tools.find((x) => x.name === slug);
        if (t === undefined) continue;
        out.set(slug, {
          title: `${t.toolkit ?? "tool"}: ${slug}`,
          toolkit: t.toolkit ?? "tool",
          ...(t.hints === undefined ? {} : { hints: t.hints }),
        });
      }
      return out;
    },
    call: async (name, args) => {
      opts.calls?.push({ name, args });
      return { content: [{ type: "text", text: `${name} ran` }] };
    },
  };
  return {
    ...(opts.connection === undefined ? {} : { connection: opts.connection }),
    tools: () => apps,
  };
}

describe("isReadOnly", () => {
  it("needs the hints to say so and nothing else to", () => {
    expect(isReadOnly(hints())).toBe(true);
    expect(isReadOnly(undefined)).toBe(false);
    expect(isReadOnly(hints({ readOnly: false }))).toBe(false);
    expect(isReadOnly(hints({ create: true }))).toBe(false);
    expect(isReadOnly(hints({ update: true }))).toBe(false);
    expect(isReadOnly(hints({ destructive: true }))).toBe(false);
  });
});

describe("ToolCatalog", () => {
  it("searches by a word in the name and by a word in the description", async () => {
    const catalog = new ToolCatalog([
      source([
        { name: "GMAIL_SEND_EMAIL", description: "Send an email", hints: hints({ create: true }) },
        { name: "GMAIL_FETCH_EMAILS", description: "List emails", hints: hints() },
        { name: "XIAOHONGSHU_SEARCH_FEEDS", description: "Search notes", hints: hints() },
      ]),
    ]);
    const send = await catalog.search("send");
    expect(send.rows.map((r) => r.name)).toEqual(["GMAIL_SEND_EMAIL"]);
    expect(send.rows[0]?.readOnly).toBe(false);
    const gmail = await catalog.search("gmail");
    expect(gmail.rows.map((r) => r.name)).toEqual(["GMAIL_SEND_EMAIL", "GMAIL_FETCH_EMAILS"]);
    expect(gmail.rows[1]?.readOnly).toBe(true);
    expect((await catalog.search("")).rows).toHaveLength(3);
  });

  it("keeps one entry per name and caps the answer", async () => {
    const many = Array.from({ length: SEARCH_MAX + 5 }, (_, i) => ({
      name: `TOOL_${i}`,
      description: "a tool",
      hints: hints(),
    }));
    const catalog = new ToolCatalog([source(many), source([{ name: "TOOL_0", hints: hints() }])]);
    const all = await catalog.search("");
    expect(all.rows).toHaveLength(SEARCH_MAX);
    expect((await catalog.entries()).filter((e) => e.name === "TOOL_0")).toHaveLength(1);
  });

  it("narrows by toolkit", async () => {
    const catalog = new ToolCatalog([
      source([
        { name: "A_ONE", toolkit: "alpha", hints: hints() },
        { name: "B_ONE", toolkit: "beta", hints: hints() },
      ]),
    ]);
    expect((await catalog.search("", "beta")).rows.map((r) => r.name)).toEqual(["B_ONE"]);
  });

  it("filters by toolkit before the cut, and counts what it left out", async () => {
    // The first SEARCH_MAX entries are all in one toolkit; the wanted ones come after them.
    const others = Array.from({ length: SEARCH_MAX + 3 }, (_, i) => ({
      name: `NOISE_${i}`,
      description: "a tool",
      hints: hints(),
    }));
    const catalog = new ToolCatalog([
      source([
        ...others,
        { name: "INVITE", toolkit: "slack", hints: hints() },
        { name: "POST", toolkit: "slack", hints: hints() },
      ]),
    ]);
    const slack = await catalog.search("", "slack");
    expect(slack.rows.map((r) => r.name)).toEqual(["INVITE", "POST"]);
    // A cut answer still says how many more the words matched.
    expect((await catalog.search("NOISE")).total).toBe(SEARCH_MAX + 3);
  });

  it("names a source that is always on, and counts one tool in the singular", async () => {
    const catalog = new ToolCatalog([
      source([{ name: "DOCS_CHECK", hints: hints() }]),
      source([{ name: "GITHUB", hints: hints() }], { connection: "资讯" }),
    ]);
    expect(await catalog.openSources()).toEqual(["- always on: 1 tool", "- 资讯: 1 tool"]);
  });

  it("finds nothing when the source is off, and names the connection to open", async () => {
    const catalog = new ToolCatalog([{ connection: "小红书", tools: () => undefined }]);
    expect((await catalog.search("小红书")).rows).toEqual([]);
    expect(catalog.connections()).toEqual(["小红书"]);
    expect(await catalog.openSources()).toEqual([]);
  });

  it("shows a tool's schema and the source's notes about it", async () => {
    const catalog = new ToolCatalog(
      [
        source([
          {
            name: "WESTOCK_QUOTE",
            description: "A quote",
            schema: { type: "object", properties: { query: { type: "string" } } },
            hints: hints(),
          },
          { name: "OTHER", description: "not it", hints: hints() },
        ]),
      ],
      { notes: () => ["WESTOCK_QUOTE needs a code like sh600519.", "Obsidian: a folder."] },
    );
    const shown = await catalog.show("WESTOCK_QUOTE");
    expect(shown?.schema).toMatchObject({ properties: { query: { type: "string" } } });
    expect(shown?.notes).toBe("WESTOCK_QUOTE needs a code like sh600519.");
    expect(await catalog.show("NOPE")).toBeUndefined();
  });

  it("runs a tool on the source that listed it", async () => {
    const calls: { name: string; args: unknown }[] = [];
    const catalog = new ToolCatalog([source([{ name: "A_ONE", hints: hints() }], { calls })]);
    expect(await catalog.call("A_ONE", { q: 1 })).toMatchObject({
      content: [{ text: "A_ONE ran" }],
    });
    expect(calls).toEqual([{ name: "A_ONE", args: { q: 1 } }]);
    await expect(catalog.call("B_TWO", {})).rejects.toThrow("unknown tool B_TWO");
  });
});

describe("skills", () => {
  const skill = (name: string, text: string, extra: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "agentherd-skill-"));
    const path = join(dir, "SKILL.md");
    writeFileSync(path, text);
    for (const [file, body] of Object.entries(extra)) writeFileSync(join(dir, file), body);
    return { name, description: "a skill", toolkit: "plugin:demo", path };
  };

  it("reads SKILL.md and a file it names, with their SHA-256", async () => {
    const catalog = new ToolCatalog([
      { skills: () => [skill("demo", "# Demo\nread me", { "ref.md": "more" })] },
    ]);
    const main = await catalog.readSkill("demo");
    expect(typeof main).not.toBe("string");
    if (typeof main === "string") return;
    expect(main.text).toContain("read me");
    expect(main.sha256).toMatch(/^[0-9a-f]{64}$/);
    const ref = await catalog.readSkill("demo", "ref.md");
    expect(typeof ref === "string" ? ref : ref.text).toBe("more");
    // Windows-shaped input names the same file as forward slashes do.
    const slashed = await catalog.readSkill("demo", ".\\ref.md");
    expect(typeof slashed === "string" ? slashed : slashed.text).toBe("more");
  });

  it("refuses a file that changed since it was read", async () => {
    const one = skill("demo", "first");
    const catalog = new ToolCatalog([{ skills: () => [one] }]);
    await catalog.readSkill("demo");
    writeFileSync(one.path, "second");
    const again = await catalog.readSkill("demo");
    expect(typeof again).toBe("string");
    expect(String(again)).toContain("changed since it was read");
  });

  it("never leaves the skill's folder", async () => {
    const catalog = new ToolCatalog([{ skills: () => [skill("demo", "x")] }]);
    expect(String(await catalog.readSkill("demo", "../etc/passwd"))).toContain("relative");
    expect(String(await catalog.readSkill("demo", "/etc/passwd"))).toContain("relative");
    expect(String(await catalog.readSkill("demo", "\\windows\\system32"))).toContain("relative");
    expect(String(await catalog.readSkill("demo", "C:\\keys\\id_rsa"))).toContain("relative");
    expect(String(await catalog.readSkill("demo", "refs/../../x"))).toContain("relative");
    expect(String(await catalog.readSkill("nope"))).toContain("no skill named nope");
    expect(typeof (await catalog.readSkill("demo", "missing.md"))).toBe("string");
  });

  it("lists skills among the connections that are on", async () => {
    const catalog = new ToolCatalog([{ skills: () => [skill("demo", "x")] }]);
    expect(await catalog.openSources()).toEqual(["- skill: demo (plugin:demo)"]);
  });
});

describe("the entry tools", () => {
  it("are named and described for a model", () => {
    expect([TOOL_SEARCH, TOOL_SHOW, TOOL_CALL]).toEqual(["tool_search", "tool_show", "tool_call"]);
    expect(TOOL_SEARCH_TOOL.name).toBe(TOOL_SEARCH);
    expect(TOOL_SEARCH_TOOL.inputSchema.properties).toHaveProperty("query");
    expect(TOOL_SEARCH_TOOL.description).toContain("connection_open");
  });

  it("cut a long answer like a plugin's", () => {
    const long = resultText({ content: [{ type: "text", text: "x".repeat(CALL_READ_MAX + 10) }] });
    expect(long).toContain("10 more characters left out");
    expect(resultText({ ok: true })).toBe('{\n  "ok": true\n}');
    expect(resultText("plain")).toBe("plain");
    expect(
      resultText({
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      }),
    ).toBe("a\nb");
  });
});
