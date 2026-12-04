# Tasks

## 1. Sessions per review

- [x] 1.1 `BrowserSlots`: a record per session (review, acquisition time, busy time, last freed, ended, meter); `takeSession` only for the owning review, most recently freed first, not past 80% of the keep-alive; `drainSessions` and `forgetSessions` (BROWSER-018, BROWSER-019).
- [x] 1.2 `browserRunProvider`: reports each session's busy time when it gives or drops it; `reserve` before a new session is acquired, `opened` after; a `budget_exhausted` reservation is not retried as a launch failure (BROWSER-018, BUDGET-012).
- [x] 1.3 `closeBrowserRunSession`: close the session over CDP (`Browser.close`), since `close()` on a connected browser only disconnects (BROWSER-018).
- [x] 1.4 `BROWSER_KEEP_ALIVE_MS` 600 s to 60 s, from the measured gaps between batch steps (BROWSER-019).

## 2. Closing paths

- [x] 2.1 `browsers:release` step after both waves; `finish` closes again before the ledger closes the review; pre-capture closes its own (BROWSER-018).
- [x] 2.2 The repository agent's Workflow-error path closes the review's sessions (BROWSER-018).

## 3. Ledger

- [x] 3.1 A reservation per new session under the review's budgets and price table; at close, one `browser_session_idle` entry for wall time minus busy time, then settlement; no second entry when closed again (BUDGET-011, BUDGET-012).

## 3a. Every ending, once (critique)

- [x] 3a.1 Dropped sessions are closed and metered to their close, or to the keep-alive after the drop (BROWSER-018, BUDGET-011).
- [x] 3a.2 The agent closes and meters the sessions of a review cancelled, superseded or revoked; a session registered after its review ended is drained at once (BROWSER-018).
- [x] 3a.3 `sweep` drains stale records and settles unused tickets instead of deleting records (BROWSER-018, BUDGET-012).
- [x] 3a.4 `appendSpend(..., { oncePerOp })`: one entry per session operation, in one transaction (BUDGET-012).
- [x] 3a.5 The reservation ticket is kept in the agent's storage until the session registers (BUDGET-012).
- [x] 3a.6 `formal/budget/Sessions.tla` with its bug variants; `pnpm tlc` (BROWSER-018, BUDGET-011, BUDGET-012).

## 4. Tests and docs

- [x] 4.1 Tests: sessions closed on success, failure and cancellation; reuse between waves of one review, never across reviews; no session open past the keep-alive; ledger entries equal session wall time; launch staggering and the browser limit unchanged (BROWSER-018, BROWSER-019, BUDGET-011, BUDGET-012).
- [x] 4.2 Docs: self-hosting cost model, status, changelog (BROWSER-018, BROWSER-019, BUDGET-011).
