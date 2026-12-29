# ADR 0172: Deliver one immutable original to its owner

- Status: Proposed, implemented and tested with isolated devices
- Date: 2026-12-28
- Related: [0165](0165-lulu-personal-service.md), [0167](0167-private-owner-controller.md), [0168](0168-private-mac-connection.md), [0170](0170-managed-usage-policy.md)

## Context

A name can identify several files. An owner can request an older version after
editing the same draft elsewhere. A queued phone return can outlive its reply
context. A Mac can lose its device session while a native save dialog is open.

## Decision

Keep the request, publication cutoff, version and verified bytes on the personal
writer. The optional file interpreter accepts a small set of direct instructions.
Save under the request's step key and bind the receipt to the resulting version.
Preserve both branches of an explicit same-base edit from two devices. A private
edit cannot authorize any other action.

Use the existing single listener and locked provider SDK. An owner return can
upload only the claimed snapshot, using an owner-scoped ticket, a fixed HTTPS
upload endpoint and a live reply context. Recheck the request after upload.
The final file message uses the same managed counter as a text submission.
A provider's acceptance, a statement that the owner saw the file and a statement
that the owner opened it remain separate facts.

The Mac main process controls both the path and the bytes. Stage a private file in
the chosen directory. Sync it and recheck the selected version and device.
Read back the staged bytes, then link the verified inode to a new name exclusively. No automatic open.

## Alternatives

A filename or latest-version shortcut loses historical identity. A link alone
does not deliver an original. Writing to the final name directly can expose a
partial file. A replacing rename can overwrite an existing owner file.

## Consequences

A server check and a local filesystem publication cannot be atomic across hosts.
A revocation after the last check can race publication. Filesystems without hard
links fail the export. A process crash can leave a private staging file. The
provider may already hold uploaded bytes when a stop prevents final delivery.
Never retry an uncertain submission. The configured profile, provider reachability,
native dialog and actual owner experience require independent verification.
