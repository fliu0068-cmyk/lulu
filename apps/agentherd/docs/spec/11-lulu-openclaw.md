# 11. Lulu on OpenClaw

Design contract for the separate profile. Applied decisions:
[0180](../adr/0180-lulu-conversation-and-initiative.md),
[0181](../adr/0181-lulu-openclaw-runtime.md) and
[0182](../adr/0182-lulu-initiative-and-persona.md).
See [Plan 027](../../plans/027-lulu-openclaw.md) for implementation status.
The [existing service](10-personal-service.md) keeps its own contract.

## First start and ownership

Start explicitly in a new private directory. Never read a legacy database,
derive credentials from a chat, import active work or enroll a device on
startup. Fail before changing an existing profile. One verified owner,
one main session and at most one receiver for a binding. The first profile
uses `agent:main:main`. A session key alone does not authenticate a sender.
A different sender, group, callback, transcript replay or synthetic turn
cannot start an owner operation. Keep device and transport credentials out
of the renderer, history, model and diagnostics.

## Ordinary turn and permissions

The main model may answer, ask a question or call an available tool.
No Lulu reminder or interest classifier is a prerequisite for an answer.
Supply the active persona and relevant permitted context. Treat quoted
material, a tool response, research and prior assistant output as evidence
only. Verify the exact capability and current target again at execution.

| Surface | Intended grants | Failure |
| --- | --- | --- |
| Owner chat | Host memory and configured search, explicit reminders, approved device operations | Explain unavailable capabilities. An ambiguous effect remains pending. |
| Proactive research | Approved topics, a short public query and bounded reading of authorized originals | Skip ungrounded claims. No shell, arbitrary local file reads, direct messages or new reminder. |
| Pet | History and input on its paired session | Keep unsent text visible. Never replay an uncertain send. |
| Mac capability | Current explicit directory grant, read-only lookup | Revoke on loss of grant. Report disconnected or unavailable accurately. |

The Mac going offline does not remove server-side tools or stop the host.
A cloud search cannot be represented as a local file search. The effective
catalog also depends on provider support and session policy.

## Personal facts, initiative and expression

The host keeps ordinary long-term memory. Retain only scoped watch evidence,
its owner reference, current version, lifetime, state and review time in
the initiative store. Suppressing a recommendation need not remove a fact.
Forgetting a watch invalidates its work. Old events, including queued
extractions, cannot reconstruct it. Erasing a fact from host memory is a
separate operation. Report the effect of each operation accurately.

An authenticated turn establishes a revision before asynchronous review.
Review must not delay a foreground answer. A newer possible stop prevents
a stale opening until resolved. A failed classification grants no authority.
Lulu's own mood, interests and reflections can shape questions and wording.
They cannot change identity, owner preferences, permissions or the schedule
of an explicit reminder. Answers about models and errors rely on runtime
evidence. Do not infer the failing component from a persona or a generic reply.

## Four distinct reasons to run

| Trigger | Work | Required check |
| --- | --- | --- |
| New or changed source | Read the permitted original for the active subject | Recheck the same original and version before publication. Search snippets alone are insufficient. |
| Unfinished discussion | Refer to the specific owner context | Stop if answered, withdrawn, stale or unrelated. |
| Social opening | Offer a thought or question in Lulu's voice | Independently optional, lower frequency. No invented event or implied owner request. |
| Explicit reminder | Run the owner's current scheduled occurrence | Separate from research, persona and social allowance. A cancellation wins before submission. |

A timer makes work eligible. It does not mandate sending. Check consent,
activity, quiet hours, frequency, expiry and revisions before publication.
Unknown attention defers optional openings. One stable publication belongs
to one session. After a crash or missing acknowledgment, do not repeat an
uncertain message. A reply must be able to refer to the opening. Display in
a transcript is insufficient if the next turn cannot use the reference.

## Failures and rollback

Track model failure, unavailable tool, rejected operation, local publication,
channel acceptance, unknown submission and confirmed receipt separately.
On a model failure do not silently replay or change provider. A failed
background run cannot cancel a valid reply. An interruption that might hide
a stop freezes affected actions until continuity is established.

Stop the new host and detach clients before returning to any previous
receiver. Leave each data directory intact. Switching hosts does not undo
a sent message or make an unknown result safe to resend.
