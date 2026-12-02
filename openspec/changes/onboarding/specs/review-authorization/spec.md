# Spec Delta

## ADDED Requirements

### Requirement: Trusted authors run without a separate approval
ID AUTHZ-009 (critical). When `trust.autoApproveAuthors` names a permission, a review SHALL be authorized for its exact head SHA without a maintainer's command if, and only if, the head branch is in the same repository and the author holds at least that permission, read live for that SHA. It SHALL be audited as an approval by policy and never cover another SHA. Without the setting, AUTHZ-001 applies unchanged.

#### Scenario: The maintainer's own pull request
- **WHEN** `autoApproveAuthors: write` is set and an author with write access opens a pull request from a branch of the repository
- **THEN** the review starts without a comment, and the audit log records an approval by policy for that SHA

#### Scenario: A new commit
- **WHEN** the same author pushes another commit
- **THEN** the permission is read again and the new SHA gets its own approval by policy; the old one does not carry over

#### Scenario: A fork
- **WHEN** an author with write access opens a pull request from a fork
- **THEN** the review waits for a maintainer's approval of the exact SHA, as AUTHZ-001 requires

#### Scenario: Permission lost
- **WHEN** the author's permission, read live, is below the setting, or cannot be read
- **THEN** the review waits for a maintainer's approval
