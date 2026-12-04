# Spec Delta

## ADDED Requirements

### Requirement: Browser sessions end with the review's browser work
ID BROWSER-018. On Cloudflare, a remote browser session SHALL belong to the review that acquired it and SHALL be reused only by that review's later batches and waves. When the review's browser work ends, and again when the review finishes (succeeded, failed, cancelled or stopped by a budget), every session it acquired SHALL be closed, not only disconnected. The browser limit (BROWSER-012), launch staggering (BROWSER-016) and per-execution contexts (BROWSER-006) SHALL be unchanged.

#### Scenario: Reuse between waves of one review
- **WHEN** a first-wave batch step gives its session back and a second-wave batch of the same review starts 20 seconds later
- **THEN** the second-wave batch reconnects that session instead of acquiring a new one

#### Scenario: Another review of the repository
- **WHEN** a review of the repository starts while another review's session is free
- **THEN** it acquires its own session and does not reconnect the other review's

#### Scenario: Review finishes
- **WHEN** a review's batches have all run, whether the review then succeeds, fails, is cancelled or is stopped by its budget
- **THEN** every session it acquired is closed, and no session of it is left for its keep-alive to close

### Requirement: Session keep-alive as a safety net
ID BROWSER-019. The keep-alive of a remote browser session SHALL be at most 90 seconds, so a session that a crashed step or Worker leaves open closes within that time of its last use, and a warm session SHALL NOT be offered once idle for 80% of its keep-alive.

#### Scenario: Crashed step
- **WHEN** a batch step's Worker dies while holding a session and the review never reaches its finishing path
- **THEN** the session closes within the keep-alive (at most 90 seconds) of its last use

#### Scenario: Stale warm session
- **WHEN** a session of the review has been free for longer than 80% of its keep-alive
- **THEN** the next batch acquires a new session instead of reconnecting it
