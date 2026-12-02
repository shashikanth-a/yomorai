# Proposal: Dashboard lists without a read per row

## Why

On a self-hosted deployment (Worker and D1) the dashboard is slow to list reviews and repositories:

- `GET /api/repos/:owner/:repo/reviews` read the whole stored report of every listed review (up to 100), only to count findings by classification and read the conclusion, evidence completeness and cost. It then asked GitHub for each review's pull request (title and changed files) through a 30-second cache per isolate, which is usually cold.
- `GET /api/repos` and `GET /api/me` handled repositories one after the other. For each, `/api/repos` read the configuration, the latest review, the coordinator's reviews, usage and the ledger, and then the latest review's whole report and its pull request from GitHub.

## What changes

1. **A report's summary is stored with it (STORE-007).**
   - The summary holds the conclusion, finding counts by classification, evidence completeness and cost.
   - It is written by the statement that writes the report, from one function (`summarizeReport`), so it cannot describe another report.
   - `getReportSummaries` reads the summaries of a page of reviews in one query.
   - A report stored before this change, or saved again by an older release, has no summary for its generation. Its summary is computed from the report when a list first reads it, and written back.
2. **A review keeps its pull request's title (DASH-011).**
   - The title comes from the pull-request event (or the pull request fetched for `/yomorai review`, a check's buttons and the dashboard's start) that created the review.
   - Later events of the pull request, such as a rename (`edited`), replace it.
   - A review stored before has no title. It is looked up as before, once per pull request in a request, not once per review.
3. **Lists read a bounded number of times (DASH-011).**
   - A page of reviews takes one read for the reviews and one for their summaries, whatever its length.
   - `/api/repos` and `/api/me` handle up to six repositories at a time and keep the host's order.
4. **`Server-Timing` on API responses (DASH-011).** It gives the number and total duration of store, configuration, coordinator, ledger, permission and GitHub calls. It names no repository, user or value.

Response shapes do not change. `Review` gains an optional `prTitle`.

## Not in this change

- The per-request schema check (`schemaStatus`), which reads the database on every API request.
- Batching the local server's per-review source lookup (`reviewSource`, a local SQLite read).

## Impact

- **Code:**
  - `packages/schemas` (`ReportSummary`, `summarizeReport`, `Review.prTitle`);
  - `packages/storage` (schema version 4, `saveReport`, `getReportSummaries`);
  - `packages/core` (`MetadataStore`, coordinator titles);
  - `packages/github` (title in the pull-request event);
  - `packages/api` (summaries, bounded repository fan-out, `Server-Timing`);
  - `apps/worker` and `packages/adapters-node` (title in the snapshots they build).
- **Database:** schema version 4 adds the nullable column `reports.summary` (`apps/worker/migrations/0004_report_summaries.sql`).
- **Formal:** none. Titles and summaries play no part in approval, execution, budget, isolation, classification or cache.
- **Requirements:** added DASH-011 and STORE-007.
