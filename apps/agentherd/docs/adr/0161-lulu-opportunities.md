# ADR 0161. Select public job boards and preprints without sending private queries

For [Lulu #101](https://github.com/fliu0068-cmyk/lulu/issues/101), keep
[one planner and one assessment](0160-lulu-local-discovery.md). The planner
can pick a public category. Free text, file paths, owner details and model
URLs cannot reach the search service. The model service still receives
limited clues, as explained in Settings. No new account or background job.

Read one public list and one original via the existing anonymous reader.
Skip explicitly resolved IDs. Construct the second request from a checked
numeric ID or a modern arXiv version identifier. Do not follow result links.
A recognized empty result and an unreadable original are different outcomes.
Keep each employer as one pause scope and each paper topic as its own scope.
The stable ID and the material version are separate. A change of employer
location, duties, requirements, explicit deadline or paper revision matters.
A listing proves only that the employer listed the role at the time of the
check. Never guarantee eligibility, acceptance, or independent replication.

Use the [public Greenhouse Job Board API](https://docs.greenhouse.io/job-board.html)
for the selected Cloudflare and Canonical roles, Tencent's public search
and position details, and the [arXiv query service](https://info.arxiv.org/help/api/user-manual.html)
followed by the versioned abstract. Reject an unfamiliar shape. Limit the
sample to one unhandled position or preprint per check. This can miss a
better match lower in the list. Never treat a failed check as no opportunities.
There is no new subscription, submission or outreach capability.

[Behavior](../spec/04-herder.md#lulu-local-discovery) ·
[Acceptance](../spec/07-delivery.md#lulu-opportunity-check)
