# ADR 0165. One owner conversation in a separate Lulu service

Status: Local implementation, 2026-12-27. The existing AgentHerd Host stays compatible.

## Context

The [desktop integration](0134-lulu-native-weixin.md) shared a supervisor on the Mac.
The owner also needs to continue while that Mac sleeps. [Discovery](0163-lulu-discovery-conversation.md)
previously kept its own limited conversation. A reply on a phone could refer to an opening
that the next ordinary turn did not know about. A separate phone runtime was already
[retired](0135-retire-phone-runtime.md). Starting both listeners again would duplicate work.

## Decision

Add an opt-in, isolated personal entry on Node 24. Use the existing Pi-derived loop
([ADR 0020](0020-fork-pi-agent-loop-track-upstream.md)), provider types and a narrow redaction export. Build a
read-only tool set explicitly. Do not construct Herd, Host, ACP clients, MCP, a shell, a
script inbox, a task supervisor or an approval pipeline. The embedded coding product keeps
its guard list, rules and human fallback. An explicit owner request with a unique target
and fixed content is the authority for a supported personal operation. A question, a
quotation, a replay or an ambiguous target cannot supply that authority. An unresolved
new input pauses related work. There is no personal approval queue.

Use a local SQLite writer on the service machine. Device clients have a small authenticated
interface. They never open SQLite over a network. Keep service order, immutable record IDs,
owner text, provider receipts and artifact versions separate. A binding generation owns its
cursor and provider references. A device session belongs to one owner. A new binding cannot
inherit an old transport credential. Use one listener only. An exclusive SQLite lock protects
a local database, not two machines. A real switch still needs a verified handover.

Admit a batch with its cursor before model work. Record a provider claim in a short
transaction. Perform network I/O outside it. A crash after the claim leaves the result
unknown until independent evidence arrives. An accepted request is not evidence of receipt
on a phone. Local retries do not create a new operation. Import records as history only,
preserving deletion intent, conflicting edits, unknown results and explicit stops.

## Consequences

This is a Lulu-specific change to the server, platform and conversation defaults. It
does not authorize a remote listener, a migration, an account change, a release or an
automatic decision in the coding product. It does not alter the existing protocol.
A compatible backup and all later changes are required before rollback. Do not start
the old Host on a personal database. Android and iOS get channel content only through
the configured provider. Real reachability after silence remains an independent check.

## Local implementation boundaries

Keep interest evidence, optional provider decisions and phone delivery on the same
writer. Never give the research provider a sender. A wake hands the channel one
message ID. If verification requires I/O, release the writer, perform the read and
claim again from current state. The desktop passes only presence or a versioned
selection across the bridge. The privileged process holds the device credential
and the chosen filesystem destination.

Use the existing locked Vite toolchain to emit separate experimental directories.
The service build uses the workspace's yaml 2.9.1 as a direct build dependency to
derive a production lock from the pinned closure. It is not a service runtime import.
The Pi loop and redaction helper are bundled with their notices. The two Pi model
libraries remain external at 1.5.0. Neither experiment belongs under the normal
desktop packagers' copied inputs. Building a directory is not an install or a release.
