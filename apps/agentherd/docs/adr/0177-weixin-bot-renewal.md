# 0177. Renew the Weixin bot for the verified owner

## Context

A new QR login can return the same Weixin user ID with a different bot ID.
Rejecting both changes as an owner mismatch prevents the owner from recovering.
A full account replacement revokes paired devices.

## Decision

Only the locked, paused manager can rotate a bot on an expired, initialized
profile. Require the same verified sender in the scan, sealed login and single
database binding. Keep the current owner and generation. Keep host checks intact.
Validate the existing selection and move only its binding. Refuse a changed
selection during recovery. Do not activate a new capability.

Record an encrypted intent before replacing the selection and updating SQLite.
Keep delivery blocked, drop the old cursor and receipt, and wait for a verified
start, drain and fresh context. After interruption, require another authenticated
owner scan even if both writes reached disk. A different sender cannot complete
the intent.

## Consequences

The same device can continue its history. Usage counters and prior delivery
outcomes survive. An inconsistent profile stays stopped for operator review.
The ordinary host, unexpired logins and first login keep their existing checks.
