# Tasks

## 1. Webhook intake

- [x] 1.1 Rejected deliveries: no audit record and no stored state; logged with a safe delivery id, counted per minute per isolate, individual lines bounded, a summary per minute (AUDIT-004, LIFE-009).
- [x] 1.2 Comment-edit deliveries claimed atomically before handling, released on failure, a stale claim taken over after ten minutes (LIFE-020).
- [x] 1.3 The scheduled run removes delivery records older than seven days in bounded batches (LIFE-020).

## 2. Audit log

- [x] 2.1 `GET /api/audit/verify`: maintainers of a served repository, or approve-scoped tokens, only; one walk reused for ten minutes, with `checkedAt` (AUDIT-005).
- [x] 2.2 Store writes that take their audit record and write it in the same transaction, conditional on the chain head: tokens, revocation, authentication profiles, configuration, repository settings (AUDIT-006).
- [x] 2.3 `decideTestCandidate`: applied only from the state decided from, atomically with its record; a lost race is 409 and audited as denied (AUDIT-006).
- [x] 2.4 The API, the pre-capture setting, the Worker and local hosts use them (AUDIT-006).

## 3. Tests and docs

- [x] 3.1 Adversarial: forged deliveries and a flood write nothing and log a bounded number of lines; racing decisions; changes while the log refuses appends (AUDIT-004, AUDIT-006).
- [x] 3.2 Contract: verification access and reuse; atomic changes through the API on every metadata backend; claims and pruning (AUDIT-005, AUDIT-006, LIFE-020).
- [x] 3.3 Docs: security (AUDIT-004, AUDIT-005, AUDIT-006).
