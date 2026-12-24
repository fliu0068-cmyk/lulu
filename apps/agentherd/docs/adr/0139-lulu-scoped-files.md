# ADR 0139. Bind one file operation to one owner decision

Local implementation. See [0138](0138-lulu-owner-request.md) and
[0136](0136-lulu-weixin-page-pickup.md).

A request to sort reports should not require a new decision for every
month. A request to edit one sentence must not let a worker change other
documents. A generic shell approval cannot express either limit.

The paired Host recognizes a small set of typed owner instructions before
the conversation model. It builds a plan from explicitly named locations.
Before a decision it checks metadata only. Core keeps the plan in memory.
Each surface shows the same version, allowed actions and expiry. A change
retires the old version before validating the replacement. A choice names
one offer and one mode. It cannot supply paths or replacement text.

Consume the decision before closing the card. Keep the inbound channel
responsive to a revocation while work runs. Revocation, timeout, shutdown
or binding loss stops further operations. Let one in-flight file operation
finish its checks. A completed move stays completed. Report uncertainty
instead of automatically trying a mutation again.

The signed Mac bundle contains a narrow helper. It opens parents without
following links and checks identities again at use. Archive moves use
exclusive same-volume rename. One literal edit uses an exclusive clone
and a checked swap. The worker receives no grant, temporary path, new
permission rule or shell access. This does not add project trust or
authority to send a file. The card and result can reach the paired owner.

The helper relies on macOS file APIs. Independent writers can still race
a final check or interrupt cleanup. Report any unverified result and leave
recovery files alone when ownership cannot be established. Do not claim
rollback, crash recovery or isolation from arbitrary local writers.
