# Spec Delta

## ADDED Requirements

### Requirement: Verification while records are appended
ID AUDIT-008. Verifying the audit log (AUDIT-003) or the spend ledger (BUDGET-006) while records are appended SHALL NOT report an intact chain as broken. A verification SHALL follow a head that moved during its walk at most five times. A chain still growing after that SHALL be reported as still being written, never as a break, in every interface. Verification SHALL still detect a modified, deleted, reordered or inserted record.

#### Scenario: Review running while the dashboard verifies spend
- **WHEN** model calls and browser time are appended to the spend ledger from several writers while the ledger is verified again and again
- **THEN** every verification succeeds and the totals are not reported as unverifiable

#### Scenario: A writer that never pauses
- **WHEN** every read of the chain head finds new records appended since the last one
- **THEN** verification ends after at most five catch-up walks and reports the ledger as still being written through the last record it verified
- **AND** the dashboard shows a note rather than the "Totals cannot be verified" banner, the comment footer and MCP say "still being written", the CLI exits with the incomplete code, and the API does not reuse the result

#### Scenario: Record planted past the head
- **WHEN** a correctly hashed and linked entry is inserted after the newest entry without moving the head
- **THEN** verification reports that the head does not match the newest entry

#### Scenario: Newest records removed
- **WHEN** the newest records are deleted and nothing is appended
- **THEN** verification reports the first missing record as deleted
