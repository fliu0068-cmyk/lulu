# ADR 0162. Compare dated study originals in the active discovery profile

[Lulu #103](https://github.com/fliu0068-cmyk/lulu/issues/103) needs the
current notice, the owner's role and the applicable round. A Gmail watch
keeps a preview. Reading it as a full notice could invent an assignment
or miss a correction. Do not expand mailbox authority or scan private folders.

Use the [existing worker](0160-lulu-local-discovery.md) with two new inputs.

- Offer fixed registration and assessment columns at the Southeast University
  admissions office. A student profile alone does not express an intent to
  apply. Read a matching dated article on that host. Match its title to the
  index. Never follow attachments. Use China Standard Time for dates.
- Let the owner share a short, sanitized course or advisor notice in Settings.
  Bind the record to the profile, owner-supplied relationship, local ID and
  original time. A later notice can supersede a confirmed receipt. It must
  follow both the prior notice and the receipt. A forwarded message stays
  local and cannot change the evidence revision. A receipt is the owner's
  confirmation of successful submission for this record. It is not a claim
  about independent access to a campus system.

Keep up to 12 records, each with at most two original notices, one inventory
of work, one current receipt and one unverified forward. Limit each body to
4,000 characters. Save in the same scoped SQLite journal. Disable stops
processing and preserves the records. Withdrawal removes the record, pause
and related finding, and prevents a late assessment from recreating it.
It cannot retract text already processed by the configured model service.

[Behavior](../spec/04-herder.md#lulu-local-discovery) ·
[Acceptance](../spec/07-delivery.md#lulu-academic-check)
