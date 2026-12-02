# Proposal: Re-run a review, and start one from GitHub

## Why

On a live deployment a maintainer pressed **Re-run** in the dashboard on a pull request whose head commit already had a finished review. Nothing happened:

- The coordinator keeps one review per pull request and head SHA, and `requestReview` returned the finished review. Nothing ran and nothing reached GitHub.
- The dashboard saw the same review id and showed nothing at all.
- GitHub's own **Re-run** button on Yomorai's check sends `check_run` `rerequested` (and **Re-run all checks** sends `check_suite` `rerequested`). Both were ignored.

There was also no way for a maintainer to start a review from GitHub with one action:

- `/yomorai review` created a review that still waited for a second approval step, even when a maintainer typed it.
- A commit that no trigger reviewed (a draft, a label or path filter) had no check at all, so there was no button to press.

## What changes

1. **A finished review can be run again (LIFE-019, critical).** A request for a review of a pull request's current head returns the head's live review when there is one (waiting, queued, running): never a second live review. When the head's newest review has finished, the request creates a new review of the same target, with trigger `rerun`.
   - Finished means succeeded, failed, cancelled, budget exhausted, or superseded while that SHA is again the head.
   - The finished review stays as history, and the re-run is audited (`review_rerun`).
   - The newest review is the target's current one. Publication (LIFE-007), check runs (one per review, by external id), the consolidated comment and the dashboard all follow it.
   - The request may come from the dashboard, GitHub's **Re-run** of the check run or check suite, the check's **Run again** button, or `/yomorai review`.
   - A redelivered event or a repeated request with the same delivery id changes nothing (LIFE-004). Two clicks are serialized by the coordinator: the second finds the review the first created.
2. **A maintainer's request is their approval (AUTHZ-010, critical).** A requester whose live permission meets the approver threshold approves the exact head SHA by asking. The AUTHZ-004 defaults, self-approval and fork rules apply exactly as for `/yomorai approve`. The approval is recorded with its channel and audited, and the review starts at once.
   - **Dashboard and API:** anyone else's request creates a review that waits in `pending_approval`. The check and the comment show the approval UI (GH-006).
   - **From GitHub** (`/yomorai review`, **Run again**, **Run review**, GitHub's Re-run): anyone else is refused. They get one reply saying who can start a review, and nothing is created.
   - A maintainer's request on a fork's pull request is a maintainer approval and runs (when `trust.forks.allow`, as for `approve`).
3. **Buttons on the check (GH-010).**
   - **Finished review:** the completed check carries **Run again**.
   - **Commit no trigger reviewed** (configured repository): it gets one neutral check, "Not reviewed yet", with **Run review**. There is one per SHA.
   - **Refused press:** explained in the check and in the reply.
   - **Webhooks:** Yomorai handles `check_run` `rerequested` and `check_suite` `rerequested` for its own check.
   - **New Apps:** the App manifest subscribes to `check_suite`. Existing Apps must enable the "Check suite" event in their settings; `check_run` was already subscribed.
4. **The dashboard says what happened (DASH-010).** After **Re-run**, the dashboard states one of three outcomes:
   - the review started;
   - it waits for a maintainer, and why;
   - a review of the head is already running.

   When the request created or found another review, the dashboard opens it.

## Not in this change

- Re-running an older commit: only the pull request's current head can be reviewed. A button on an older commit's check is answered with the head to use instead.
- An approval channel that skips validation: every request goes through the coordinator's one validator.

## Impact

- **Code:**
  - `packages/core` (coordinator `requestReview`);
  - `packages/schemas` (trigger `rerun`, audit action, start-review response);
  - `packages/github` (webhook parse, manifest events);
  - `packages/reporting` (check buttons, not-reviewed check);
  - `apps/worker` (webhook, host);
  - `packages/adapters-node` (local server);
  - `apps/web` (Re-run feedback).
- **Formal:** `formal/approval` gains `Request(u, mayWait)`, a request that creates a review for a finished head and approves only with a maintainer's permission, and `MC_bug_request.cfg`, where a request approves without permission; TLC must find the counterexample.
- **Requirements:**
  - added: LIFE-019 (critical), AUTHZ-010 (critical), GH-010, DASH-010;
  - amended in place: LIFE-010 (`/yomorai review` and untriggered commits), AUTHZ-006 (channels), LIFE-001 (a re-run is a new review of the same target).
