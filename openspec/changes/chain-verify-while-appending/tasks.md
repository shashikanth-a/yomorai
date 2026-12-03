# Tasks

## 1. Verifiers

- [x] 1.1 `verifySpend`: after the walk, read the head. Continue the walk while the head names entries it did not reach. Report an entry as deleted when the continued walk does not reach an earlier head (AUDIT-008, BUDGET-006).
- [x] 1.2 `verifyAudit`: the same (AUDIT-008, AUDIT-003).

## 2. Tests

- [x] 2.1 Contract, on every metadata backend: verification repeated while two store instances append never fails, for the spend ledger and the audit log (AUDIT-008).
- [x] 2.2 Contract: an entry planted past the spend head, and the newest entries removed, are still detected (AUDIT-008, BUDGET-006).
