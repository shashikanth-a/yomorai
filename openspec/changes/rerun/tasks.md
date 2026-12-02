# Tasks

## 1. Re-run and approval by request (LIFE-019, AUTHZ-010)

- [x] 1.1 Amend LIFE-001, LIFE-010 and AUTHZ-006 in `yomorai-v0-0-1` in place (the registry does not support MODIFIED deltas) (LIFE-019, AUTHZ-010).
- [x] 1.2 Coordinator `requestReview`: a live review of the head is returned; a finished one gets a new review of the same target (trigger `rerun`, audited `review_rerun`), `byTarget` names the newest; delivery ids are remembered with the review they returned (LIFE-019, LIFE-004).
- [x] 1.3 Coordinator: `approve` on a request is an approval of the head through the one validator (threshold, self-approval, forks), audited with its channel; `required` refuses and creates nothing (AUTHZ-010).
- [x] 1.4 `formal/approval`: `Request(u, mayWait)` creates a review for a finished head and approves only with a maintainer's permission; `ExecOnlyByPermittedApproval`; `MC_bug_request.cfg` must produce a counterexample; TLC green (AUTHZ-010, LIFE-019).
- [x] 1.5 Transcribe the model in `verification/model-based/models.ts`; conformance drives requests from the dashboard and from GitHub, and detects a planted request that approves without permission (AUTHZ-010, LIFE-019).
- [x] 1.6 Tests: finished → new review; live → existing; same delivery → duplicate; maintainer approves; low permission waits or is refused; self-approval; forks (LIFE-019, AUTHZ-010).

## 2. GitHub (GH-010)

- [x] 2.1 Parse `check_run` and `check_suite` `rerequested`; subscribe the manifest to `check_suite` (GH-010).
- [x] 2.2 Run again on completed checks; the neutral Not reviewed yet check with Run review for untriggered heads; both bound to the check's commit (GH-010).
- [x] 2.3 Worker: `/yomorai review`, the buttons and GitHub's Re-run go through one path with the sender's live permission; refusals replied once and shown on the not-reviewed check; redeliveries deduplicated (GH-010, AUTHZ-010, LIFE-019).
- [x] 2.4 Worker integration tests: a dashboard re-run publishes the check and the comment; check and suite rerequested; Run again; Run review; redelivery; older commit; refusal (GH-010, LIFE-019, AUTHZ-010).

## 3. Dashboard (DASH-010)

- [x] 3.1 The start-review response says what happened; the worker host and the local server fill it (DASH-010).
- [x] 3.2 The review page shows the outcome and opens the review the request created or found; Playwright test (DASH-010).

## 4. Documentation

- [x] 4.1 `docs/concepts.md`, `docs/self-hosting.md` (events table, existing Apps must enable Check suite), `docs/security.md` (a request is an approval channel), `README.md` (GH-010, AUTHZ-010, LIFE-019).
- [x] 4.2 Map the new requirements in `plan.ts` and regenerate `requirements.yaml` (LIFE-019, AUTHZ-010, GH-010, DASH-010).

## 5. Review follow-ups

- [x] 5.1 API tokens approve by request only with the `approve` scope, at the permission it stands for; a `review` token's request waits, also with `minApproverPermission: write` (AUTHZ-010).
- [x] 5.2 Retire the not-reviewed check when the commit gets a review by any path; one not-reviewed check per pull request and commit (GH-010).
- [x] 5.3 Requests from GitHub under a configuration the deployment cannot run are refused with the reason; Re-run of the configuration or unconfigured check re-reads the configuration and never starts a review (GH-010).
- [x] 5.4 Run buttons name the pull request (`run:<pr>:<sha>`), so Run review works on a fork's check (GH-010).
- [x] 5.5 Delivery dedupe only in the coordinator's bounded memory; one refusal reply per person and commit; fork requests refused when forks are excluded; the re-run review's predecessor check titled "Superseded by a re-run of this commit" (LIFE-019, LIFE-004, AUTHZ-010, GH-010).
