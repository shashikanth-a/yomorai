# Spec Delta

## ADDED Requirements

### Requirement: Buttons on the check
ID GH-010. The completed check of a finished review SHALL carry a **Run again** button, and a commit no trigger reviewed SHALL get one neutral "Not reviewed yet" check with a **Run review** button. A press, or GitHub's Re-run of Yomorai's check run or check suite, SHALL be a request for a review of that check's commit by whoever pressed it (AUTHZ-010). A refused Run review SHALL be explained on its check. The App manifest SHALL subscribe to `check_suite`.

#### Scenario: Run again
- **WHEN** a maintainer presses Run again on the completed check of the head's review
- **THEN** a new review of that commit is created, approved by them, and its check shows it queued or in progress

#### Scenario: A commit no trigger reviewed
- **WHEN** a draft pull request is opened in a repository that does not review drafts
- **THEN** its head gets one neutral check "Not reviewed yet" with a Run review button, and a maintainer's press starts the review

#### Scenario: Pressed without permission
- **WHEN** someone below the approver threshold presses Run review
- **THEN** nothing is created and the check and a reply explain who can start a review

#### Scenario: GitHub's Re-run
- **WHEN** a maintainer presses Re-run on Yomorai's check run, or Re-run all checks on the commit
- **THEN** it is handled as Run again, once per delivery

#### Scenario: An older commit
- **WHEN** Run again or Re-run is pressed on the check of a commit that is no longer the head
- **THEN** nothing is created and the reply names the head commit
