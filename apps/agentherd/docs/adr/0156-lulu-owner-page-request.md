# ADR 0156. Bind natural pickup to a fresh owner request and a report

Local implementation for [Lulu #84](https://github.com/fliu0068-cmyk/lulu/issues/84).

[0136](0136-lulu-weixin-page-pickup.md) requires an explicit owner choice.
A quote or a one-use code is useful when the owner needs to choose. On a
single current page, requiring either disrupts the conversation. The set of
eligible files alone cannot say what the owner is talking about.

Keep the one paired channel. Attach an in-memory proposal to the original
inbound message by object identity. Pass it through the existing owner
request only on a fresh Weixin turn. Never persist this function or add it
to the public channel protocol. The Herder can propose pickup as a single
tool call and copy distinctive words from the request. It cannot supply
a path, version, credential or destination. The Host checks the entire
request independently, including the owner as recipient. Unclear wording,
refusals, advice, mixed input and unsupported qualifiers supply no grant.
An unverified claim of delivery cannot stand in for a successful tool call.

Track accepted reports in this channel run by task, exact write, follow-up
key and delivery attempt. Only the current conversational focus can select
a sole report by implication. Incoming turns consume the focus. A changed
topic, a private lookup or an uncertain later report precludes guessing.
The transport context is just the address for the current reply. Reject
old requests and recheck context before upload and attachment delivery.
The original code can expire independently of a new request. The 24-hour
write limit and [0155](0155-lulu-page-receipts.md) still apply.

When ambiguous, ask once for a distinguishing title or visible position.
Keep the entire ordered candidate set for five minutes after an accepted
question. Check the whole set for uniqueness, including off-screen matches.
A new report, a different owner message or a stale choice cannot change
the selected version. A recovered report under [0151](0151-recovered-page-pickup.md)
can establish fresh focus. No previous conversation is reconstituted.

Record the latest attachment attempt separately from the report, keyed
by a digest of binding and version. Retain time and outcome only. A crash
while sending becomes unknown on next open. A success code can establish
service acceptance without creating a quote target. Only a fresh, full
quote of that exact attachment can record the owner's statement of
receipt or opening. A new attempt retires earlier confirmation targets.
No automated resend. Warn on an explicit new request after uncertainty.
The ordinary channel cursor pass expires old attachment states.

Rollback removes the proposal hook and keeps explicit verified pickup.
The extra local table can stay unused. No change to paired accounts,
approval grants, supported file types or destination. Speech recognition,
phone receipt and opening still require real-device verification.
