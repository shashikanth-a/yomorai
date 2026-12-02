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

#### Scenario: The not-reviewed check is retired
- **WHEN** a commit that has the not-reviewed check gets a review by any path (marked ready, a trigger matched on a later delivery, Run review, `/yomorai review`, the dashboard)
- **THEN** that check says the commit is reviewed in the Yomorai check, links the review, and has no button

#### Scenario: A fork's not-reviewed check
- **WHEN** a maintainer presses Run review on the not-reviewed check of a fork's pull request, whose check run lists no pull request
- **THEN** the button's own pull request number is used, the pull request must be open with that commit as its head, and the review starts

#### Scenario: The earlier check after a re-run
- **WHEN** a finished review is re-run
- **THEN** its check keeps its conclusion and result, is titled "Superseded by a re-run of this commit", links the new review and has no button

#### Scenario: A configuration the deployment cannot run
- **WHEN** Run again, Run review, GitHub's Re-run or `/yomorai review` is used while the configuration cannot verify the preview (DEPLOY-008)
- **THEN** no review is created and the reply and the configuration check give the reason

#### Scenario: Re-run of the configuration check
- **WHEN** GitHub's Re-run is pressed on the configuration check or the unconfigured repository's check
- **THEN** the configuration is read again and that check is written again; no review starts, and a configuration that can run now leaves the commit's not-reviewed check with Run review

#### Scenario: Repeated refusals
- **WHEN** the same person is refused again for the same commit
- **THEN** the reply is not written again

#### Scenario: An older commit
- **WHEN** Run again or Re-run is pressed on the check of a commit that is no longer the head
- **THEN** nothing is created and the reply names the head commit
