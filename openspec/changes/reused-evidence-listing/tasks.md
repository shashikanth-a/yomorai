# Tasks

## 1. Reading reused evidence (STORE-010)

- [x] 1.1 `reviewEvidence` and `reusableEvidence` in `packages/storage`: own rows, then the production rows of each execution a finding's cited production evidence comes from, same repository only (STORE-010).
- [x] 1.2 `GET /api/reviews/:id/evidence`, the finding detail and the export use them; status still from the blob (STORE-010, STORE-002).
- [x] 1.3 The local MCP backend's finding evidence admits reused production rows by the same rule and counts what it does not admit as missing (STORE-010).
- [x] 1.4 `reviewEvidence` reads cited rows with bounded concurrency (STORE-010).

## 2. Tests

- [x] 2.1 Contract test: review B reusing review A's production execution lists it verified, its finding is supported and exported; a tampered reused blob is `integrity_failed` and unsupported; another repository's evidence is not listed (STORE-010).
- [x] 2.2 Playwright: B's finding shows supported and its evidence viewer shows the reused production capture; tampered, the viewer shows the integrity failure (STORE-010).
- [x] 2.3 Unit tests: the local MCP backend lists a reused production capture verified, a tampered one `integrity_failed`, and never admits another review's preview; `reviewEvidence` keeps at most six reads in flight (STORE-010).
