# Proposal: A review lists the production evidence it reused

## Why

When a review reuses another review's production captures (the production-baseline cache, STORE-006), its findings cite evidence rows that belong to the review that captured them. Three readers looked only at the review's own rows:

- `GET /api/reviews/:id/evidence` listed only the review's own rows, so the dashboard found the cited production evidence absent and showed every such finding as unsupported, with the evidence viewer reporting an integrity failure although every blob matched its hash.
- `GET /api/reviews/:id/findings/:findingId` dropped evidence whose `reviewId` was another review's, so it counted the reused production evidence as missing and answered `supported: false`.
- The export (STORE-005) left the reused production evidence out of the archive.
- The local MCP server's finding-evidence tool (`get_finding_evidence`) did the same as the finding detail, and, counting nothing as missing, could answer `supported: true` on the preview evidence alone.

## What changes

1. **A review's evidence includes the production captures it reused (STORE-010).** `reviewEvidence` in `packages/storage` returns the review's own rows, then, for each production evidence id its findings cite that is not its own, the rows of that capture's execution in the originating review. Only production rows of the same repository count; preview rows are never reused.
2. **Each row is checked as the review's own are.** Status comes from the blob (presence and attested hash in a listing; bytes and hash for content and export). A reused blob that no longer matches is `integrity_failed`; one that is gone is `missing`; nothing is assumed verified.
3. The evidence listing, the finding detail, the export and the local MCP backend use it. As in the API, only a cited production id may name another review's capture, a preview id never does, and a cited id that is not admitted counts as missing, so the finding is not supported.
4. The cited rows are read at most six at a time.

## Not in this change

- Recording the reuse as its own rows. Reused captures keep belonging to the review that made them and follow its retention (STORE-006).
- Second-pass production captures that no finding cites are not listed for the reusing review.

## Impact

- **Code:** `packages/storage` (`reviewEvidence`, `reusableEvidence`, export), `packages/api` (evidence listing, finding detail), `apps/mcp` (local backend).
- **Formal:** none. The cache protocol (what is reused and when) does not change; only how a review's stored evidence is read back.
- **Requirements:** added STORE-010.
