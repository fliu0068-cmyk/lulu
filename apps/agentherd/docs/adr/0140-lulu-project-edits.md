# ADR 0140. Remember an exact edit for one verified Lulu project

Local implementation. Extends [0139](0139-lulu-scoped-files.md).

Approving an individual edit says nothing about future requests. A project
choice needs its own card with the full directory, the one allowed action
and the revocation instructions. No file changes when the owner accepts it.
The next standalone exact edit from that owner can use the choice. Give no
such authority to the conversation model, ACP, an external event, quoted
text, attachments, a worker or a recovered conversation.

Keep a separate strict table in schema 23. A decision has a fresh random
revision, action version, confirmation surface and time, canonical path,
device, inode and directory birth time. Scope it to the current profile
location and directory identity, owner and paired account generation. A
private empty receipt in the profile is named by the digest of all these
fields. No project file, old rule or version 22 decision creates a receipt.

A matching row alone cannot start a change. Remove its receipt before
removing the row on revocation. Restoring a database backup then leaves
an inert record. A new confirmation can replace that exact stale revision.
This protects against partial restores or damaged records. A process able
to modify the entire private profile, including its receipts, is outside
this boundary. A complete profile restore still needs a matching installation
identity. Never copy grants between installations.

Capture the revision before the first asynchronous check. Only a current
direct owner message can start a fresh request. The adapter supplies the
original timestamp of standalone Weixin text outside the public message.
An older or unverified message cannot use a later choice. Both surfaces
share one Host. Recheck the decision, binding, time limit and deny rules
synchronously just before starting the helper. Revoking and granting again
creates a new revision. Already-started work finishes its identity checks
and reports the outcome. Never replay a pending request on restart.

The native helper holds the project descriptor and resolves the parent
beneath it without following links. Check the enclosing project, parent
and target again at use, including immediately before swap. A change of
volume, missing helper or uncertain result does not permit another attempt.
Independent writers may race the final swap as described in ADR 0139.

The only versioned category is one literal edit in an existing, ordinary
Markdown or text file. Rules, agent settings, archive operations, commands,
temporary references, network calls and sending files keep their existing
approval paths. This choice does not change a model's approval policy.
