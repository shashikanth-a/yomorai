# Spec Delta

## Purpose

Records security-relevant actions in an append-only, tamper-evident log that customers can inspect and export.

## ADDED Requirements

### Requirement: Audited events
ID AUDIT-001 (critical). Yomorai SHALL write an audit record for approval granted, denied (within the bounds of AUDIT-007) and revoked; execution started, completed and failed; cancellation; publication; credential access (profile load, decrypt); configuration change; blocked navigation and blocked production requests; and test-candidate approval and export.

#### Scenario: Credential load audited
- **WHEN** an execution loads an authenticated profile
- **THEN** an audit record names the profile ID, review, execution and actor without containing the secret

### Requirement: Record contents
ID AUDIT-002. Each record SHALL include timestamp, actor (user, GitHub App, system), action, target (repository, PR, SHA, review, execution), outcome and reason, and SHALL NOT include secret values.

#### Scenario: Denied approval record
- **WHEN** an approval is denied for insufficient permission
- **THEN** the record shows the actor, the PR and SHA, outcome `denied` and reason `insufficient_permission`

### Requirement: Append-only hash chain
ID AUDIT-003 (critical). Audit records SHALL be append-only and each SHALL include the hash of the previous record; a verification command SHALL detect any modified, deleted or reordered record.

#### Scenario: Deleted record detected
- **WHEN** an audit record is removed from storage
- **THEN** `yomorai audit verify` reports a chain break at that position
