# Plan 019: One tool catalog, and the Herder and tasks find every tool through it

> **Executor instructions:** Follow this plan step by step. Run every **Verify** command and
> compare with the expected result. If a STOP condition happens, stop and report. Do not
> improvise. When done, set the state of this plan in `plans/README.md`.

> **Drift check (run first):** `git diff --stat 9a063cc..HEAD -- packages/core/src/mcp-gateway.ts packages/core/src/app-calls.ts packages/host/src/host.ts packages/host/src/socials.ts packages/herder/src/tools.ts packages/herder/src/plugin-tools.ts packages/herder/src/prompt.ts packages/herder/src/herder.ts docs/spec/09-agent-tools.md`.
> If a file changed in a way that makes "Current state" wrong, STOP.

## Status

- Milestone: M2
- Size: L
- Risk: HIGH (the read-only door to the Herder, and the Herder opening connections)
- Depends on: [ADR 0110](../docs/adr/0110-one-tool-catalog-and-three-entry-tools.md)
- Planned at: `9a063cc`, 2026-12-02

## Why this matters

An agent's tool list grows with every connection the owner turns on, and the Herder reaches only
four one-off tools (`feed_read`, `stock_quote`, `fund_holdings`, `plugin_call`) plus plugin skills.
ADR 0110 puts every tool of every source in one catalog, reachable through `tool_search`,
`tool_show` and `tool_call` by tasks and by the Herder, with read-only tools as the only door to
the Herder and `connection_open` as the Herder's way to ask for a connection. This plan implements
[09-agent-tools §1b](../docs/spec/09-agent-tools.md) and its E2E scenario `E2E-TOOL-CATALOG`.

## Current state

- The gateway lists the sources' tools directly: `tools/list` answers `HERD_REPORT_TOOL`,
  `HERD_ACK_TOOL` and `await this.appList()` (`packages/core/src/mcp-gateway.ts:262-271`);
  `tools/call` finds approval items by the tool name or, for `COMPOSIO_MULTI_EXECUTE_TOOL`, the
  slugs it runs (`HIDDEN_META`, `DIRECT_META`, `slugsOf`, `packages/core/src/mcp-gateway.ts:175-205`).
  `initialize` answers `capabilities: { tools: {} }`, so the list cannot change after it.
- Sources are combined in one place:
  `apps: () => combineApps([this.socialList.tools(this.appList.appTools()), this.feedList.tools(),
  this.westockCli.tools(), this.danjuanCli.tools(), this.pluginList.tools(), this.docList.tools(),
  this.wecomApps.apps(), this.dingTalkAccount === undefined ? undefined : dingtalkTools(...)])`
  (`packages/host/src/host.ts:1019-1035`), routed per tool by `combineApps`
  (`packages/host/src/socials.ts:183`). Each source answers `list()`, `describe(slugs)` and
  `call(name, args)` (`AppTools`, `packages/core/src/mcp-gateway.ts:148`).
- Read-only is `isReadOnly` (moved to `packages/core/src/tool-catalog.ts`, which
  `app-calls.ts` imports); the pipeline's app read path
  is `if (hints.readOnly && !hints.create && !hints.update) return allowBy(item, APP_READ)`
  (`packages/core/src/pipeline.ts:99`).
- The Herder's tools are compiled in (`packages/herder/src/herder.ts:242-252`): `herderTools`
  (`packages/herder/src/tools.ts`, with `feed_read` at :903, `stock_quote` at :934,
  `fund_holdings` at :951), `memoryTools`, `lookupTools`, `pluginTools`
  (`packages/herder/src/plugin-tools.ts`, `plugin_call` and `plugin_skill` at :54) and the context
  tools. `toolNotes()` (`packages/host/src/host.ts:561`) is added to a task's prompt
  (`packages/herder/src/tools.ts:700-709`).
- The Herder's prompt ends with "Connected accounts" including plugin tools and skills, each line
  cut at `PLUGIN_LINE_MAX = 160` (`packages/herder/src/prompt.ts:500-522`).

## Scope

**In scope:**

- A catalog in `packages/core/src/tool-catalog.ts` over the sources' `AppTools` (the Herder needs
  the same code, and `packages/host` depends on `packages/herder` → `packages/core`), with
  entries for tools and
  for skills (a skill's `SKILL.md` and its `references/` files, with their SHA-256).
- `tool_search`, `tool_show`, `tool_call` offered to tasks by the gateway, and the same three plus
  `connection_open` to the Herder.
- Removing `feed_read`, `stock_quote`, `fund_holdings`, `plugin_call` and `plugin_skill`, and the
  plugin lines of the prompt; keeping `toolNotes()` for what is not a tool.
- `connection_open` with its card, the shared code path with 应用连接, and no way to close.

**Out of scope:**

- Per-task narrowing (the catalog is the same for every task).
- The Skills over MCP extension (ADR 0110 item 8).
- Anything about Composio's own hosted tools beyond indexing them.

## Commands you will need

```bash
pnpm install
pnpm check
pnpm test --filter @agentherd/core --filter @agentherd/host --filter @agentherd/herder
```

## Steps

### Step 1: The catalog module

Add `packages/core/src/tool-catalog.ts` (steps 1–5 as built; see the notes at the end).

- `catalogEntries(sources: AppTools[]): Promise<Entry[]>`, where `Entry` is
  `{ name, toolkit, title, description, readOnly, source }`. `readOnly` is `isReadOnly(hints)` on
  the hints from `describe`; no hints means `false`. Names are unique; a duplicate from a later
  source is kept under its toolkit and reported in a `console.warn` at start, not silently dropped.
- `find(query, toolkit?)`: case-insensitive, words may match anywhere in name, toolkit or title and
  description; at most 40 entries; empty query returns the connections that are on.
- `show(name, path?)`: a tool's description, schema and the source's notes; for a skill the file's
  text with `sha256` and `size`, refusing when the digest differs from the one indexed.
- The source list is passed in, so the module imports no host state and can be unit tested.

**Verify:** `pnpm test --filter @agentherd/host -- tool-catalog` → new tests pass; a source with
no hints yields `readOnly: false`.

### Step 2: The three entry tools in the gateway

In `packages/core/src/mcp-gateway.ts`:

- `tools/list` answers `HERD_REPORT_TOOL`, `HERD_ACK_TOOL` (when `ack` is set), `DOCS_CHECK` (now
  a catalog entry, so pass it through `apps().list()` filtering only the hidden meta slugs) and the
  three entry tools. Nothing else.
- `tool_search`, `tool_show` and `tool_call` are handled before the approval step and never make an
  item. `tool_call` reuses the existing item construction for the named tool, so
  `COMPOSIO_MULTI_EXECUTE_TOOL` keeps deciding by the strictest slug.
- `tool_show` of a skill returns the file and its digest; a changed digest is a tool error.

**Verify:** `pnpm test --filter @agentherd/core -- mcp-gateway` → `tools/list` is the fixed set
with a fake source on and off; `tool_search` finds `GMAIL_SEND_EMAIL` by "gmail" and by "send".

### Step 3: Wire the catalog into the host

In `packages/host/src/host.ts`, build one catalog from the same `combineApps([...])` of
`apps()` and hand it to the gateway (`apps` gains `search`, `show` and `callByName`) and to the
Herder (`host.catalog`). Keep `apps().list()` for what 应用连接 shows; the gateway no longer lists
it. Usage notes (`toolNotes`) stay where they are for the prompt and are also returned by
`tool_show` for the tool they describe.

**Verify:** `pnpm test --filter @agentherd/host` → the host's tests pass; a task's `tools/list`
through the real host is the fixed set (assert the names, not the count).

### Step 4: The Herder's tools

- `packages/herder/src/tools.ts`: drop `feed_read`, `stock_quote`, `fund_holdings`; add
  `tool_search`, `tool_show`, `tool_call` (read-only only: anything else answers
  "that changes things; start a task") and `connection_open`.
- `packages/herder/src/plugin-tools.ts`: delete `plugin_call` and `plugin_skill` (and their tests);
  the plugin tools and skills reach the Herder through the catalog after 「主管也能用」.
- Results are cut at 20,000 characters, a skill at 30,000 (`PLUGIN_REPLY_MAX`, `SKILL_READ_MAX`).

**Verify:** `pnpm test --filter @agentherd/herder -- tools` → the tool names match ADR 0110
(no `feed_read`, `stock_quote`, `fund_holdings`, `plugin_call`, `plugin_skill`); a write tool
through `tool_call` answers with a tool error and creates no item.

### Step 5: `connection_open`

- The tool's definition carries the fixed list (09 §1b) and never changes with the owner's state.
- A call makes one item (`kind: permission`, `toolCall.kind: "connection"`) whose card shows the
  Herder's `why`, that connection's risk notice and 打开 / 不用. 打开 runs the same host code as
  the 应用连接 page (`enableSocial`, `connectDanjuan`, `connectLark`, `installWestock`,
  `startWecomLogin`, `startDingTalkLogin`, `connectApp`), sending the QR code or link to the owner.
- The tool answers `asked` at once; the outcome reaches the Herder as a notice. Already open
  answers `已经开着了`; 不用 or a timeout sends nothing. No close path exists.

**Verify:** `pnpm test --filter @agentherd/herder -- connection` and the E2E scenario
`packages/core/test/e2e/tool-catalog.e2e.test.ts` → asked once, no state change, `已经开着了` when
open, nothing on 不用.

### Step 6: The prompt stops carrying tools

`packages/herder/src/prompt.ts`: "Connected accounts" keeps one line per connection and drops the
plugin tools and skills (`PLUGIN_LINE_MAX` and the plugins block go). The system prompt says the
catalog is where tools come from, in one sentence.

**Verify:** `pnpm test --filter @agentherd/herder -- prompt` → the prompt has no tool names, and
it is byte-identical when the owner's connections and plugins do not change.

### Step 7: Checks

**Verify:** `pnpm check` → exit 0. `pnpm test` → all pass.

### Step 8: The delivery scenario

Add `E2E-TOOL-CATALOG`'s test file (named in `docs/spec/07-delivery.md`) and keep
`E2E-WESTOCK-QUOTE`, `E2E-DANJUAN-HOLDINGS` and `E2E-PLUGINS` green with the new tool names.

**Verify:** `pnpm test --filter @agentherd/core -- tool-catalog` → the scenario's steps run in
one test file.

## Test plan

- Unit: catalog matching, the read-only rule with and without hints, digest refusal, the entry
  tools' caps.
- Unit: `connection_open`'s fixed list, `asked`/`已经开着了`/不用.
- E2E: `packages/core/test/e2e/tool-catalog.e2e.test.ts` with `mock-agent` and `channel-fake`
  (`E2E-TOOL-CATALOG`).

## Done criteria

- [x] A task's `tools/list` is the same fixed set whatever the owner connects.
- [x] The Herder reaches read-only tools and is refused the rest, with no card.
- [x] `connection_open` asks once and never closes.
- [x] The spec, ADR index and E2E table agree with the code.
- [x] `plans/README.md` state updated.

## STOP conditions

- A source cannot describe its tools without a network call that the session start cannot afford.
- A step needs a change to `packages/protocol` that the plan does not describe.
- A check fails twice after a fix attempt.

## Maintenance notes

- The catalog is built once at host start and rebuilt when a connection changes; a slow source
  slows only `tool_show`, never a session start.
- `DOCS_CHECK` stays a catalog entry so documents keep one name for every agent.

## What was built (2026-12-02)

Steps 1–8 are done on branch `feat/tool-catalog`. Where the code differs from the plan above:

- **The catalog is `packages/core/src/tool-catalog.ts`, not `packages/host`.** The Herder needs the
  same code and `packages/host` depends on `packages/herder`, so the module sits in `core`. A
  source is `{ connection?, tools?: () => AppTools | undefined, skills?: () => CatalogSkill[] }`
  rather than a bare `AppTools`: a source that is off answers `undefined`, which is also how the
  catalog knows a connection is already open (`isOpen`).
- **`isReadOnly` moved** from `app-calls.ts` into the catalog module, so the gateway, the Herder
  and the approval pipeline cannot drift. `app-calls.ts` imports it.
- **`connection_open` is two calls, not one** (ADR 0110 item 5, updated): `host.ask` only takes
  text and labels and the owner's answer comes back as a Herder turn, so the first call (with
  `why`) asks and returns `asked`, and the second call (no `why`) does the work. The tool keeps no
  state; `已经开着了` comes from the catalog.
- **Plugin tools keep the 「主管也能用」 gate.** The catalog lists every enabled plugin's tools for
  tasks, so the Herder filters them itself (`herderMay`): a plugin tool or skill it may use must be
  named by `host.plugins.list()`. Nothing in the host passed `HerdOptions.plugins` before, so the
  Herder never saw plugin tools at all; `host.ts` now passes `list`/`call`/`skill` from
  `PluginStore`.
- **`tool_search` matches words inside longer ones** (`mail` finds Gmail), and a `toolkit` filter
  with no words lists that toolkit instead of the connections.
- **`DOCS_CHECK` stays a top-level tool** (the plan's note at the end says the opposite): every
  task needs it, and going through `tool_search` first would waste a step.
