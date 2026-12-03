# Spec Delta

## ADDED Requirements

### Requirement: Verification while records are appended
ID AUDIT-008. Verifying the audit log (AUDIT-003) or the spend ledger (BUDGET-006) while records are appended SHALL NOT report an intact chain as broken. Records appended during verification SHALL either be verified or left for the next run. Verification SHALL still detect a modified, deleted, reordered or inserted record, including one past the chain head.

#### Scenario: Review running while the dashboard verifies spend
- **WHEN** model calls and browser time are appended to the spend ledger from several writers while the ledger is verified again and again
- **THEN** every verification succeeds and the totals are not reported as unverifiable

#### Scenario: Record planted past the head
- **WHEN** a correctly hashed and linked entry is inserted after the newest entry without moving the head
- **THEN** verification reports that the head does not match the newest entry

#### Scenario: Newest records removed
- **WHEN** the newest records are deleted and nothing is appended
- **THEN** verification reports the first missing record as deleted
