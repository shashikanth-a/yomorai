# Tasks

## 1. Verifiers

- [x] 1.1 `verifySpend`: after the walk, read the head. Continue the walk while the head names entries it did not reach. Report an entry as deleted when the continued walk does not reach an earlier head (AUDIT-008, BUDGET-006).
- [x] 1.2 `verifyAudit`: the same (AUDIT-008, AUDIT-003).

- [x] 1.3 At most five catch-up walks; then a still-growing result naming the last record verified, never a break (AUDIT-008).
- [x] 1.4 Consumers: `SpendView.stillWriting`; dashboard note instead of the red banner; audit page, footer, MCP and CLI wording; CLI exit 3; the API does not reuse a still-growing audit result (AUDIT-008).
- [x] 1.5 A record or entry planted outside the chain (numbered below 1) is reported as a break even when the audit log or the spend ledger is still growing (AUDIT-008, AUDIT-003, BUDGET-006).
- [x] 1.6 `ChainCheck`, `ChainStillGrowing`, `AuditVerifyResponse` and `SpendView` are defined once in `@yomorai/schemas/light` (`zod/mini`), which the full schemas re-export; the dashboard imports only that subpath, loaded on first use; the dashboard and the CLI read the audit check and spend views through their schemas, and the API reads its stored audit result through its schema (AUDIT-008, AUDIT-005).

## 2. Tests

- [x] 2.1 Contract, on every metadata backend: verification repeated while two store instances append never fails, for the spend ledger and the audit log (AUDIT-008).
- [x] 2.2 Contract: an entry planted past the spend head, and the newest entries removed, are still detected (AUDIT-008, BUDGET-006).
- [x] 2.3 Contract: a writer that appends before every head read gets a still-growing result after exactly six head reads, for both chains, and the view says `stillWriting` (AUDIT-008).
- [x] 2.4 Footer, CLI text and dashboard notice for a ledger still being written versus a failed check (AUDIT-008, BUDGET-008).
- [x] 2.5 Contract: a planted out-of-chain record or spend entry while the chain grows is a break, not growing; a malformed or still-growing stored audit result is walked again; malformed audit and spend answers are errors in the dashboard and the CLI (AUDIT-008, AUDIT-005).
