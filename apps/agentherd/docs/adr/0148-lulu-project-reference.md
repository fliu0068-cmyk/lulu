# ADR 0148. Keep a document comparison out of the saved project permission

Status: Local implementation

## Context

An owner can compare project copy with an external draft while choosing
the future project actions in [0140](0140-lulu-project-edits.md) and
[0145](0145-lulu-project-check.md). The comparison needs two reads. A
standing grant for the external directory would allow unrelated work.

## Decision

1. Accept one new standalone owner instruction. Preview the verified
   project, future actions and two named files on the paired card.
   Before the decision, probe metadata only. Use the channel callback
   shared by the pet and the paired adapter for all file decisions.
2. A step compares the files once. A project choice first performs the
   same comparison and can then save the existing project action, even
   when the comparison reports a difference. Neither choice changes a
   file or runs a test. On a failed or uncertain comparison, stop before
   saving. Leave the channel free to process a cancellation during the read.
3. Keep the reference in the in-memory plan. The file helper opens both
   inputs read-only. It verifies names, directory identities, versions,
   ownership and the project before and after the reads. It returns an
   equality result without returning text. Approval cards disclose both
   paths to the owner. Do not include the paths of temporary inputs in
   project records, test permissions, tool arguments sent to a model or
   future summaries of standing permissions.
4. A later comparison needs another step. The existing project can identify
   the first file only. Check its specific revision again at use. Expiry,
   revocation, replacement, or a changed pairing prevents reuse. A restart
   discards pending reads. No test, worker, or other operation receives
   access to the reference.

## Limits and rollback

Compare bytes in two UTF-8 text files of at most 1 MiB each. Formatting
and line endings count. No recursive scans, excerpts, automatic corrections
or delivery of attachments. The helper does not exclude independent writers
after the final check. Removing the comparison entry points requires no
schema change. Keep using the existing receipt and revocation rules.
