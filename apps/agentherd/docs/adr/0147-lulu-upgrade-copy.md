# ADR 0147. Verify and publish a distinct rollback copy before each upgrade

Status: Local implementation

## Context

ADR 0095 copied the database before upgrading it. The filename depended
on the old schema and the current second. A fast retry after restoring
old data could reuse a previous name, skip the backup and migrate without
a copy of the latest state. Lulu 1.0.4 refuses schema 23. The old state
therefore matters even when all current data is intact.

## Decision

For an older database, create a unique empty file beside the database
with exclusive creation and mode 0600 on POSIX. Use SQLite VACUUM INTO.
Flush the file, close it and reopen it read-only. Check integrity and
the expected source schema before publishing. Include the source version,
UTC timestamp and a fresh UUID in the backup name.

Publish with a same-directory hard link that cannot overwrite an existing
file. Remove the temporary name. Do not use an incomplete file as a
rollback point. If the copy, flush, verification or link fails, abort
startup before schema migration and close the database. A failed schema
transaction rolls back and retains the verified copy. A fresh or
current database needs no upgrade copy.

## Consequences

Upgrades require room for a full copy and a filesystem that can create
a hard link in the database directory. Verification adds a read of the
copy. A process killed during publication may leave a partial file.
Do not offer partial files as recovery points. Existing backups keep
their original names and permissions. A private directory still matters.

The 1.0.4 recovery helper checks an explicit schema 22 backup and
prepares a new directory containing only the recovered database. Keep
the current profile separate. Never carry receipts, account configuration,
credentials or SQLite sidecars into this directory. The copy captures
database state at upgrade time. It cannot undo project file edits or
recover later database changes. It does not switch a live profile.
