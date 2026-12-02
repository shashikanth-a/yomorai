# Tasks

## 1. Storage

- [x] 1.1 `BlobStore.head` and `deleteMany`: R2 (uploads carry their SHA-256; `head` returns the attested checksum; deletes of up to 1000 keys), the file store (presence only) and the memory store; `blobStatus` (STORE-008).
- [x] 1.2 `MetadataStore`: `listReviews` by state, `reviewPrNumbers`, `markEvidenceExpiredMany`, `referencedBlobs`, `spendSummary`, `pruneBaselineCache`, `getStates`, `putStates`, `deleteBaselineCache` of several repositories; `invalidateBaselineCache` as one `UPDATE` (STORE-006, STORE-009, DASH-012, BUDGET-010).
- [x] 1.3 Schema version 5: `reviews_by_repository_state`, `repo_config_versions_latest`; `0005_query_indexes.sql` generated; self-hosting and Worker docs (DASH-012).
- [x] 1.4 Retention in batches with a per-run bound on rows and repositories; the Worker run within the subrequest limit, pruning the baseline cache (STORE-009, STORE-006).

## 2. API and Worker

- [x] 2.1 Evidence statuses from `blobStatus`; `/content` and export unchanged (STORE-008, STORE-002).
- [x] 2.2 Installations remembered with one read and one transaction; `/usage` pull-request numbers in one query; schema version cached once current; token last use hourly in `waitUntil` (DASH-012).
- [x] 2.3 Spend views from `spendSummary`; a review's model calls paged (BUDGET-010).
- [x] 2.4 The Worker builds its API once per host; installation webhooks batched (DASH-012, STORE-006).

## 3. Model and tests

- [x] 3.1 `formal/cache`: `Prune`; the conformance test drives `pruneBaselineCache` (STORE-006).
- [x] 3.2 Tests with call counts for every item above.
