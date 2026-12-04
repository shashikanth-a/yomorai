# Spec Delta

## ADDED Requirements

### Requirement: Browser time metered as billed
ID BUDGET-011. Remote browser time SHALL be metered as the browser service bills it: per session, wall time from acquisition to close, idle included. Each closed session SHALL produce one browser-category ledger entry for its wall time not metered by its executions (BUDGET-006), priced from the review's price table (BUDGET-007). A session found already closed SHALL be metered until its keep-alive after its last use; a dropped session was last used when it was dropped.

#### Scenario: Idle session
- **WHEN** a session is acquired, kept busy by executions for 90 seconds, idles 30 seconds and is closed 2 minutes after acquisition
- **THEN** the review's browser entries total 120 seconds of browser time, 30 of them in the session's entry, priced at $0.09 per hour by default

#### Scenario: Dropped session
- **WHEN** a session's connection drops 10 seconds after acquisition and the session is closed 20 seconds later
- **THEN** its entry covers the 30 seconds to its close; had it already been gone, the keep-alive after the drop

### Requirement: Session time reserved before acquisition
ID BUDGET-012. The session time beyond its executions SHALL be reserved under the review's budgets before a session is acquired, kept by the repository's coordinator (not a step's memory) until the session registers under it, and settled with the session's entry when it closes; a session the budget cannot cover SHALL NOT be acquired. Concurrent or repeated metering of a session SHALL add one entry, in one transaction, and a reservation no session used SHALL be settled at nothing.

#### Scenario: Budget cannot cover a session
- **WHEN** a review's remaining budget is below a new session's reservation
- **THEN** no session is acquired and the review stops with `budget_exhausted`

#### Scenario: Closed twice
- **WHEN** the finishing step is retried after it metered a session
- **THEN** the ledger holds one entry for that session and its reservation is settled once

#### Scenario: Two closers at once
- **WHEN** the finishing step and the agent's cancel or error path close the same session concurrently
- **THEN** the ledger holds one entry for that session, and both settle its reservation with that entry

#### Scenario: Isolate evicted before the session registers
- **WHEN** the isolate that reserved a session is evicted before the session is registered
- **THEN** the session registers under the reservation kept by the repository's coordinator and is metered when it closes
