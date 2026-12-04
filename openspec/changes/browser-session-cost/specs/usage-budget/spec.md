# Spec Delta

## ADDED Requirements

### Requirement: Browser time metered as billed
ID BUDGET-011. Remote browser time SHALL be metered as the browser service bills it: per session, wall time from acquisition to close, idle included. Each closed session SHALL produce one browser-category ledger entry for its wall time not metered by its executions (BUDGET-006), priced from the review's price table (BUDGET-007), so a review's browser entries add up to its sessions' wall time. A session found already closed SHALL be metered until its keep-alive after its last use.

#### Scenario: Idle session
- **WHEN** a session is acquired, kept busy by executions for 90 seconds, idles 30 seconds and is closed 2 minutes after acquisition
- **THEN** the review's browser entries total 120 seconds of browser time, 30 of them in the session's entry, priced at $0.09 per hour by default

### Requirement: Session time reserved before acquisition
ID BUDGET-012. The session time beyond its executions SHALL be reserved under the review's budgets before a session is acquired and settled with the session's entry when it closes; a session the budget cannot cover SHALL NOT be acquired, and metering a session again SHALL NOT add a second entry.

#### Scenario: Budget cannot cover a session
- **WHEN** a review's remaining budget is below a new session's reservation
- **THEN** no session is acquired and the review stops with `budget_exhausted`

#### Scenario: Closed twice
- **WHEN** the finishing step is retried after it metered a session
- **THEN** the ledger holds one entry for that session and its reservation is settled once
