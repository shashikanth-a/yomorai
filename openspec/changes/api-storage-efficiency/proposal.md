# Proposal: Bounded work per request and per run

## Why

Several API routes and the nightly retention run did work in proportion to the data, one call at a time, and some of it was repeated on every request:

- Evidence statuses in listings (`/reviews/:id/evidence`, `/findings/:id`, `/evidence/:id`) read every object from R2 and hashed it, so opening a finding downloaded every screenshot and DOM snapshot it cites.
- The retention run made two D1 queries and one R2 call per expired item, up to 4000 items a run, beyond the 1000 subrequests a Worker invocation may make. A large backlog failed part way, every night.
- Listing the signed-in user's repositories read and wrote each repository's installation separately; `GET /usage` read every review of the month separately for its pull-request number; every request read the schema version twice and every API-token request wrote the token's last use.
- The review list's `state` filter was applied after `LIMIT`, so a page could come back short or empty while matching reviews existed.
- Spend views summed at most 10,000 ledger entries; larger repositories and installations got silently low totals.
- Installation webhooks wrote one row per repository; invalidating baseline-cache entries wrote one row at a time, and invalidated entries were never removed.

## What changes

- **Evidence status without reading (STORE-008).** R2 uploads carry their SHA-256, which R2 checks against the bytes and keeps. A listing asks R2 for the object's metadata (`head`): absent is `missing`, an attested hash equal to the key is `verified`, any other is `integrity_failed`. An object stored before this change has no attested hash and is read and hashed as before. Serving the content and exporting still read and verify the bytes (STORE-002). The local file store attests nothing, so local listings keep reading.
- **Retention in batches (STORE-009).** One query for the expired rows, one per 90 hashes for the blobs still referenced, one R2 delete per 1000 keys, one transaction to mark the rows, one audit record per repository. The Worker's run makes at most 8 passes of 500 rows from at most 25 repositories each, well under the limit; what is left waits for the next run. Baseline-cache rows invalidated or expired more than a day ago are removed by the same run (STORE-006).
- **Dashboard API work (DASH-012).** Listing a user's repositories reads their installations in one query and writes the changed ones in one transaction (checking them six at a time is DASH-011, in `dashboard-list-speed`); `/usage` reads pull-request numbers in one query per 90 reviews; the schema version is read until it is found current, then not again by that API instance; a token's last use is written at most once an hour, after the response where the platform allows. The store filters the review list by state in SQL, before `LIMIT`, with an index. The Worker builds its API once per host instead of once per request.
- **Spend totals over every entry (BUDGET-010).** Totals, days, months and price tables come from one `GROUP BY` in the database; only a review's model calls are read as entries, page by page. `verifySpend` is unchanged.
- **Batched writes.** Installation events write all repositories in one transaction and delete removed repositories' cache rows in one statement; cache invalidation is one `UPDATE` with `json_set`.

## Impact

- Schema version 5 (`0005_query_indexes.sql`, after `dashboard-list-speed`'s version 4): `reviews_by_repository_state (repository, state, created_at DESC, id DESC)` and `repo_config_versions_latest (repository, seq DESC)`. The Worker answers 503 `schema_out_of_date` until the migration is applied (DEPLOYOPS-005).
- Ports: `BlobStore` gains optional `head` and `deleteMany`; `MetadataStore` gains `reviewPrNumbers`, `markEvidenceExpiredMany`, `referencedBlobs`, `spendSummary`, `pruneBaselineCache`, `getStates`, `putStates`, and `listReviews` accepts `state`; `deleteBaselineCache` accepts several repositories.
- Formal models: `formal/cache` gains `Prune` (removing invalidated or expired entries); the invariants are unchanged and still hold. Retention, spend summaries and the API changes are outside approval, execution, budget enforcement, isolation and classification.
- Requirements: adds STORE-008, STORE-009, DASH-012 and BUDGET-010. STORE-002 still holds: bytes served or exported are always read and verified.
