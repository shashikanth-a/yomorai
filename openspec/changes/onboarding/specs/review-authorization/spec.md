# Spec Delta

## ADDED Requirements

### Requirement: Trusted authors run without a separate approval
ID AUTHZ-009 (critical). When `trust.autoApproveAuthors` names a permission, a review SHALL be authorized for its exact head SHA without a maintainer's command if, and only if, the head branch is in this repository, the author and the event's sender hold at least that permission, read live for that SHA, and, under `maintain` or `admin`, the event is a push. It SHALL be audited as an approval by policy for that SHA alone. Without the setting, AUTHZ-001 applies.

#### Scenario: The maintainer's own pull request
- **WHEN** `autoApproveAuthors: write` is set and an author with write access opens a pull request from a branch of the repository
- **THEN** the review starts without a comment, and the audit log records an approval by policy for that SHA

#### Scenario: A new commit
- **WHEN** the same author pushes another commit
- **THEN** the permission is read again and the new SHA gets its own approval by policy; the old one does not carry over

#### Scenario: A fork
- **WHEN** an author with write access opens a pull request from a fork
- **THEN** the review waits for a maintainer's approval of the exact SHA, as AUTHZ-001 requires

#### Scenario: A push by someone below the setting
- **WHEN** a collaborator whose permission is below the setting, or cannot be read, pushes a commit to a maintainer's branch
- **THEN** the review of that commit waits for a maintainer's approval

#### Scenario: Opened or marked ready under maintain or admin
- **WHEN** `autoApproveAuthors: maintain` (or `admin`) is set and a pull request is opened, reopened or marked ready for review, whoever sends it
- **THEN** the review waits for a maintainer's approval: the sender of these events need not be who pushed the head, and only a push's sender is its writer

#### Scenario: A draft, pushed by a collaborator, then ready for review
- **WHEN** `autoApproveAuthors: maintain` is set, a maintainer opens a draft, a collaborator with write pushes to its branch, and the maintainer marks it ready for review
- **THEN** the review of the collaborator's commit waits for a maintainer's approval; under `write` it is approved by policy, since whoever pushes to a branch of the repository holds write

#### Scenario: A push by a bot
- **WHEN** a bot (for example Dependabot) pushes to a branch and its permission does not meet the setting, or cannot be read
- **THEN** the review of that commit waits for a maintainer's approval

#### Scenario: Permission lost
- **WHEN** the author's permission, read live, is below the setting, or cannot be read
- **THEN** the review waits for a maintainer's approval
