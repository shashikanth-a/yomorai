# Tasks

## 1. Verifiers

- [x] 1.1 `verifySpend`: after the walk, read the head. Continue the walk while the head names entries it did not reach. Report an entry as deleted when the continued walk does not reach an earlier head (AUDIT-008, BUDGET-006).
- [x] 1.2 `verifyAudit`: the same (AUDIT-008, AUDIT-003).

- [x] 1.3 At most five catch-up walks; then a still-growing result naming the last record verified, never a break (AUDIT-008).
- [x] 1.4 Consumers: `SpendView.stillWriting`; dashboard note instead of the red banner; audit page, footer, MCP and CLI wording; CLI exit 3; the API does not reuse a still-growing audit result (AUDIT-008).

## 2. Tests

- [x] 2.1 Contract, on every metadata backend: verification repeated while two store instances append never fails, for the spend ledger and the audit log (AUDIT-008).
- [x] 2.2 Contract: an entry planted past the spend head, and the newest entries removed, are still detected (AUDIT-008, BUDGET-006).
- [x] 2.3 Contract: a writer that appends before every head read gets a still-growing result after exactly six head reads, for both chains, and the view says `stillWriting` (AUDIT-008).
- [x] 2.4 Footer, CLI text and dashboard notice for a ledger still being written versus a failed check (AUDIT-008, BUDGET-008).
