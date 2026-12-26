# ADR 0164. Offer one offline internship when the conversation is idle

[Issue #109](https://github.com/fliu0068-cmyk/lulu/issues/109) asks whether
a useful opening can start a conversation without a deadline. Preserve
[the ordinary digest](0163-lulu-discovery-conversation.md). Raising the
rank to immediate would confuse relevance with urgency. A second delivery
queue would need its own cancellation, duplicate and recovery rules.

Only the [offline fixture](../../packages/host/test/job-demo.ts) supplies
a demo owner, a scripted model and an offline original reader. The Host
rejects a Weixin factory, separate user home or missing fixture dependency.
The renderer, saved preferences and models have no switch for this behavior.
The [replay](../../../../scripts/lulu-v2/job-demo.mjs) loads the pet alone in
a disposable profile. It accepts reads for the pet, status and tasks and
only the expected text for each step. The local channel and a scripted
Herder record both sides of the exchange. No user account, task or approval
is needed.

Verification says nothing about whether the owner has finished talking.
Use the pet's ten-minute conversation gap as the idle threshold. The
fixture supplies only draft presence and the last edit time. It has no
system activity monitor. The existing minute tick can hold one verified
item in memory for less than thirty minutes. This bounds the age of an
unsolicited line without a second timer or a durable delivery queue.
An unsent edit restarts the idle interval. Sending a turn invalidates
the original context. An unanswered turn, a busy or quiet check, lost
consent and a restart cannot create a later interruption.

Use the original digest rank and existing record. Compare a narrow set of
explicit internship, responsibility and location phrases after checking
the quotes. Never store the quoted owner passage as new evidence. Skip
the invitation when the wording is unclear. A confirmed conflict removes
the recommendation. Neither outcome grants authority to apply.

For this experiment, an invitation counts as the item's local delivery.
Commit the presentation, reference and item code in the same journal write.
The optional main-turn ID on an invitation distinguishes it from a general
digest and guards the next question. Older builds ignore that field. Keep
the normal transcript limit. A reverted material version can recover its
code while the invitation remains in the retained history.

This choice deliberately removes the invited version from both digests.
Do not reuse it for a paired profile or a product that also promises a
morning reminder. Those would require separate delivery decisions. To
return to ordinary behavior, leave the replay and use the regular app.

[Behavior](../spec/04-herder.md#offline-internship-invitation) ·
[Acceptance](../spec/07-delivery.md#lulu-internship-demo)
