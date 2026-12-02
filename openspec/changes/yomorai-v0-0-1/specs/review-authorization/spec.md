# Spec Delta

## Purpose

Ensures that protected review execution only happens when a trusted maintainer has approved the exact commit being reviewed, under the repository's trust policy.

## ADDED Requirements

### Requirement: Protected execution requires approval
ID AUTHZ-001 (critical). A review SHALL NOT start browser execution, load authentication profiles or spend model budget unless a valid approval exists for the review's exact head SHA: a maintainer's approval, or an approval by the trust policy as AUTHZ-009 defines it (`trust.autoApproveAuthors`, same-repository heads only). There SHALL be no other configuration that authorizes execution without a maintainer approval.

#### Scenario: Unapproved PR waits
- **WHEN** a PR from a contributor without write access is opened and no approval exists
- **THEN** the review stays in `pending_approval` and a GitHub check explains how a maintainer can approve it

#### Scenario: Maintainer's own PR
- **WHEN** a repository admin opens a PR, `trust.autoApproveAuthors` is not set and nobody has approved its head SHA
- **THEN** the review stays in `pending_approval`; no author is exempt from approval except through the AUTHZ-009 policy

### Requirement: Approval is bound to an exact head SHA
ID AUTHZ-002 (critical). An approval SHALL record the approver, timestamp and the full 40-character head SHA it approves. It SHALL authorize only a review whose head SHA equals that SHA.

#### Scenario: Approval names a different SHA
- **WHEN** a maintainer approves SHA A but the PR head is SHA B
- **THEN** the approval is rejected with a message naming both SHAs and no execution starts

### Requirement: New commits invalidate approval
ID AUTHZ-003 (critical). Any change of PR head SHA, including force-pushes, SHALL invalidate all approvals for previous SHAs.

#### Scenario: Push after approval
- **WHEN** SHA A is approved and the author then pushes SHA B before execution begins
- **THEN** no execution starts for SHA B until a new approval for SHA B exists

### Requirement: Approver permission verification
ID AUTHZ-004 (critical). An approval SHALL be accepted only if the approver currently has a repository permission at or above the configured minimum, verified through the GitHub API at approval time. The default minimum SHALL be `maintain` for organization repositories and `admin` for user-owned repositories (which have no `maintain` role); it SHALL be configurable no lower than `write`. The PR author SHALL NOT approve their own PR unless the policy explicitly allows it.

#### Scenario: Approval by insufficient permission
- **WHEN** a user with `triage` permission issues the approve command
- **THEN** the approval is rejected and recorded in the audit log as denied

### Requirement: Trust policy
ID AUTHZ-005. Each repository SHALL have a trust policy defining minimum approver permission, whether PRs from forks may ever run, whether authenticated profiles may be used for forks, and whether authors may approve their own PRs. Fork PRs SHALL NOT use authenticated profiles unless the policy allows it.

#### Scenario: Fork PR with authenticated profile
- **WHEN** an approved fork PR targets a route configured with an authenticated profile and the policy disallows fork authentication
- **THEN** that scenario is skipped as `not_authorized` and the report states why

### Requirement: Approval channels
ID AUTHZ-006. Maintainers SHALL be able to approve via a PR comment command naming the SHA (`/yomorai approve <sha>`), a GitHub check run action, the dashboard or the CLI, and by requesting a review of the head (AUTHZ-010); all channels SHALL apply the same validation.

#### Scenario: Dashboard approval
- **WHEN** a maintainer approves from the dashboard
- **THEN** the same permission and SHA checks apply as for the comment command, and the approval is audited

### Requirement: Authorization re-checked before execution
ID AUTHZ-007 (critical). Authorization SHALL be re-validated immediately before browser execution starts and before results are published; if the approval is no longer valid the review SHALL stop.

#### Scenario: Approval revoked
- **WHEN** a maintainer revokes approval while the review is queued
- **THEN** the review does not start execution and returns to `pending_approval`
