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

## Research and reflection

[ADR 0183](../adr/0183-separate-research-from-openings.md) extends the design for the
next iteration. The [source preview](../../plans/027-lulu-openclaw.md)
still runs a combined cycle. The following requirements await implementation
and [separate evidence](07-delivery.md#lulu-research-and-openings).

### Interests and authority

- Keep an explicit owner watch tied to its original instruction, revisions
  and deadline. An inferred interest can cite independent owner statements
  across days. Repeated delivery, quotations, assistant messages and feedback
  about style supply no extra support. Weak evidence can expire.
- Keep Lulu's own questions and reflections separate from owner facts.
  A public subject may enter a research round only under an applicable
  opt-in grant. A grant for owner watches does not cover Lulu's curiosity.
  Without a matching grant, keep the idea private and make no external call.
- Before a read, a write or publication, check the current scope. Stop or
  correction cancels stale work. Forgetting removes the relevant evidence,
  dependent findings, suggestions and derived associations. Preserve enough
  non-content replay state to reject old work. This leaves previously sent
  messages and separately managed owner memory under their own controls.

### Independent work

| Activity | Reads and records | Completion |
| --- | --- | --- |
| Observation | After a verified owner turn, keep the minimum evidence and its revision. | Apply in input order or hold unresolved evidence. Native chat never waits for classification. |
| Research | Use only allowed public terms and sources. Check original versions within a bounded round. | Save what changed, what remains unknown and the reason for a next check. A known article does not exhaust the remaining search budget. |
| Reflection | Review accrued evidence, earlier gaps and feedback. | Propose a next question, revise Lulu's own view or retire a stale lead. No direct send, new owner commitment or implicit grant. |
| Opening | Select a current finding, unfinished topic or optional social question. | Recheck relevance, freshness, consent, activity, quiet hours, frequency and recipient. Skip, defer or publish one assistant message. |

A completed research round can produce zero openings. Saving a finding
uses no opening allowance. Check the research grant and budget before
each provider call. An empty queue needs no model call. A disabled source
or exhausted research budget must never borrow foreground permissions.
Once sending is eligible, re-read a cited original
and compare its version before publishing. If the source changed, invalidate
the draft and return it for review. If the owner is busy, leave the finding
available until it expires. Never flush a backlog just because quiet hours end.

### Recovery

A failure to read a source is distinct from finding no change. Record the
gap and release the round so another eligible subject can advance. Surface
unresolved input and retain the affected hold across restart. If a potential
withdrawal cannot be scoped, suspend all work it might affect until the
original has been reconciled. A later unrelated reply cannot clear it.
A research checkpoint and a publication attempt have different identities.
An unknown submission stays visible for reconciliation and is never replayed
automatically. Neither hold consumes or cancels an explicit reminder.

## Failures and rollback

Track model failure, unavailable tool, rejected operation, local publication,
channel acceptance, unknown submission and confirmed receipt separately.
On a model failure do not silently replay or change provider. A failed
background run cannot cancel a valid reply. An interruption that might hide
a stop freezes affected actions until continuity is established.

Stop the new host and detach clients before returning to any previous
receiver. Leave each data directory intact. Switching hosts does not undo
a sent message or make an unknown result safe to resend.
