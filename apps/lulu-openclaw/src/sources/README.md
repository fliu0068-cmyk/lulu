# W07 source adapters and versions (C08)

This directory implements the layer-10 source layer. It converts controlled
public queries/reads into uniform per-article records and exact result states.
It is **opt-in**: the preview `research`/`article`/`guardedRead` path in
`src/research.ts` is unchanged and still returns the first verified `Original`
or `null`. Nothing here opens a socket, calls a model or reads personal data;
`LocalSourceAdapter` is an in-memory synthetic adapter for E1 fixtures.

Import from `src/sources/index.ts`. No plugin JSON, `src/config.ts`,
`src/service.ts`, `src/model.ts` or `core/**` was changed.

## Files

| File | Purpose |
|---|---|
| `types.ts` | C08 vocabulary: source roles/types, record shape, states, plans, group/recheck results, meter interface |
| `version.ts` | Deterministic HTML/text normalization, encoding, quote spans, body fingerprint/version, comparison |
| `url.ts` | Canonical HTTPS address checks (no credentials/query/fragment/percent escapes/private paths) |
| `policy.ts` | Controlled query/read gate and optional W03 grant check |
| `adapter.ts` | `SourceAdapter` interface and `LocalSourceAdapter` synthetic fixtures |
| `host.ts` | Reusable `HostSourceAdapter` / `createHostSourceAdapter` over injected host search/read ports |
| `fulltext.ts` | Bounded full-text `HostRead` port (`createGuardedFullTextRead`/`guardedFullRead`) over injected guarded fetch; stable incomplete/failure reasons |
| `runtime.ts` | `SourceRuntime`: metered search, per-article group check, authoritative re-read |
| `meter.ts` | `SourceMeter`; `budgetSourceMeter` wires each action to W04 `external_read`; `noopSourceMeter` |
| `independence.ts` | Origin-family/support summaries and verifiable-later-result filtering |

## Result states (per article)

`SOURCE_RESULT_STATES` is exactly the C08 set. Search is an operation, not an
article result; its summary uses `ok` for "candidates found", plus the same
`no_match` / `incomplete` / `source_error` / `revoked` failure states.

| State | When | Record/content |
|---|---|---|
| `found` | Authorized complete read with a valid version, claims (if supplied) and locatable quote; a changed known version is also `found` with `comparison:"changed"` and `invalidatesDraft:true` | `record` present |
| `unchanged` | Complete successful read equals the known version (same parser version and normalized body fingerprint) | `record` present, `comparison:"same"` |
| `no_match` | Planned scope fully checked and no qualifying item found (e.g. complete search with no verified candidate) | `record:null` |
| `incomplete` | Budget (`budget:<w04 reason>`), closed read window (`outside_read_window`) or truncated response left work | `record:null`, cursor saved |
| `source_error` | Timeout, unsupported type/format, unverified/out-of-scope identity, canonical/redirect mismatch, parser incomparable, unlocatable quote | `record:null`, stable `reason` |
| `revoked` | Grant/purpose/object invalidated before or during the read (e.g. W03 `grant_expired`, in-flight revocation) | `record:null`; never accepted or written back |

Never treat `null`, failure, truncation or budget exhaustion as "no change".
A failure in one article keeps its `gap` entry even when another succeeds.

### Group response

`SourceRuntime.check(plan, signal)` returns `SourceGroupResult`:

- `items`: one `SourceItemResult` per planned/read article, preserving plan order.
- `candidates`: search discoveries with `verified` / `read` / `reason`. Unknown
  or out-of-scope discoveries stay here and are never read.
- `search`: the search summary (`state`, `reason`, `cursor`, `truncated`).
- `cursor`: opaque, resumable token for the first unfinished step (search or
  article). Pass it back as `plan.cursor` with the same `roundId`; a completed
  search is not repeated, so it does not double-count.
- `gap`: remaining gaps (`scope`, `target`, `state`, `reason`) for incomplete,
  failed, revoked or unverified-candidate work. A successful B never erases C.
- `refusals`: requests refused before adapter I/O (`beforeAdapterIo:true`).
- `budgetRefs`: metered step references (`jobId:stepId:external_read`).
- `excludedHypotheses`, `nextReason`, `nextDue` (null; W08 owns the next trigger),
  `complete` (no cursor, no incomplete item, no unverified identity candidate).

## Controlled query/read

```ts
const policy = new SourcePolicy({
  subject: "Q", grantRevision: "grant-3",
  allowedTerms: ["Titan"], allowedSourceTypes: ["page"],
  allowedOrigins: ["https://alpha.example.org"], allowedSourceIds: ["source-alpha"],
  allowedTargets: [/* host-known article URLs */],
  readWindow: { from, to }, applicableWindow: { from, to },
  privateOwnerText: ["owner's private words"],
  evaluateGrant: controlBookGrant(book), // optional W03 check
});
```

- Only validated allowed terms/types/origins/time window and `grantRevision`
  reach `SourceAdapter.search`. No conversation text or model-generated query
  crosses this boundary.
- `allowedTerms` are the only public terms the host permits. A term contained
  in `privateOwnerText` is refused (`private_owner_text`) even if listed.
- `allowedOrigins`/`allowedSourceIds` bound scope; `allowedTargets` are
  host-known article URLs (subscriptions, releases, prior records).
- Dynamically discovered sources must pass `verifyCandidate` (canonical URL,
  origin/type/time scope and a known source identity) before any read.
- A read target must be host-known, a prior known record, resumed from a cursor,
  or a verified candidate from the current search; otherwise it is refused as
  `free_generated_address` before I/O.
- URLs are canonical HTTPS with no credentials, query, fragment, percent
  escapes, traversal, private hosts or private path segments. Requests outside
  scope are refused before adapter I/O; an adapter-reported redirect is never
  followed (`redirect_refused`); a returned page whose canonical URL differs is
  rejected (`canonical_mismatch`).
- `evaluateGrant` is optional: when omitted, the narrow policy inputs above are
  the authorization. W08 should inject `controlBookGrant(book)` so the W03
  purpose/grant/hold/restriction matrix is checked before every search/read and
  again in flight. Grant denial reasons (e.g. `grant_missing`, `grant_expired`,
  `restricted:stop`, `pending_input`) are surfaced unchanged under `revoked`.
  `SourcePolicy` already checks subject/grant revision binding, time window,
  terms, types, scope and private text without I/O.
- `isActive` supplies an additional in-flight object/authorization invalidation
  check. `SourceRuntime` checks it after the adapter returns and before
  accepting any content.

## Versions, quotes and freshness

`normalizeSourceArticle` builds the uniform `SourceRecord`:
`sourceId`, `publisher`, `role`/`roleScope`, `canonicalUrl`, `origin`,
`originFamily`/`lineage`/`originalUrl`, `sourceType`, `applicableAt`,
`publishedAt`, `fetchedAt`, `parserVersion`, opaque `version`,
`contentFingerprint`, explicit `completeness:"complete"` and
`integrity:"verified"` flags, `normalizedText`, `excerpt`, `quotes` and
`claims` (optional) plus preserved `laterResults`. Only a complete verified
full-body read produces a record; summary/excerpt-only, truncated, missing or
unsupported reads never do.

- Normalization uses only the substantive body. Comments, scripts, styles,
  templates, `nav`/`header`/`footer`/`aside` regions and attribute-marked
  boilerplate are removed; titles do not participate. UTF-8 decoding is strict
  (`bytes` invalid -> `encoding_invalid`).
- `contentFingerprint = sha256(normalizedText)` and
  `version = <parserVersion>:<contentFingerprint>`. The whole normalized body
  (including the final paragraph) participates. Navigation-only changes are
  `unchanged`; a tail-only substantive edit is `found` with `comparison:"changed"`.
- Quote spans are `{ text, start, end }` indexed into the exact
  `normalizedText` of that record. A claim quote that is missing or appears
  more than once is rejected (`quote_unlocatable`) rather than guessed.
- A truncated adapter response is `incomplete` and is never normalized or
  compared as a complete article.
- A full-text port can attach a stable `incompleteReason`
  (`not_found`, `unsupported_content_type`, `body_too_large`, `empty_body`) or
  `failureReason` (`redirect_refused`, `timeout`, `http_status`, `read_failed`)
  to a host read. Incomplete reasons stay `incomplete` with a gap; failure
  reasons map to `source_error`. `HostSourceAdapter` also enforces a
  defensive `maxBodyBytes` limit (default 384 KiB) on any injected reader.
- `compareSourceVersions`: different parser versions are incomparable (even if
  text matches); changed body with a missing previously cited quote yields
  `quote_removed`; otherwise a changed body yields `substantive_change`. Both
  set `invalidatesDraft:true` on `found`. Parser incomparability / inconsistent
  known version yields `source_error` with `comparison:"incomparable"`,
  `record:null`, `usable:false`, `invalidatesDraft:true`. An equal body is
  `same` only when `sourceQualification` also matches: publisher, role,
  canonical role-scope set, origin family, lineage, original URL, source id
  and source type are separate from the text version. Any change yields
  `source_qualification_changed` with `invalidatesDraft:true`; role-scope order
  and duplicate casing alone is not a change.

## W08 and W11 entry points

```ts
const runtime = new SourceRuntime({
  adapter, policy, meter, now, jobId: "research-1",
});

// W08: controlled group (mix of states, cursor/gap preserved)
const group = await runtime.check(plan, signal);

// W11: authoritative pre-publication re-read (always a fresh adapter call)
const check = await runtime.recheck({ roundId, known: draft.source, requiredQuotes }, signal);
if (!check.usable) discardDraft(check.invalidatesDraft, check.reason);
```

`recheck` returns `SourceRecheckResult`: `state`, `decision`
(`verified`/`changed`/`invalid`/`incomplete`/`source_error`/`revoked`),
`usable`, `invalidatesDraft`, the verified `record` when applicable, previous
and verified versions, cursor/gap and `budgetRefs`. Only a complete unchanged
read has `decision:"verified"` and `usable:true`. A changed tail is
`decision:"changed"` with `usable:false`, `invalidatesDraft:true`. A parser
change or inconsistent version is `decision:"invalid"` with
`invalidatesDraft:true`. Incomplete/source-error are `usable:false` but do not
permanently invalidate unless they are the invalid cases above; revoked and
changed cases always do. `src/research.ts` exports `prePublicationRecheck(runtime)`
as a convenience hook and `researchWithSources(runtime, planForInterest)` as
the opt-in interest-shaped wrapper.

### Metering (W04)

`budgetSourceMeter(store, { jobId, config })` uses W04 `reserve`/`start`/
`settle` with meter `external_read`:

- one reservation per search, first read and re-read (each has a unique
  `stepId`);
- `start` is committed before adapter I/O and `settle` afterwards; timeout and
  in-flight revocation settle `failed`/`stale` and still consume the unit;
- a denied reservation prevents adapter I/O and yields `incomplete` with
  `budget:<reason>` and a cursor; zero quota surfaces W04 `meter_disabled`;
- local cache/reorder gets no reservation and never replaces `recheck`.

`SourceRuntime` also accepts any custom `SourceMeter`; `noopSourceMeter` exists
for callers that account elsewhere. `budgetRefs` on results list the metered
steps. W08 owns cross-question scheduling/fairness; W04 limits are enforced by
the meter, not re-implemented here.

## Host source adapter (production wiring)

`createHostSourceAdapter(options)` in `host.ts` is the reusable factory that
generalizes the W13 prototype. The caller injects host-provided functions; the
adapter itself performs no network access, no model call and no store write.
W07's `SourcePolicy`/`SourceRuntime` remain the authoritative gate and meter:
policy and grant checks happen before the adapter is called and again after it
returns, and every search/read/recheck consumes one `external_read` unit
through `budgetSourceMeter`.

```ts
const adapter = createHostSourceAdapter({
  // bound by the wiring layer; both are host-provided:
  search: (params) => runtime.webSearch.search({ ...params, config: api.config }),
  read: fullBodyGuardedRead,
  // optional defense-in-depth matching the SourcePolicy, not a replacement:
  allowedOrigins: context.plan.origins,
  allowedSourceTypes: context.plan.sourceTypes,
  allowedTerms: context.plan.terms,
  privateOwnerText: ownerPrivateText,
  identify: hostSourceRegistry,            // null/unknown -> candidate stays unverified
  // checkGrant: optional adapter-time grant re-check,
  timeoutMs: 8_000,
  parserVersion: "lulu-host-reader-v1",
});
```

- Query terms are validated again; only canonical HTTPS origins from the
  already-authorized query are searched (`site:` restriction; multiple origins
  become an `OR` of site terms). Refused terms, private owner text, out-of-scope
  origins/types and denied grants return a stable failure before any injected
  I/O, and `SourceRuntime` records them as pre-adapter refusals.
- Search results are re-validated against `validateSourceUrl` and the query's
  allowed origins before becoming candidates. Rows for other origins, private
  paths, malformed URLs and duplicates are dropped. A candidate is marked
  `identityVerified:true` only when the injected `identify` registry returns a
  source id and does not explicitly deny verification; unknown dynamic sources
  stay as unverified candidates (never read, `complete:false`, gap entry).
  `originFamily`/`lineage`/`originalUrl`/role metadata from the registry and
  reader is preserved for `summarizeIndependence`.
- Search/read calls are bounded by `timeoutMs` and the caller's `AbortSignal`.
  Timeout yields a retryable `timeout` failure (`source_error`, distinct from
  `no_match`); a thrown host error yields `search_failed`/`read_failed`; a
  caller abort rejects promptly even if the injected port ignores its signal.
  An empty complete search is `no_match`. More rows than requested, an explicit
  host `truncated` flag, or fewer rows than a complete page yields
  `incomplete` with the host cursor preserved and no article reads.
- A read is accepted only for the exact requested canonical URL; a differing
  returned URL is `canonical_mismatch` and a conflicting source id is
  `source_identity_mismatch`. The adapter never follows redirects.
- **Full body required for a version.** `HostReadResult` accepts `html`,
  `text`, `paragraphs` or UTF-8 `bytes`; only those establish the normalized
  substantive body that `normalizeSourceArticle` fingerprints, indexes quote
  spans into, and compares (including tail-only edits). A result with only
  `title`/`excerpt` (the shape the existing W13 `guardedRead` prototype
  returns) is treated as truncated, i.e. `incomplete` with `record:null` — it
  is never `found` or `unchanged`. A real-site full-body reader is still
  needed for W14/W15/E2/E3 verification.
- Parser version comes from `result.parserVersion ?? options.parserVersion`
  (default `lulu-host-reader-v1`); changing it between reads makes versions
  incomparable, so `recheck` returns `invalid` and the old draft is
  invalidated. A removed cited sentence yields `quote_removed`; a tail-only
  substantive edit yields `substantive_change`. Every `recheck` calls the host
  reader again and consumes a new meter unit; there is no cache shortcut.

Not yet verified here: real search engines/sites, live redirects, anti-bot or
encoding differences, actual extraction quality/coverage, host search cursor
resumption beyond the first page (the locked host `webSearch` API has no
cursor parameter), and any E2/E3/E4 network behavior. These remain for
W14/W15/E2 and are not claimed by the synthetic tests.

### Controlled full-text read port (C2/W07, X08)

`guardedRead` in `src/research.ts` is still excerpt-only and must not be
described as full text. The full-body read port for `createHostSourceAdapter`
is `createGuardedFullTextRead` (alias `guardedFullRead`) in
`src/sources/fulltext.ts`; `src/research.ts` exports the host-bound
`guardedFullRead` / `fullTextRead` wrappers that inject the locked
`fetchWithSsrFGuard`. The helper never calls global fetch or opens a socket by
itself: callers inject the guarded fetch port (production:
`fetchWithSsrFGuard`; tests: local synthetic fixtures or a loopback-only
controlled server).

```ts
const adapter = createHostSourceAdapter({
  search: (params) => runtime.webSearch.search({ ...params, config: api.config }),
  read: guardedFullRead({
    maxBytes: 384 * 1024,           // default, max 8 MiB
    timeoutMs: 8_000,                // default, max 60 s
    parserVersion: HOST_SOURCE_PARSER_VERSION,
    metadata: (url) => hostSourceRegistryLookup(url), // identity/role/originFamily/times
    // Optional host-injected complete-body claim extraction (E step 2):
    // extractClaims: ({ url, text }) => [{ id, text, quote }]
  }),
  identify: hostSourceRegistry,      // candidate identity verification
  allowedOrigins: context.plan.origins,
  allowedSourceTypes: context.plan.sourceTypes,
  allowedTerms: context.plan.terms,
  privateOwnerText: ownerPrivateText,
  // checkGrant: optional adapter-time live W03 re-check
});
```

The port requests only the canonical HTTPS URL with `maxRedirects: 0`,
`requireHttps: true`, `pinDns: true` and the caller's abort signal. It rejects
a differing final URL (redirect refused without fetching the target), bounds
the decoded body (`maxBytes`), and returns the complete raw `bytes` only on a
200 `text/html`/`application/xhtml+xml`/`text/plain` response. `404`/`410` is
`incomplete` with reason `not_found`; an unsupported media type is `incomplete`
with `unsupported_content_type`; an oversized/empty/truncated body is
`incomplete` with `body_too_large`/`empty_body`/`truncated`; a redirect,
timeout or HTTP failure is `source_error`. A title/excerpt-only host read
(the old `guardedRead` shape) is still `incomplete`. The host adapter and
`SourceRuntime` remain the authority for canonical URL, source identity,
allow lists, source types, public terms/private owner text, time windows,
live W03 grants, per-action `external_read` metering and pre-publication
re-read. The port returns only the full body plus optional metadata/title/time;
the runtime fingerprints the normalized substantive body, indexes quote spans
and stamps `completeness`/`integrity` on the record.

**Claim extraction seam (E step 2).** `createGuardedFullTextRead` accepts an
optional injected `extractClaims` port. It runs only on a complete decoded body
(never on a summary, truncated response, error or revoked read) and returns
`{ id, text, quote }` claims whose quotes are then located in the exact
normalized body by `normalizeSourceArticle`; a missing or ambiguous quote
rejects the whole read as `source_error`/`quote_unlocatable` and a thrown or
malformed extraction is `source_error`/`extraction_failed`. No socket, model
or provider is opened by this module; production must inject a governed
extractor (rules or a separately budgeted model port) while tests use the
deterministic scripted extractor. Without `extractClaims` the read still
produces a verified full-body version but no claim quotes, so W08 can create
no evidence/verdict from it. This closes the extraction seam only; real
extraction quality/coverage remains W14/E3 work.

W13 still has to replace the excerpt-only `hostRead` in `index.ts` with
`guardedFullRead(...)` (and pass the host registry metadata), then run the
host-level E2 flow. This package only verifies the injected synthetic path;
no production site, redirect chain or live host wiring is claimed.

## Origin and independence

`summarizeIndependence(records, { domain })` collapses records by known
`originFamily` (reposts under one family count once), excludes unknown or
unqualified identity (missing/`unknown` publisher or role, an official role
with no declared duty, no origin family, or unknown lineage) from independent
support, and reports whether an `official` role applies only inside its declared
`roleScope` (no cross-domain privilege). A domain-like origin family alone is
not identity qualification. `verifiedLaterResults(records)`
returns only explicitly `verified` evidence-like later results; preferences,
no-reply/silence, reposts/popularity and unverified results are excluded.
These helpers preserve metadata for W08/W09; they do not calculate the
reputation formula and no preference/repost count is treated as fact.

## Known boundaries

- W07 provides the per-article C08 inputs and hooks; W08 owns the research
  scheduler, round fairness, strategy review and C08 closure. W09/W08 own the
  reputation formula. W11 owns publication attempts, receipts, route checks and
  the actual draft discard; W10 owns opening-time qualification. W12 owns
  config/migration.
- `LocalSourceAdapter` is a deterministic E1 fixture adapter. Real subscription,
  release, paper or web adapters must implement `SourceAdapter` and preserve all
  policy/meter/re-read invariants. `HostSourceAdapter` covers the injected
  host-port wiring path, but a full-body host reader and real-site validation
  remain open (see above); no test in this package uses the real internet.
  The local fixture supplies `identityVerified:true` only for its already-declared
  synthetic candidates when the fixture omits the flag; explicit `false` stays
  unverified. `SourcePolicy` itself requires an explicit `true` from the adapter
  and rejects a candidate with missing verification before any read.
- The issue's "WAL" mention has no source-layer definition in the design package;
  SQLite WAL/journal handling belongs to W01/W04 storage. Source fixtures handle
  encoding, HTML-to-text, boilerplate, truncation and failure injection
  deterministically.
- No independent review has been performed for W07; this is a self-check.
