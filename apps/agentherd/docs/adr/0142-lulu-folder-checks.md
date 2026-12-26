# ADR 0142. Separate Mac folder listing from temporary writes

Local implementation. Extends [ADR 0139](0139-lulu-scoped-files.md).

A directory can be readable when the account cannot create a file in it.
A successful settings deep link provides no evidence of either capability.
A probe in the setup process can also differ from the runtime file operation.

The setup dialog and Dock open the same optional panel. A trusted main
frame selects one of six predefined operations. Only the main process
supplies the home directory and the path to the packaged file helper.
The panel never receives a directory entry, file content or a saved grant.

Listing uses the real directory without following symlinks. A separate
click creates one exclusive file with a random name and owner-only mode.
Verify the opened object, remove its name, check its link count and write
a byte through the held descriptor. Sync the byte. Never reuse or replace
an existing file. Report uncertain cleanup separately. Recheck the parent
identity before claiming success. No automatic write, batch write, saved
result or inferred permission to edit another file is allowed.
