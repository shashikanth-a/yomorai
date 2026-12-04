# Proposal: Close browser sessions when a review's browser work ends

## Why

Browser Run bills a session from the moment it is acquired until it closes, idle time included. Yomorai only ever disconnected from its sessions: a step's provider gave a healthy session back to the repository's pool for warm reuse, acquired with `keep_alive` at its documented maximum of 10 minutes. Nothing closed a session; each one idled until Browser Run's idle timeout closed it.

Browser Run's analytics for the deployment, 2026-11-30 to 2026-12-03: 256 sessions, 49.8 browser hours billed (40 above the 10 included, $3.60 before tax), an average session of 11 to 13 minutes, and close reasons 245 `BrowserIdle` and 11 `NormalClosure`. A review's browsers work for 1 to 3 minutes, so about 80 to 85% of the billed time was idle keep-alive.

The spend ledger metered only the time executions kept a browser busy, so the dashboard's cost per review was well under the invoice.

Measured from the deployment's Workflow step timings (60 reviews, the same period), a session freed by one batch step was taken by the next at most 19 s later (median 3 s, 90th percentile 10 s). Nothing in a review waits for a browser for minutes; a 10-minute keep-alive buys only cross-review reuse, which at today's volume saves about 1.3 s of launch per review (below).

## What changes

- **Sessions belong to a review (BROWSER-018).** The repository's coordinating object records each session with the review that acquired it. Warm reuse stays, but only between the review's own batch steps and waves (the most recently freed session first); a session is never handed to another review.
- **Closed when the browser work ends (BROWSER-018).** Once every batch of both waves has run, a `browsers:release` step closes every session the review acquired: the browser itself, over CDP (`Browser.close`), since `close()` on a connected browser only disconnects. The review's `finish` step closes again whatever was opened since (test-candidate self-checks) and whatever a failed step left, before the ledger closes the review. A Workflow that errors past its retries is handled by the repository's agent, which closes the review's sessions too. Success, failure, cancellation and budget stops all reach one of these paths.
- **Keep-alive as a safety net (BROWSER-019).** `keep_alive` drops from 600 s to 60 s (Browser Run's default). It now only bounds what a crashed step or Worker leaves open. A warm session is offered within 80% of it (48 s), above every measured gap between batch steps (19 s at most).
- **Browser time metered as billed (BUDGET-011, BUDGET-012).** Each new session reserves its time beyond its executions under the review's budgets before it is acquired (no session is acquired when the budget cannot cover it). When the session is closed, one ledger entry (`browser_session_idle`, category `browser`) records its wall time not already metered by executions, priced at the review's price table ($0.09 per browser hour by default; the 10 included hours are noted, never subtracted), and settles the reservation. A review's browser entries then add up to its sessions' wall time from acquisition to close, idle keep-alive included. A session already closed by the service is metered to its keep-alive after its last use.
- **Every ending closes (BROWSER-018).** A review cancelled, superseded or revoked has its sessions closed and metered by the repository's agent at once, whether or not its Workflow reaches its own closing steps; a session one of its steps still registers afterwards is closed as it registers. A dropped session (it failed to connect or disconnected) is never offered again but may still be open, so it is closed too, and metered to its close, or to its keep-alive after the drop if it was already gone. Records no closer came back for (a terminated Workflow) are drained, closed, metered and settled by a sweep once idle past the step lease, never deleted unmetered.
- **Metered once, under a durable reservation (BUDGET-012).** The reservation's ticket is kept in the repository's agent until the session registers under it, not in the memory of the step that reserved it. The session's entry is appended once per operation in one ledger transaction, so concurrent closers (finish and the cancel or error path) add one entry and settle with it; a reservation no session used is settled at nothing by the sweep.
- **Unchanged:** the per-repository browser limit and queue (BROWSER-012), launch staggering at 400 ms (BROWSER-016), contexts per browser, and a fresh context per execution (BROWSER-006).

## Cost and latency

- Billed time per session: from about 11 to 13 minutes to the review's browser work (1 to 3 minutes) plus at most a few seconds; for a session lost to a crash, at most 60 s after its last use.
- Cold start: each review now starts with no warm session. Measured from the same Workflow timings, the first execution of a review started 5.2 s (median) after its first batch step when no earlier review of the repository could have left a warm session (47 reviews), and 3.9 s when one could have (12 reviews): about 1.3 s per review at the median, about 1 s at the 90th percentile. New launches stay 400 ms apart, as before. Test-candidate self-checks, which run after the verdict is published, open one new session (off the verdict path).

## Impact

Changed: `packages/adapters-cloudflare` (`browserRunProvider` reports each session's busy time and the reservation and registration hooks; `closeBrowserRunSession`), `apps/worker` (`BrowserSlots` session records per review, `browser-sessions.ts` closing and metering, the agent's RPC and Workflow-error path, `browsers:release` and `finish`, engine ports), docs.

Formal models: `formal/budget/Sessions.tla` (new, beside `Budget.tla`) models a session from its reservation to its metering: the ticket kept by the repository's agent, acquisition, reuse by its own review, drop, drain, concurrent and crashing closers, the sweep of records no closer came back for, and the settlement. Its invariants: no double metering, no reservation left unsettled once a record is gone, an acquired session metered under its reservation, no session offered after it was drained or to another review, nothing forgotten while still open; and, as liveness, every acquired session of an ended review is eventually closed (or expired) and metered. `Budget.tla` is unchanged: a session's reservation is one more operation of it.

Requirements: adds BROWSER-018 and BROWSER-019 (refine BROWSER-011's warm sessions and BROWSER-016's reuse), BUDGET-011 and BUDGET-012 (refine BUDGET-006's browser seconds and BUDGET-002's reservations).
