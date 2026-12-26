# ADR 0163. Keep discovery conversation separate from owner commands

[Lulu #105](https://github.com/fliu0068-cmyk/lulu/issues/105) adds an optional
conversation to [local discovery](0160-lulu-local-discovery.md). An existing
opt-in for reading evidence does not grant permission to send it to a phone.

Persist the transcript, evidence version, local reference and channel receipt
in the active discovery journal. Merge these lines into the pet's conversation
by time. Render the text literally. Do not append owner turns, task cards or
tool instructions to the shared Herder history. A local reference is a handle
for the owner, never an approval. Commit it before showing the line. Do not
replay old messages on reconnect. Retain the last 128 conversation lines.
Withdrawing a study removes the associated local lines, including a combined
digest that quoted it. It cannot recall a copy already sent to a model or phone.

Before a digest, re-read at most four eligible originals using their original
capabilities. Check current consent, version, owner evidence, source authority,
expiry and quiet hours again. Validate the stored ID and canonical link against
the current source. Use the original job, release, mailbox record or dated
admissions article, even if a different entry now heads the list. For arXiv,
open the saved version and verify it is still last in the submission history.
Never follow an arbitrary saved URL. Withhold changed or unavailable evidence.
Neither selection nor review creates a subscription.

A separate switch allows the paired owner to get a short notice with only
the local codes. The existing adapter needs live owner contact. Recheck at
the head of its outgoing queue. A clean service acceptance can lack a server
ID. Bind a phone quote only to an actual server ID. Never infer that a phone
displayed the text. Do not retry an uncertain send. This differs from the
recovery of [task and PR updates](0137-lulu-follow-up.md).

Only a fresh authenticated text can act on a phone discovery. Never borrow
an approval, task or relay quote. Answer from the record. Corrections apply
to the selected finding and do not create a general preference. Stop one
source, resolve one record, or request clarification. The existing task and
approval paths remain independent. Rolling back ignores the extra journal
fields and disables the conversation. Turn the switches off before reverting.

[Behavior](../spec/04-herder.md#lulu-discovery-conversation) ·
[Acceptance](../spec/07-delivery.md#lulu-discovery-conversation)
