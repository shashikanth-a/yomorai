# Spec Delta

## ADDED Requirements

### Requirement: A finished review can be run again
ID LIFE-019 (critical). A request for a review of a pull request's head SHALL return the head's live review when one exists, never creating a second live review for a target. When the head's newest review has finished, the request SHALL create a new review of the same target with trigger `rerun`, keeping the finished one as history. The newest review of a target SHALL be its current review everywhere. A request whose delivery id was already handled SHALL change nothing.

#### Scenario: What finished means
- **WHEN** the head's newest review succeeded, failed, was cancelled, exhausted its budget, or was superseded and its commit is the head again
- **THEN** a request creates a new review of that target, and the re-run is audited

#### Scenario: The current review
- **WHEN** a target has a finished review and its re-run
- **THEN** publication, the check run, the pull request comment and the dashboard follow the re-run

#### Scenario: Re-run of a finished review
- **WHEN** the head's review has succeeded (or failed, was cancelled, or exhausted its budget) and a maintainer presses Re-run in the dashboard
- **THEN** a new review of the same pull request and head SHA is created and starts, the finished review is kept unchanged, and the check and the comment show the new review

#### Scenario: A review is already live
- **WHEN** a re-run is requested while the head's review waits for approval, is queued or is running
- **THEN** that review is returned and no other review is created

#### Scenario: Two clicks
- **WHEN** two re-run requests for the same head arrive one after the other
- **THEN** the second returns the review the first created

#### Scenario: Redelivered Re-run
- **WHEN** GitHub delivers the same `check_run` or `check_suite` `rerequested` delivery twice
- **THEN** exactly one review is created and one execution started
