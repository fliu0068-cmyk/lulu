# ADR 0166. Run the personal service without a desktop process

Status: Local implementation, 2026-12-27. Extends [ADR 0165](0165-lulu-personal-service.md).

## Context

The library alone has no process lifetime, listener or credential source. The owner needs
to disconnect a device and reconnect it to the same writer. Loading the library must remain
safe for recovery and for tests.

## Decision

Keep `run.mjs` inert. The separate Node 24 `host.mjs` command initializes a new private
directory or opens an existing one. Serving requires a TLS identity for 127.0.0.1, an
explicit unprivileged port and a matching owner profile. Reserve the endpoint before opening
the writer. Apply the profile check inside the exclusive transaction before recovery. Reject
an absent database on restart, an unexpected binding and a different mode. A local operator
can issue one-use invitations and revoke individual devices without an HTTP administration
route. Session files and private keys require owner-only access. A bearer credential never
belongs in a command argument or diagnostic.

A rehearsal uses labeled replies and explicit synthetic controls. The optional DeepSeek Flash
mode reads one key from inherited pipe 3. It has separate storage and no ambient credential
discovery. Charge every HTTP attempt to a durable count before calling the fixed provider.
A tool continuation costs another slot. Stop at the configured limit, reject redirects and
disable retries. A paid request interrupted by a process exit becomes a visible hold.
A per-request output cap and an attempt count are not a monetary limit.

Keep the Weixin SDK and QR UI outside the default service build. The optional adapter takes
a separately verified account and never opens the desktop channel database. Admit inbound
pages independently of outbound calls. Keep the recovery barrier until a successful empty
page. A failed or cancelled poll is insufficient. A one-shot phone check has an in-memory
writer and a single exact reply. It cannot act as a permanent listener.

### Listener lifetime and managed renewal

The HTTPS endpoint and the listener have separate lifetimes. A settled listener closes
its binding's recovery barrier. Keep the endpoint available until the operator stops it
or a host invariant fails. Notify the manager of changes in polling availability. The
standalone host cannot reconstruct authentication or start a replacement listener.

The opt-in managed profile uses the existing read-only conversation tools. Only the
sequence returned from a new authenticated device submission can cross the recovery
barrier for an answer. Do not persist that privilege or apply it to pending work. A
newly verified login for the same binding can remove a rejection block on one start.
The manager must discard the prior send context. Keep historical receipts, device
sessions and cursor position. Cancel old unsent work before polling resumes.

## Consequences

The loopback server is useful for local pairing and host checks. It cannot make a sleeping
Mac reachable. A remote switch requires private routing, an independently verified listener
handover, secure account custody, recovery and owner approval. The local lock and receipt
do not prove exclusive ownership on other machines or visibility on a phone.
