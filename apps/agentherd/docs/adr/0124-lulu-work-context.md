# ADR 0124. Scoped work memory and cross-channel follow-ups

> Superseded by [ADR 0135](0135-retire-phone-runtime.md). The original preview decision follows.

Accepted for Lulu's bound local preview. Extends ADRs 0119, 0122 and 0123.

The desktop and owner-only phone share a separate database per owner and bot.
Keep the native profile review for desktop conversation. A narrow first-person
work statement can trigger extraction of up to four literal excerpts. Require the
domain in the excerpts, reject malformed output and recheck binding and version
after the request. Never import a private transcript or a shared note. Work
context and preferences accompany only same-name text analysis. These records
and old revisions are plain text on this Mac.

An unnamed follow-up uses the selected topic revision. Method reuse uses the
last saved or successfully invoked personal workflow. Store revision IDs in
the bound memory log, never a global process variable. Missing or deleted
targets must not silently switch to another topic. Older databases without a
workflow selection retain the explicit default method. A pending model response
cannot overwrite newer context. Workflow outputs have no tool permissions.

A coding hint may affect a desktop task before dispatch, within the existing
model and worker constraints. Keep explicit choices, approvals and retries
unchanged. On the phone reject unsupported named workers instead of silently
delegating to a different one.
