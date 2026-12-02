# Spec Delta

## ADDED Requirements

### Requirement: A maintainer's request for a review is their approval
ID AUTHZ-010 (critical). A request for a review of a pull request's head by a person who may approve it (AUTHZ-004 threshold, read live, and the self-approval and fork rules of `/yomorai approve`) SHALL be an approval of that exact head SHA, recorded with its channel and audited, and the review SHALL start. Anyone else's request SHALL wait for approval when made from the dashboard or the API, and SHALL be refused, explained once and create nothing when made from GitHub.

#### Scenario: A maintainer re-runs from the dashboard
- **WHEN** a maintainer presses Re-run on a finished review
- **THEN** the new review is approved by them for the head SHA through the dashboard channel, the approval is audited, and it starts

#### Scenario: A collaborator re-runs from the dashboard
- **WHEN** someone with write permission, below the approver threshold, presses Re-run
- **THEN** the new review waits in `pending_approval` and the check and the comment show how a maintainer approves it

#### Scenario: `/yomorai review` by a maintainer
- **WHEN** a maintainer comments `/yomorai review`
- **THEN** the review of the head is created (or re-run) approved by them and starts

#### Scenario: `/yomorai review` by a collaborator
- **WHEN** someone below the approver threshold comments `/yomorai review`, or presses Run again, Run review or GitHub's Re-run
- **THEN** nothing is created, the refusal is audited, and one reply says who can start a review

#### Scenario: The author re-runs their own pull request
- **WHEN** the author, holding the approver threshold, requests a review of their own pull request and `trust.allowSelfApproval` is false
- **THEN** the request is treated as one by someone who may not approve

#### Scenario: A fork's pull request
- **WHEN** a maintainer requests a review of a fork's pull request and forks are allowed
- **THEN** it is a maintainer's approval of that exact SHA and the review starts
