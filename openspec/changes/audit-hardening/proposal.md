# Proposal: Harden the audit log and webhook intake

## Why

A security review of the audit log and the webhook intake found six problems:

- **Unauthenticated audit writes.** Every delivery to `/webhooks/github` that failed signature verification appended an audit record (LIFE-009 required it). Anyone on the internet could therefore append to the log. Every append contends for the log's single head row and retries when it loses, so a flood of forged deliveries also slowed or failed the legitimate appends: approvals, executions, publications.
- **Whole-log verification for anyone.** `GET /api/audit/verify` walks the whole log, every repository's records. Any signed-in GitHub user or any read-scoped API token could call it, as often as they liked.
- **Test-candidate decisions race.** A decision read the candidate, checked its state, appended the audit record and then wrote the new state. Two concurrent decisions could both pass the check: both were audited as successes and the last write won.
- **Changes and their records are not atomic.** Token creation and revocation, configuration saves, authentication-profile storage and the pre-capture setting wrote the change and then, separately, its audit record. A failure in between left an unaudited token, profile or setting.
- **Comment-edit deduplication.** The deduplication of checkbox deliveries was check-then-act, so two copies arriving together were both handled. Its `delivery:*` rows in `host_state` were never removed.
- **A comment claimed a mitigation that does not exist.** It said review lookups were timed so that existence did not show.

## What changes

- **AUDIT-004 (critical): rejected deliveries are not audited.** A delivery that fails verification writes nothing to the audit log or to any other storage. It is logged with the delivery id reduced to a short safe token, and counted per minute in each isolate. The first 20 of a minute are logged individually, then one line per hundred, and a summary of the minute comes when the next one begins. LIFE-009 is changed to say so: rejected, no state change, logged.
- **AUDIT-005: verification is for maintainers, and is reused.** `GET /api/audit/verify` answers only at the maintainer level on at least one repository the deployment serves. Everyone else gets 403.
  - That means a signed-in person whose live permission there reaches the repository's approver threshold, or an API token of that repository with the `approve` scope. Only such a person can create that token, and it is what `yomorai audit verify --remote` sends.
  - The deployment has no separate operator or administrator role, so this is the narrowest existing rule.
  - The result is stored in `host_state` and reused for ten minutes by every caller and isolate. The answer carries `checkedAt`.
- **AUDIT-006 (critical): a change and its record are one transaction.** The store's writes take an optional audit record and write it in the same transaction as the change: `putApiToken`, `revokeApiToken`, `putAuthProfile`, `saveConfig` and `putRepoSettings`.
  - Each statement of the change is conditional on the audit head having advanced to the new record. A writer that loses the race for the head changes nothing and retries, so the chain stays linear.
  - `decideTestCandidate(id, from, patch, audit)` applies a decision only while the candidate is still in state `from`, through a guard that is evaluated inside the transaction.
  - A decision that loses the race returns false and writes nothing. The API answers 409 and audits the refused attempt as `denied`.
  - A revocation is audited only by the call that revoked the token.
- **LIFE-020: comment-edit deliveries are claimed atomically and expire.** A checkbox delivery is claimed with an insert-if-absent before it is handled, so of concurrent copies exactly one is handled. A failure releases the claim, so a redelivery can still succeed. A claim left by an isolate that died is taken over after ten minutes. The scheduled run removes `delivery:*` records older than seven days, in bounded batches; GitHub offers redelivery for three.
- **Comment.** The review-lookup comment now says what happens: the row is read before the permission check, so timing can distinguish an unknown id from a hidden one, while the answers themselves are identical (404).

- **Review follow-ups.**
  - **AUDIT-007: refusals are audited within bounds.** A refused `/yomorai review`, button press or approval by someone below `write` wrote an `approval_denied` record per delivery, so anyone could grow the log on a public repository. Such refusals are now logged within a per-minute bound. A collaborator's refusal is audited once per person, pull request and head SHA.
  - **AUDIT-006.** Retention writes its records before it deletes anything. A configuration save is audited only by the save that inserted the version.
  - **AUDIT-005.** The maintainer check of a verification looks at no more than fifty repositories.
  - **LIFE-020.** Not-reviewed check records are pruned.
  - **LIFE-009.** Webhook signatures are verified before the schema check.

## Impact

- `packages/storage`: `appendAuditWith` (internal), audited variants of the writes above, `decideTestCandidate`, `claimState`, `deleteState`, `pruneState`.
- `packages/core`: the `MetadataStore` interface.
- `packages/api`: the routes above. `ApiHost.saveConfig` receives the audit record.
- `packages/engine`: `setPrecapture` writes the setting together with its record.
- `apps/worker`: webhook intake, the comment-edit claim, the scheduled prune.
- `packages/adapters-node`: the local server's `saveConfig`.
- `docs/security.md`.

Formal models: none changed. The audit chain is not modelled in `formal/` (the models cover approval, execution, budget, isolation, classification and cache). Neither review approval nor execution changes. The test-candidate decision is not part of the approval model, which concerns approvals of reviews.

Requirements: adds AUDIT-004, AUDIT-005, AUDIT-006, AUDIT-007 and LIFE-020; changes LIFE-009 and AUDIT-001.

AUDIT-007 changes what is audited, not what is approved: the approval model (`formal/approval`) does not model the audit log and is unchanged.
