# ADR 0183: Separate private research and reflection from proactive openings

- Status: Accepted
- Date: 2026-12-30
- Related: [0180](0180-lulu-conversation-and-initiative.md), [0181](0181-lulu-openclaw-runtime.md), [0182](0182-lulu-initiative-and-persona.md), [profile contract](../spec/11-lulu-openclaw.md#research-and-reflection), [issue 158](https://github.com/fliu0068-cmyk/lulu/issues/158)

## Context

An owner asks Lulu to follow a paper. A new version appears at night.
The owner permits public research overnight and wants quiet until morning.
Lulu should be able to record the change in private. By morning the owner
may have read it, withdrawn the watch or moved on.

In the [source preview at 3c723d7](https://github.com/fliu0068-cmyk/lulu/commit/3c723d7807ad1972544835909a17f1a84567e5f0),
[the ledger](https://github.com/fliu0068-cmyk/lulu/blob/3c723d7807ad1972544835909a17f1a84567e5f0/apps/lulu-openclaw/core/ledger.ts#L312-L343) checks quiet
hours, pending input and the opening allowance before
[the cycle](https://github.com/fliu0068-cmyk/lulu/blob/3c723d7807ad1972544835909a17f1a84567e5f0/apps/lulu-openclaw/core/initiative.ts#L94-L124) can research.
[Search](https://github.com/fliu0068-cmyk/lulu/blob/3c723d7807ad1972544835909a17f1a84567e5f0/apps/lulu-openclaw/src/research.ts#L19-L41) returns the first
qualifying article. The cycle checks its publication history afterwards.
A familiar article can therefore hide a new one. The preview maps feedback
to [four fixed responses](https://github.com/fliu0068-cmyk/lulu/blob/3c723d7807ad1972544835909a17f1a84567e5f0/apps/lulu-openclaw/src/expression.ts#L7-L21).
An expression label can shape a question but cannot initiate a source check.

The earlier personal service already kept
[research rounds and gaps](../../packages/personal-service/src/discovery.ts#L138-L193)
and [evidence from different days](../../packages/personal-service/src/interests.ts#L331-L363).
These are useful precedents. The OpenClaw preview has its own store and
does not inherit those capabilities by sharing the Lulu name.

## Decision

Keep the single OpenClaw host and the independent initiative module from
ADR 0182. Separate three decisions inside that module. Each can finish
without starting the next one.

1. **What deserves attention?** Keep the owner's explicit watches, tentative
   patterns in owner statements and Lulu's own curiosity distinct. A review
   can strengthen, correct, retire or forget an inference. Only an authorized
   scope can permit a search. A pattern or persona label cannot create one.
2. **What is worth learning?** When research is enabled, check due subjects
   under their own source, time and cost limits. Save a private finding with
   its evidence, remaining questions and revision. Review accumulated findings
   separately to decide what to check next and what to let expire. A quiet
   period for conversation alone does not suspend authorized research.
3. **What is worth saying now?** Evaluate an eligible finding, an unfinished
   conversation or an optional social question against current conditions.
   Skip, defer or propose an opening. Recheck scope and evidence before a
   single native assistant publication. Explicit reminders keep their own
   schedule and allowance.

OpenClaw supplies the scheduler, models, tools, session and channel. Lulu
owns the evidence and review policy. A wake grants no permissions. The
private record is neither a second transcript nor a queue of promised
messages. A finding can expire without ever entering the conversation.

## Alternatives

- **Keep one cycle and shorten its interval.** This is cheap to operate.
  More frequent checks still lose research time whenever speaking is
  disallowed and leave no durable account of an unsent finding.
- **Adopt another complete runtime.** [Hermes Muse](https://github.com/xiaohei-info/hermes-muse/blob/9df6d332f4c6e72d46a287d8bdc730c20c5cbb53/README.md#L55-L74)
  separates intake, review, a silent feed and delivery. Its jobs use Hermes
  facilities. Reuse that division of work while keeping one scheduler,
  identity and publication path in OpenClaw.
- **Let each researcher send updates.** This saves a review step but gives
  several components control of interruption and retries. Follow the
  [LIA decision](https://github.com/jgouviergmail/LIA-Assistant/blob/a78834390fa0fe1cd2b22bcb899cf537f0694172/docs/architecture/ADR-358-Independent-Proactive-Discussions-And-Native-Delivery.md#L36-L68)
  to keep discretionary decisions separate from interactive turns and to
  publish through the host. Lulu must verify its own receipt guarantees.

## Consequences

Silent research costs resources and creates private state. Each implementation
must bound both, support withdrawal and surface stalled work. Losing a
receipt can still cost an opening. Automatic resubmission is unsafe.

This record fixes the boundaries for the next iteration. It adds no runtime,
provider or scheduled job. Evaluate the existing TypeScript implementation
and replaceable components such as Soul against the
[same scenarios](../spec/07-delivery.md#lulu-research-and-openings) before
choosing a backend. Source discovery, retention periods, review cadence and
the form of a private reading view remain open. [Plan 027](../../plans/027-lulu-openclaw.md)
records the earlier preview only.
