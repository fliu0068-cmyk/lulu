# 06. Security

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

### Desktop task invitation for Weixin

Discovery starts empty. The desktop may invite one task for a report or
for text and replies. Check the binding, directory identity, profile and
native session at each use. Check the Pi session against all persisted
tasks, including those outside the restore window. Reject case aliases
and ambiguous desktop resumes. Repeat the ownership check inside both
the prompt reservation and reply transactions. Pin the launch configuration for text. A
three-minute invitation requires an explicit phone confirmation. The
fifteen-minute grant conveys no desktop approval or file delivery rights.
Check the report again immediately before dispatch. Reclaim cancels the
local attempt and leaves any external effect subject to reconciliation.
Persist the request reservation independently of the grant. See ADR 0126.

### Desktop process retirement

Pin a waiting invitation to a specific live connection and input generation.
Invalidate it on desktop intervention, including a steer that the existing
turn absorbs. Revoke MCP access before retirement. Refuse handoff if the
old Pi cannot prove a clean exit, has pending work, produces late tool or
permission activity, or the backing file changes. Keep a task-specific release
ID through isolated load. Only the matching transfer may atomically
exchange it for a pending prompt after verifying the session fingerprint.
An interrupted transfer requires a successful desktop owner turn.
Keep the restriction through reporting. Before clearing it, verify the
connection remains active and check the persisted task in the same
transaction as the cleanup. Require exclusive session ownership, a done
stage and the expected version and redacted report. Require both desktop
and isolated Pi to exit cleanly and drain their output. Any late tool
event during isolated shutdown leaves the write unconfirmed, even if
the model already produced a reply. See ADR 0127.

Queued Weixin continuations and background investigation permissions are
process-local. Persist the note, goal and progress separately. Ignore
historical permission flags on read. Verified dispatch recovery may
restore observation without granting a fresh investigation.

A phone prompt reserves the task in durable state before it can reach Pi.
Only a matching reservation can commit the reply and remove that pending
marker in one transaction. A missing reply, interrupted release or restored
desktop Pi with no recorded exit blocks another text grant and automated
resume. The owner may resume the original session from the desktop. Clear
these restrictions on a successful owner turn. An isolated bridge that
observes a tool event or permission dialog during load rejects the prompt.

After an unconfirmed revoke, keep only the data required to retry revocation
in memory. Block forwarding and mode changes until verified withdrawal or
explicit local exit. A local exit cannot confirm remote revocation.

Persist the later of the exit message time and local withdrawal time
before clearing the phone restart guard. Reject older and equal timestamps
before interruption, parallel classification, journaling and media routing.
This cutoff carries no session ID, text or authority.

Journal cleanup retains goal revisions and confirmation records referenced
by unresolved or recent dispatches and deliveries. These links preserve
evidence only. Startup clears proposals even if the referenced goals
survive cleanup. Resolved chains expire with the last retained reference.

Recheck the owner binding after a background style write and before
accepting its receipt. If it changed, retain the attempted state and
withhold the preference until a valid read confirms the outcome.

Pi retirement requires an orderly exit after stdin EOF. Once the bridge
has requested forced termination, reject the handoff even if a signal
handler returns zero. Concurrent shutdowns share the same deadline.

Require complete, valid UTF-8 JSONL records with a nonempty event type
during isolated load, before prompting and after draining either Pi.
A malformed record invalidates handoff for this process even if subsequent
records are valid. Never include untrusted output in the failure message.

Matched RPC responses are handled separately. Unsolicited Pi events
before the isolated prompt or during retirement invalidate the idle
check. If the process exits and its pipes stay open for another 1.5
seconds, close the bridge's pipe handles and refuse the transfer. This
does not establish that detached descendants have exited.

Track each Pi child from spawn through exit, including startup before
the session appears in the bridge map. Begin shutdown by refusing new
work and close every tracked child. Reserve half the ACP grace period
for orderly stdin closure and a quarter for SIGTERM before escalation.

The ACP client pins an isolated Pi to its launch directory and the
successfully loaded session. Reject desktop MCP descriptors before
serialization and reject model and mode changes on this connection.
Keep the independent checks in the bridge.

On POSIX, an orderly desktop or isolated Pi bridge exit must also leave
its private process group empty. Probe only at exit with signal zero.
A surviving member or ambiguous probe blocks transfer or reply commit.
An ordinary desktop shutdown reserves the release slot before publishing
an end timestamp. See ADR 0131 for platform and detached-child limits.

If the desktop Pi shutdown reservation cannot be written, revoke MCP
and close the child anyway. Keep the end timestamp absent and refuse
phone or automatic continuation. Before an explicit owner resume, require
a durable reservation again. On restart, protect desktop Pi sessions
without an end timestamp regardless of their saved stage. Preserve any
existing release ticket.
