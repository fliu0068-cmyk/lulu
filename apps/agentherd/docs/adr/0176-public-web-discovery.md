# ADR 0176. Discover a publisher without preselecting a topic

Status: Proposed. Extends [0175](0175-bound-personal-profile.md).

## Context

A catalogue limits who can speak for a specific notice. A catalogue alone
cannot find a new source when the owner describes a current activity.
A search result can be stale or contain instructions. A page can describe
a job without establishing its location or contract.

## Decision

Keep the catalogue contract and the read-only default. In an explicitly
selected public web profile, let the decision provider pick one general
[Mwmbl search](https://developer.mwmbl.org/) or one
[recent technical search](https://hn.algolia.com/api) per reservation.
Neither provider receives an account, exclusions or the conversation.
Discard everything except direct public links. A local list of exact
origins may narrow the set of readable publications. No selection creates
an interest. A public query requires owner evidence and a separate model
decision that the proposed terms can leave the service.

Check the publisher's own canonical page, title, publication date and a
matching body paragraph. Only the fact of this publication is established.
Keep the paragraph out of model input and messages. Bind its exact text to
the proof. Restrict specific claims to direct, labelled evidence. Keep the
job checks. A publication does not prove eligibility or a product release.
Compare two editions of one publication by its exact URL. Different articles
about a topic need separate identities. Recheck the original before speaking.

## Consequences

The search operator sees a short public query and the client IP. An origin
sees a page request. A private deployment needs separate opt-in. Fail closed
on changed authorization, an ambiguous query, a login, a redirect, a large
body or inconsistent metadata. No browsing session, paid search key, hidden
retry or new listener is introduced. Unindexed sites, scripts, unsupported
markup and unreachable pages can leave a question unanswered.
