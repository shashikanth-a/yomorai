# Spec Delta

## ADDED Requirements

### Requirement: Re-run says what happened
ID DASH-010. After Re-run, the dashboard SHALL say what the request did: the review started, it waits for a maintainer's approval (and why), or a review of the head is already running. When the request created or found a review other than the one shown, the dashboard SHALL open that review. It SHALL never do nothing silently.

#### Scenario: Re-run by a maintainer
- **WHEN** a maintainer presses Re-run on a finished review
- **THEN** the dashboard opens the new review and says it started

#### Scenario: Re-run by a collaborator
- **WHEN** someone with write permission below the approver threshold presses Re-run
- **THEN** the dashboard opens the new review and says it waits for a maintainer's approval
