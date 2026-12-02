# Spec Delta

## ADDED Requirements

### Requirement: Comment-edit deliveries handled once and forgotten
ID LIFE-020. A comment-edit delivery SHALL be claimed atomically before it is handled, so that of concurrent copies exactly one is handled and the others are answered as duplicates. A handling failure SHALL release the claim, and a claim older than ten minutes whose handling never finished SHALL be taken over by a redelivery. Delivery records SHALL be removed by the scheduled run once older than seven days, and not-reviewed check records once older than thirty days, in bounded batches.

#### Scenario: Two copies at once
- **WHEN** two copies of the same checkbox delivery arrive together after a first attempt failed retryably
- **THEN** one is handled, the other is answered `duplicate`, and the approver's permission is read once

#### Scenario: Old delivery records
- **WHEN** the scheduled run finds delivery records older than seven days
- **THEN** it removes them and keeps newer records and every other kind of host state

#### Scenario: Old not-reviewed check records
- **WHEN** the scheduled run finds records of not-reviewed checks older than thirty days
- **THEN** it removes them in bounded batches and keeps newer records; a record is also removed when its commit gets a review
