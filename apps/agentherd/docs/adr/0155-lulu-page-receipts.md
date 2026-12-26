# ADR 0155. Match pickup to the completed approved write

Local implementation. Extends [0136](0136-lulu-weixin-page-pickup.md),
[0151](0151-recovered-page-pickup.md) and
[0154](0154-lulu-heading-revision.md).

A path and an earlier successful transcript line do not identify an
attempt. A later attempt can fail even when the approved bytes match the
first file. Decision and transcript display limits also hide valid writes.

Use a local state entry for the current attempt per scratch task and
case-folded HTML basename. Before releasing an owner-approved Pi write,
replace that entry with the pending item, request, call, pairing fingerprint,
name and digest. Mark it complete only for the active request and exact
call, and only if the same pending entry is still current. A failed or
superseded attempt cannot recover an old offer. Separate filenames keep
separate entries. Implicit heading edits still require just one file.

Join the receipt to its item and single human approval for this owner.
Check the current pairing, task, workspace, age and bytes. Repeat the
checks when reading for transfer. Order by approval time and row number.
The five-entry display window applies only after verification. A list
cursor keeps version fingerprints in memory for five minutes, never data
or a reusable right to send.

No schema change or file snapshot. Old rows without exact evidence stay
ineligible. Rolling back to the old query would lose this guarantee.
Use fresh verified writes for existing tasks when evidence is missing.
The owner still has to request a transfer. A server receipt does not
establish that the phone received or opened it.
