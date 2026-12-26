# ADR 0160. Separate local discovery from owner instructions

Implemented for [Lulu #98](https://github.com/fliu0068-cmyk/lulu/issues/98).

An owner may benefit from a new release without having requested a watch.
An inferred question carries no authority to act. A scheduled Herder turn
would carry the wrong identity and a long lookup could hold up the owner's
conversation. Keep a cancellable worker in the desktop Host. Give it a
tool-free completion function and a reader for one original record. It has
no Herder command, approval, task, subscription or outbox interface.

The planner picks an index into known public sources, cites owner evidence
and sets a short validity window, or returns null. No free text becomes a
public query. Start with a small public release catalog. For a new GitHub
letter being sorted, use the still-active source's repository and a numeric
record ID. The first mailbox poll remains silent. Offers, automatic intake,
scripts, mail, timers and other channels do not grant discovery access.

Reuse [Lookup](0071-look-things-up-and-keep-the-board-short.md) for a bounded anonymous
HTTPS GET. Refuse redirects and require matching first-party record fields.
The second decision cites an exact passage. A search snippet, a letter, an
unreadable source or a model guess cannot serve as that passage. Recheck
the profile, owner context, topic controls and record before committing.
The feature never changes [mailbox filing](0099-a-mailbox-for-the-herder.md).

Keep state under a scoped key in the existing SQLite store. The hosting
profile owns its history. On a binding change, exclude earlier unscoped
turns, notes and subscriptions. A renderer command carries the live session
and a resolution also carries the fact version. Reopening Settings can
recover the current view without replaying a conversation or a notification.
With local review alone there is no channel receipt or automatic digest.
[ADR 0163](0163-lulu-discovery-conversation.md) adds separate, optional delivery. Turning discovery off
cancels the worker and keeps history. Older builds ignore the keys.

[Behavior](../spec/04-herder.md#lulu-local-discovery) ·
[Acceptance](../spec/07-delivery.md#e2e-lulu-local-discovery)
