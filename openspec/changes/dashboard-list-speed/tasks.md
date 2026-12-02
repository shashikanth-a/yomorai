# Tasks

## 1. Stored summaries (STORE-007)

- [x] 1.1 `ReportSummary`, `StoredReportSummary` and `summarizeReport` in `packages/schemas` (STORE-007).
- [x] 1.2 Schema version 4: `reports.summary`, generated into `apps/worker/migrations/0004_report_summaries.sql` (STORE-007).
- [x] 1.3 `saveReport` writes the summary in the same statement. `getReportSummaries` reads a page in one query, recomputes a summary that is missing or names another generation, and writes it back (STORE-007).

## 2. Titles and lists (DASH-011)

- [x] 2.1 `Review.prTitle` from the event that created the review; the coordinator replaces it on a later event of the pull request (DASH-011).
- [x] 2.2 The reviews list, the repository summary and the review detail use stored summaries and titles. GitHub is asked once per untitled pull request (DASH-011).
- [x] 2.3 `/api/repos` and `/api/me` handle up to six repositories at a time (DASH-011).
- [x] 2.4 `Server-Timing` on API responses (DASH-011).

## 3. Tests and docs

- [x] 3.1 Contract test: 25 reviews are listed with a constant number of store reads and no GitHub call. The repository fan-out is bounded. Legacy reports are summarized and backfilled (DASH-011, STORE-007).
- [x] 3.2 Playwright: the reviews list carries `Server-Timing` with a bounded store count (DASH-011).
- [x] 3.3 `docs/self-hosting.md` §4, the Worker README and the changelog (STORE-007).

## 4. Review follow-ups

- [x] 4.1 A title read from GitHub is kept on the reviews of its pull request that have none (`Coordinator.backfillTitle`, `CoordinatorFacade.retitle`); one request asks for at most ten titles (DASH-011).
- [x] 4.2 The summary write-back is compare-and-set on the summary read, so a concurrent save's summary is never replaced (STORE-007).
- [x] 4.3 The 25-review contract test asserts two store calls once the schema check is cached (DASH-011).
