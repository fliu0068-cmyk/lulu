# ADR 0128. Bind Weixin dispatch to a configured executor and model

> Superseded by [ADR 0135](0135-retire-phone-runtime.md). The original preview decision follows.

Accepted for the isolated Lulu preview, 2026-12-18.

A Pi default can hide a usable service or silently change the model an
owner approved. Use Herder's model compatibility list and resolve each
launch locally. Limit structured starts to installed Pi, Codex and Claude
profiles that use managed models. Exclude missing credentials, missing
login bridges and current cached failures. A configuration check cannot
prove provider access or price. Never run a paid probe during selection.

Bind the preview to the session, account binding, chosen pair, default
status and launch configuration using a process-local keyed digest. Keep
the digest out of planner input. The digest detects drift. The authenticated
local supervisor remains responsible for obtaining owner consent. Require
confirmation for non-default models, reject recognized cost ceilings and
recheck at dispatch and before start. The request ledger controls retries.
Disable provider fallback for tasks running in Weixin directories. A
desktop text handoff still requires its original model and separate grant.
