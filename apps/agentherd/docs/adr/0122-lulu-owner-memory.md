# ADR 0122. Bound Lulu memory

Accepted for the local preview, 2026-12-16. Narrows the exception to ADR 0119.

A full transcript could reveal desktop work in a private phone reply. Use a small
set of standalone owner statements instead. Both endpoints call the same synchronous
handler on the running Host. The phone uses the shared command route with the
current binding marker. Commands bypass model history, tools and task creation.
Only fixed style values and a single category and phase are supported. Each has a
distinct source reference in the native memory store. No names, roles, manual
profile text, general memory search or project details go to the phone model.
The Host replaces caller-supplied style with a validated value for the current
session. The project is queried locally. Normal desktop recall and native
background indexing still apply. Shared notes retain their separate store and
version checks. Sequential owner corrections win. Removal means native soft
deletion and does not erase old chat or backups.
