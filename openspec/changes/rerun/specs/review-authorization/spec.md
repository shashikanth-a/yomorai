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
- **THEN** nothing is created, one reply says who can start a review, and the refusal is audited once per person and commit when the person has write permission or more (AUDIT-007)

#### Scenario: The author re-runs their own pull request
- **WHEN** the author, holding the approver threshold, requests a review of their own pull request and `trust.allowSelfApproval` is false
- **THEN** the request is treated as one by someone who may not approve

#### Scenario: An API token
- **WHEN** an API token requests a review (for example `yomorai review --remote`, or MCP `start_review`)
- **THEN** a token with the `approve` scope approves with the permission that scope stands for (the approver minimum), and a token without it gets a review that waits, even when the approver minimum is `write`

#### Scenario: A fork when forks are not reviewed
- **WHEN** anyone requests a review of a fork's pull request and `trust.forks.allow` is false
- **THEN** the request is refused with that reason and no review is created to wait

#### Scenario: A fork's pull request
- **WHEN** a maintainer requests a review of a fork's pull request and forks are allowed
- **THEN** it is a maintainer's approval of that exact SHA and the review starts
