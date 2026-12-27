# 06. Security

For the separate Lulu personal entry, see [the service boundary](10-personal-service.md).
The existing Host behavior on this page still applies to coding sessions.

AgentHerd can approve commands on the user's machine from a phone. A mistake in AgentHerd is
a mistake with the user's shell. This spec lists the rules that keep that power bounded.

## 1. Trust boundaries

| Boundary | Rule |
| --- | --- |
| Chat app → core | Only the owner's id is accepted. Every inbound action names an existing open item; anything else is dropped. |
| Desktop / CLI → core | Unix socket with mode `600` in a directory with mode `700`, or named pipe `\\.\pipe\agentherd-<id>` on Windows. No TCP listener. |
| Agent → core (MCP) | The `agentherd` relay reaches `<home>/run/mcp.sock` (mode `600`; Windows: a named pipe) and must send its task's 32-byte token first; tokens die with the task. No TCP listener ([09-agent-tools.md](09-agent-tools.md)). |
| Core → agent configs | Exporters write only their own block, after a backup; a rule is never widened. |
| Renderer → main → core | `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`. The preload exposes typed methods only. |
| Agent commands → rules | Command normalization preserves Windows `\` paths, strips `.exe`/`.cmd`/`.bat`/`.ps1`/`.com` suffixes, escalates on unexpanded `%VAR%` references, unwraps Windows `cmd` / `%COMSPEC%` / `powershell` / `pwsh` shell invocations (including UTF-16LE `-EncodedCommand`, escalating unreadable stdin/malformed wrappers, piped `Remove-Item`, and `{ ... }` blocks mentioning deletes) in mass-delete checks, and guards Windows downloaders, shells/interpreters (`cmd`, `powershell`, `pwsh`, `cscript`, `wscript`, `mshta`, `iwr`, `irm`, `iex`, `certutil`, `bitsadmin`), credential/registry exports (`cmdkey`, `vaultcmd`, `reg`), elevation (`runas`, `gsudo`, `Start-Process -Verb RunAs`), and recursive deletes (`rd`, `del`, `erase`, `Remove-Item`). |
| Herder model → decisions | Model output is data. It is parsed against a schema; on a parse error the item is escalated. The guard list runs before any model. |
| Agent content → Herder prompt | Agent output (commands, files, transcripts) is untrusted. It is quoted as data in prompts and can never change rules or mode. |
| Task-copy Git push → remote | The policy applies to detected ACP Git push requests for the entire task-copy session, regardless of the command's directory. The original push is denied. AgentHerd can publish only from inside the copy through this approval, using a clean commit without the owner's uncommitted files, ignored local settings or snapshot history ([ADR 0111](../adr/0111-a-task-push-publishes-a-clean-branch.md)). The policy does not isolate filesystem access. |

## 2. Secrets

- App Secret, model keys and the owner's Composio API key (`composio`, 09-agent-tools §3) live in
  `<home>/secrets.json`, mode 600 inside the mode 700 `~/.agentherd` (on Windows, user-profile
  NTFS ACLs), held by the host process;
  the UI can replace or remove a key but never read it back. The Composio key goes only to
  Composio: never to an agent, the Herder, a card or the audit log. The guard list already blocks
  agents from reading `~/.agentherd`.
- Logs, `herd.db`, cards and model prompts are passed through a redaction step: known secret
  formats (API keys, tokens, private keys) and values of variables whose names contain
  `KEY`, `TOKEN`, `SECRET` or `PASSWORD` are replaced with `«redacted»`.
- A card never shows full file contents. It shows the command, the path, and at most 20
  lines of diff.

## 3. Failure behavior

- Timeout, invalid model output, Herder crash: the item is escalated to the owner. AgentHerd
  never answers "allow" because of an error.
- Core stops: its ACP agent processes stop with it. Sessions that support `session/load` or
  `resume` can be reopened. Terminal sessions are not affected; their exported rules keep working.
- Channel disconnected: items stay in the inbox and are sent when the channel reconnects.
- Agent configs are only written by an explicit export in the desktop app, with a backup and a
  one-click removal.

## 4. What is logged

Every decision with its source, reason, the matching rule or precedents, and the owner
action. This audit log is local and can be exported. It is never uploaded.

## 5. Out of scope

AgentHerd does not defend against an attacker who already runs code as the user. It does
not replace the agent's own sandbox.

### Shared Weixin approvals and Pi ownership

Only the paired owner can act. Quote IDs must resolve to one current item.
Deny rules still apply. No legacy workspace path or desktop mode authorizes
a phone operation. Keep unresolved historical writes blocked across restarts.

Track Pi children from spawn through exit. Revoke MCP before retirement.
Persist the launch gate and private group. A timeout or ambiguous process
probe cannot prove exit. Keep failed shutdown reservations for desktop
review. See ADRs 0131–0133 and [0135](../adr/0135-retire-phone-runtime.md).


### Paired request lifetime

[ADR 0138](../adr/0138-lulu-owner-request.md) binds a direct instruction
to one paired owner and one task turn. Close it on refusal, expiry,
cancellation or binding loss before answering pending calls. A task
can resume later without inheriting any previous approval. A file
pickup has an independent proof of origin and a single-use reference.

Closing a paired request invalidates its pending Herder message immediately,
including while the provider is still answering. The stop survives in-memory
backoff and does not carry approval into a retry. If the pairing changes or
cannot be verified, neither a later action nor a new model request nor the
old reply may cross that boundary. Already started operations still need
their own completion or uncertainty record.

### Scoped file operations

[ADR 0139](../adr/0139-lulu-scoped-files.md) limits one paired decision to
one in-memory plan. Reject incomplete or redacted cards, unknown modes,
unverified roots, overlapping directories and repeated choices. Fail closed
when a custom guard or deny rule is present. A model, shortcut for ordinary
approvals, saved rule or quoted command cannot grant this access.

Check the live binding, policy and cancellation before dispatch and at
operation boundaries. Allow five minutes to choose and five minutes to
start the requested operations. An operation in progress can finish.
Never persist a one-time decision across restarts. Neither a refusal nor a scope
change executes the plan.

Desktop notifications for these requests show only a prompt to open the
complete card. Do not display paths or replacement text, and do not attach
actions to a shortened notification. A paired owner may revoke without
spending conversational budget. Accept one final period or exclamation
mark only on an explicit refusal or revocation. Keep the same target
checks and require exact approval text. Retire authority synchronously on shutdown
or reconnect before draining sockets, background jobs or other services.

Archive only top-level PDF, DOCX, XLSX and PPTX names starting with a
valid YYYY-MM month followed by a space, hyphen, underscore or extension.
Inventory at most 10,000 entries and 200 matching names in total before
moving anything. Skip unsafe links, changed identities, cross-volume moves
and existing destinations. The first explicit step may create one named
month folder before inventory.

Limit a one-step edit to an owned regular non-executable UTF-8 Markdown
or text file up to 1 MiB. Reject hidden components, known agent instruction
files, links, concurrent changes, ambiguous matches and oversized results.
Pass replacement text through a pipe. Do not read the file body before
approval or include unrelated content in the result.

### Project edit decisions

[ADR 0140](../adr/0140-lulu-project-edits.md) covers a separate owner
choice. Use only signed-helper operations with the same file limits as a
one-step edit. Require an owned, verified project directory, including
its device and birth identity. A system location, a home directory, an app
profile, overlapping roots or a symlink cannot supply a project scope.
Reject likely credential and instruction filenames. Continue to apply
guards, secret redaction and deny rules before each mutation.

Match the live installation, owner, binding, database row and local receipt.
Evaluate incoming owner instructions independently. Recheck at dispatch,
including after restart. Unverified authority never starts an edit. An
earlier request cannot inherit a re-grant. Revoking stops new operations
before replying. An already-dispatched edit may finish. This decision
grants no command, archive, network or delivery capability.

## Discovery boundaries

A desktop opt-in permits bounded, redacted clues and public evidence to
reach the configured model service. No prompt, name, free-form query or
model-supplied link becomes a web request. The Host constructs an anonymous
GET to the GitHub API from an allowed repository and record. For a job or
paper, select a fixed public search and use only a checked record ID on the
same provider. Verify the board path or paper revision before ranking.
For admissions check the university, column, dated path and article title.
Only the configured model receives study text during the check. Never
read a path, an attachment, a mailbox preview or an unconnected group as
an original. A forward is ineligible. Changed profile and document revisions
invalidate stale controls. See [ADR 0161](../adr/0161-lulu-opportunities.md)
and [ADR 0162](../adr/0162-lulu-academic-originals.md). Apply Lookup's
public-address and size checks and reject redirects. Treat letters, page
text and both model outputs as data. No approval, file, command or delivery
capability is exposed to a model. See [ADR 0160](../adr/0160-lulu-local-discovery.md).
The optional [discovery conversation](../adr/0163-lulu-discovery-conversation.md)
renders evidence as inert text. Its scoped transcript is outside owner memory.
Phone opt-in permits code-only notices and answers with evidence when the
paired owner asks. Disable conversation to revoke phone delivery too.

## Upgrade copies

Before a schema change, create an independent private rollback copy
([ADR 0147](../adr/0147-lulu-upgrade-copy.md)). Never reuse a file because
its timestamp matches. Check the copy and publish without replacing any
other file. Treat failure as a reason to stop before migration. The copy
contains private plaintext data. Recovery to an earlier version requires
a separate, new directory and must never import later permission receipts.

## One owner-authorized project test

[ADR 0141](../adr/0141-lulu-project-tests.md) defines two disjoint
one-request decisions. Require the current linked owner and a complete
card, even in automatic mode. Reject requests under custom guards, deny
rules, blocked locations and profile overlap. Recheck before dispatch,
between steps and during execution. Do not expose the runner through
a worker tool, prompt, PR event or persisted rule. Never remember either
standalone decision as project authority.

An approved restricted test can use the original directory, selected
CommonJS inputs, Node, system runtime files and one temporary cache
descriptor. Deny ordinary file reads and writes, other executables and
network access to the test and its descendants. A separate high-risk
machine choice can access account files and the network. Never infer
this choice, retry automatically or carry it to a new request.

[ADR 0149](../adr/0149-lulu-test-inputs.md) allows an owner to revise
one pending restricted run. Pin every retained input and its parent.
Hand only selected file descriptors to the runtime. Keep the original
entry, project, runtime, scratch limit and process restrictions. Never
persist an external module in a project action.

A project controls its output and can hide a denied operation. Keep raw
output private. Report the project name, observed exits and unstarted
steps. A zero exit does not verify that the assertions ran or passed.

## A fixed check after a verified edit

[ADR 0145](../adr/0145-lulu-project-check.md) adds a separately selected
project action. An existing edit-only choice stays edit-only. Pin one
restricted entry, its named modules and the observed runtime identities
to the decision. Reject noncanonical records, different projects, an
external cache and missing containment. The same decision must remain
valid through both steps. Check the held inputs again at launch.

Do not run a test on a failed, ambiguous or unconfirmed edit. Keep the
confirmed edit in the result after cancellation or a test failure.
Revocation blocks pending steps and stops the active restricted group.
No test can inherit the document, install, network or machine access.

## Terminal refusal in a paired owner turn

A closed request rejects pending and late tool calls. For a terminal
permission denial, include the end-of-turn signal in the ACP response
as specified by [ADR 0144](../adr/0144-lulu-terminal-denial.md). The
Pi bridge clears queued messages and orders the abort before releasing
the denied call. A missing or delayed session cancellation cannot permit
a fresh model request from the refusal. Keep ordinary tool denials local
to the call. A new owner instruction has its own lifetime.

For a draft from a watched PR, check the live pairing before and after
the read. Match the reminder version and relay again before returning
feedback to the model. A failed check discards the feedback. Reading it
ends tool use for the turn, even if the read fails. See [ADR 0137](../adr/0137-lulu-follow-up.md).

## Mac folder checks

Follow [ADR 0142](../adr/0142-lulu-folder-checks.md). Keep checks local and
optional. Accept only the panel's current main frame. The renderer selects
a standard folder and either listing or temporary creation. Never accept
a supplied path. Check all listings without writing. Report unavailable,
unverified and cleanup outcomes separately. A check grants no authority
to a task. Revalidate actual operations independently. Closing a panel cancels
its folder probe. Each panel owns its busy state.
## Passive sidebar access

Only the fixed Accessibility status action is exposed to setup. Do not
prompt or inspect a window during that check. The direct owner route in
[ADR 0143](../adr/0143-lulu-private-titles.md) can invoke one packaged
read-only helper with no supplied target, command or selector. Check
the session, foreground process signature, supported version, window,
sidebar shape and visible link before reporting the separate title.
Reject malformed, mixed, truncated or unverified rows as a whole. Never
treat a failed read as an empty list. Do not request file access, use a
screenshot, inspect local records or fall through to a general agent.

The model's new-topic choice does not confer permission. With a pending
follow-up, validate the complete owner message before starting separate
work. A target choice alone cannot start a worker. Recheck any target
retained while asking for a missing edit against the live version.

## One edit with an explicit machine choice

[ADR 0146](../adr/0146-lulu-edit-and-test.md) permits exactly one
additional card shape. It has one verified edit path, its named project
and the two distinct choices to edit only or run the full sequence.
Exclude revisions, persistence, external roots and restricted modes.
Accept only a fresh owner instruction, before resolving standing
permissions. The file helper and launcher must agree on the directory.
Check the command inputs before starting the full sequence and at launch.
A changed root, incomplete edit or lost authorization stops later work.
The machine choice has the same risks and limits as a standalone run.

## A one-time reference for a project

[ADR 0148](../adr/0148-lulu-project-reference.md) keeps both reads out
of the saved action. Accept a decision only from the paired channel or
its pet. A direct invocation cannot approve a file step. Require a single
project, one file beneath it, and a separate reference outside it and
the profile. Check deny rules and reject hidden paths, links, changed
metadata and invalid text. Use the helper with both descriptors held.
Keep file contents local and report only equality or a stopped check.

A valid difference is a completed comparison. It may precede an explicit
project choice. Invalidate the pending read if the owner revokes, the
pairing changes or a newer project offer supersedes it. Recheck the
project and any test inputs before saving. A later comparison requires
its own one-use card even for the same two files.

## One edit with a restricted check

[ADR 0150](../adr/0150-lulu-one-time-check.md) combines one verified edit
with a fixed project-local test. Require the same root identity, the
selected script and modules, the project-local scratch file and a live
launcher preflight before the full choice can write. Keep the script
outside the document. Recheck the original inputs when launching. Never
reuse this choice for another action, a machine command or a later task.
