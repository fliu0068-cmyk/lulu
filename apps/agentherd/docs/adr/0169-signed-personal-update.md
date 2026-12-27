# ADR 0169. Sign the program separately from the private service connection

Status: Local implementation, 2026-12-27. Extends [ADR 0167](0167-private-owner-controller.md).

## Context

A private pilot may need code fixes while its service owns an active conversation.
Replacing the whole installation risks changing credentials, delivery counters and
the locked runtime. A stolen connection credential must not authorize new code.

## Decision

Use a fixed forced command and a separate, independently verified OpenSSH signer.
Keep the SSH host key, signing identity, fixed runtime, installed dependency trees
and OS supervisor outside the program update. The trusted signer authorizes code
execution as the service account. A signed package names the exact current revision,
runtime and bootstrap files. Permit only the program entries for this adapter
and unchanged dependency manifests, locks and SDK settings.

Serialize activation under an exclusive lock. Validate imports in a new directory
that links to the two existing dependency trees. Switch one local symlink only
after successful checks. Keep the profile outside that tree. A supervisor restart
is a separate owner operation. The Mac client continues to use only the two
commands in [ADR 0168](0168-private-mac-connection.md).

## Consequences

Rollback requires a new signature over compatible earlier code and the current
predecessor. Never rewind the profile or replay an old package. Changing the runtime,
dependencies, gate or an incompatible database requires separate provisioning or
recovery. The trusted OS account and its administrators can still alter the site.
The signature does not attest to the contents of installed dependencies. An atomic
switch alone cannot guarantee power-loss durability or prove that the new daemon
started. See the [operator guide](../../../../scripts/lulu-v2/personal-update/README.md).
