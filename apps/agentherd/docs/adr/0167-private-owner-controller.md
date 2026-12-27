# ADR 0167. Manage one private profile independently of chat

Status: Local implementation, 2026-12-27. Extends [ADR 0166](0166-personal-service-host.md).

## Context

An unpaired owner cannot open the device API to fix a missing login. A closed Mac
cannot supply the short-lived pipes required by the standalone command on every
server restart. A private pilot needs bounded delivery and an explicit way to pause.

## Decision

Ship the controller only with the optional Weixin adapter. Run one Node 24 daemon per
private profile. Its local Unix socket has no network listener or generic command.
The owning OS account controls that socket. A separately authenticated private link
can carry one management exchange. A device still needs its own one-use invitation,
pinned TLS leaf and revocable session. A device token grants no management rights.

Use a separate SQLite exclusive lock for the daemon. Only the lock holder may replace
an abandoned socket. Share the host's initialization, profile checks, TLS listener,
model budget and recovery code. Its managed entry does not install process handlers,
read operator input or set a process exit code. Stop and settle the listener and
writer before allowing another start. Run QR login in a fixed disposable child.
Discard its output and expose only a bounded image, verification prompt and final
result through the private connection.

Keep a 0700 profile and private 0600 regular files owned by the account. Seal the model
credential, verified login, latest scoped reply context, pause intent and pilot counter
with AES-256-GCM and a fresh nonce per write. Keep an independent random key in
`manager.key`. Use a versioned authenticated envelope in `manager.sealed`. Sync a new
file, atomically rename it, then sync its directory. A write fault disables further
submissions. The conversation store contains neither key nor reply token.

The OS account, its administrators and backups containing both files are trusted.
File encryption does not protect against those principals or malicious rollback of
a whole profile. Keep the entire directory private and exclude it from artifacts.
Never restore an older counter independently. Recovery from a partial initialization,
inconsistent state or a lost key requires an owner decision.

Record a creation intent before opening a new database. A missing established
database cannot be re-created. A successful start records resume intent. A deliberate
stop clears it before quiescing. A same-account rescan clears the previous context.
Only a fresh verification in the current process can authorize a renewal. A crash
before activation requires another scan. The generation stays fixed.

## Consequences

The ordinary CLI and desktop keep their separate contracts. The extra daemon is
specific to the private pilot. Its send cap counts each submitted part before I/O.
An interrupted reservation may consume a slot. Lost results remain unknown. A
successful empty poll restores a matching context without requiring new input.
Separate evidence is required for a remote connection, real delivery and phone
visibility. See the [management protocol](../spec/10-personal-service.md#private-owner-management).
