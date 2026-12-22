# ADR 0135. Retire the standalone Lulu phone runtime

Accepted 2026-12-22. Completes [0134](0134-lulu-native-weixin.md).

The preview routed ordinary messages correctly but its source launcher could
still start the old supervisor. Packaging also copied both implementations.
A second conversation, a second task handoff protocol and private workspaces
made it hard to tell which approval or history a phone message belonged to.

Use one entry, one polling owner and the normal desktop Herder. Package only
the native adapter, SDK transport, media decoder and binding store. Setup may
pair an account but cannot start a chat loop. Remove the legacy task RPCs,
isolated Pi text handoff, standalone model routing and helper apps. Never
auto-allow a shared task because of an old directory name.

Keep the account marker, cursor, message deduplication, original artwork and
Pi process ownership checks. Existing uncertain submissions still require
owner review. Reject obsolete private commands locally. Do not import old
conversations or delete personal data on upgrade. Legacy file-return and UI
automation commands are retired. New capabilities belong in the shared host.

Historical scope of 0119, 0124 and 0126–0130 is recorded in Git. The native
channel integration and setup tests exercise the replacement. Check the
mounted image for obsolete entry points before publication.
