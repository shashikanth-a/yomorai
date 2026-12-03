# Proposal: Verify a hash chain while it grows

## Why

While a review runs, the dashboard showed "Totals cannot be verified: the spend ledger failed its hash-chain check" for a few seconds, and the message cleared when the review finished. Nothing had been changed. The ledger verifier walked the entries and then read the chain head in a separate query. An append that committed between the two moved the head past the last entry the walk had seen, and the head check reported that entries had been removed. The audit log verifier had the same race and reported "record N is missing: deleted from the end of the log".

The writers are not at fault. An append moves the head and inserts its entries in one transaction, conditional on the head it read, so the chain never forks and is never torn. Only the reader saw an inconsistent snapshot. More concurrent executions and model calls made the window easy to hit. A false integrity failure teaches people to ignore the real one.

## What changes

- **Verification while appending (AUDIT-008).** The spend ledger verifier (BUDGET-006) and the audit log verifier (AUDIT-003) read the head after walking the chain. If the head names entries the walk did not reach, those entries were appended during the walk, and the walk continues up to the head. An entry up to an earlier head that the continued walk cannot find was deleted. An entry past the head, a head that does not match the newest entry, and a changed, removed or reordered entry are still reported as before.

The catch-up is bounded at five rounds, so verification always ends. A ledger that is still growing after five rounds is reported as still being written, with the last record verified. This is a third result, distinct from a break. The dashboard shows a quiet note instead of the red banner, the audit page names the record verified so far, and the comment footer and MCP say "still being written". The CLI exits with the incomplete code (3), not the findings code. `GET /api/audit/verify` does not reuse that result for ten minutes.

A still-growing result never hides a record or spend entry planted outside the chain: that check runs before the walk gives up. The results cross the network as typed data: `ChainCheck`, `ChainStillGrowing`, `AuditVerifyResponse` and `SpendView` are schemas, defined once with `zod/mini` in `@yomorai/schemas/light` so the dashboard loads them as a small separate chunk, and the dashboard, the CLI and the API's stored result read them through those schemas, so a malformed answer is an error rather than a verdict.

D1 has no interactive transactions, so a consistent snapshot cannot come from the database. The walk relies only on the writers' atomic head-and-entries transaction, which every backend provides.

## Impact

Changed: `packages/storage` (`verifySpend` and `verifyAudit`); `packages/schemas` (`ChainCheck`, `ChainStillGrowing`, `SpendView.stillWriting`); `packages/core` (`readSpendView`); `packages/api` (no reuse of a still-growing audit result); `packages/reporting` (footer); `apps/web` (Spend notice, amounts, audit status); `apps/cli` (text and exit code); `apps/mcp` (`stillWriting`).

Formal models: none. The append protocol, budget reservation and settlement do not change. `formal/budget` models reservation and settlement, not the hash chain.

Requirements: adds AUDIT-008, which refines AUDIT-003 and BUDGET-006 without changing them.
