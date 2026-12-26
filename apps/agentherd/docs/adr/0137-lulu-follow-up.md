# ADR 0137. Track follow-ups separately from desktop delivery

Local implementation for [Lulu #18](https://github.com/fliu0068-cmyk/lulu/issues/18). Live phone delivery is unverified.

A paired profile shares one Herd and PetFeed across desktop and Weixin
([0134](0134-lulu-native-weixin.md)). The desktop can display a result
before Weixin has a valid context. Holding the shared outbox open would
replay desktop messages and could delay a decision.

Keep a small journal in the existing SQLite store for each desktop link.
A task turn or read-only PR observation produces one current change per
subject. Commit it with the outbox row and any new PR cursor. Bind this
Herd to the adapter before startup replay. The shared outbox finishes when
the channel accepts the view. Only the adapter may claim the phone attempt,
inside the serialized queue immediately before sending. Check the binding
and version again for every part. A server ID enables replies. A clean
success code alone records acceptance without a quote target. A timeout,
partial write or interrupted attempt stays unknown until there is evidence
for that same attempt. Never resend an unknown result automatically.

On fresh owner contact, handle the input first and recheck pending changes.
Re-read PRs before reporting them. If the read fails, hold that PR and
continue with other subjects. An updated status supersedes the old one.
Send one short summary through the phone adapter without another desktop
card. The journal keeps identifiers, state, times and short redacted text.
Clear the text on acceptance or dismissal. Keep up to 128 settled task
references. Outstanding attempts stay separate from this limit.

Give confirmed PR watches their own cursor in the existing GitHub poller.
They have no worker, directory or write grant. An existing delegated watch
keeps its owner and wake policy. Share poll reads and suppress duplicate
notices. Quoted messages, owner wording and candidate versions help the
Herder choose a target. They never grant approval. Retain the existing
session, folder, model and file pickup rules from [0136](0136-lulu-weixin-page-pickup.md).

Rollback disables the paired callbacks and continuation tools. Preserve
unknown attempts and deduplication state. Never replay the conversation to
reconstruct deliveries or subscriptions.
