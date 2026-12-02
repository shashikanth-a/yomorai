# Spec Delta

## ADDED Requirements

### Requirement: Unauthenticated deliveries leave no audit record
ID AUDIT-004 (critical). A webhook delivery that fails signature verification SHALL NOT append to the audit log or write any other stored state. It SHALL be logged without its body or signature, with the delivery id reduced to at most 64 letters, digits and hyphens, and counted per minute; individual log lines SHALL be bounded per minute, with a summary of each minute's count.

#### Scenario: Flood of forged deliveries
- **WHEN** 450 deliveries with invalid signatures arrive within one minute
- **THEN** each is answered 401, the audit log and every table are unchanged, at most 24 individual lines are logged, the next minute logs a summary of 450, and a correctly signed delivery is handled at once

### Requirement: Verifying the whole log
ID AUDIT-005. `GET /api/audit/verify` SHALL be answered only at the maintainer level on at least one repository the deployment serves: a signed-in person whose live permission reaches the approver threshold there (at most fifty repositories checked), or an API token of that repository with the `approve` scope; anyone else SHALL get 403 without the log being read. A verification result SHALL be reused for ten minutes by every caller, and the answer SHALL state when the log was walked.

#### Scenario: Reader asks to verify
- **WHEN** a person with read or write permission, or an API token with only the `read` and `review` scopes, calls `GET /api/audit/verify`
- **THEN** the answer is 403 and the log is not walked

#### Scenario: A reader of many repositories
- **WHEN** a person who can read 200 repositories, and maintains none, calls `GET /api/audit/verify`
- **THEN** their permission is read on at most fifty of them, six at a time, and the answer is 403

#### Scenario: Repeated verification
- **WHEN** a maintainer verifies the log and another maintainer verifies it nine minutes later
- **THEN** the second answer is the first result with its `checkedAt`, and only a request after ten minutes walks the log again

### Requirement: A change and its audit record are one transaction
ID AUDIT-006 (critical). A change that is audited when it succeeds (an API token created or revoked, a configuration saved, an authentication profile secret stored, the pre-capture setting changed, a test candidate decided) SHALL be written in the same transaction as its audit record. A test-candidate decision SHALL apply only if the candidate is still in the state it was decided from. Expired evidence SHALL be recorded before its blobs are deleted or its rows marked.

#### Scenario: Audit log unavailable
- **WHEN** a maintainer creates an API token while the audit log refuses appends
- **THEN** the request fails and no token exists

#### Scenario: Retention run interrupted
- **WHEN** the retention run fails after writing its `evidence_expired` records, before or after deleting the blobs
- **THEN** no evidence is gone or marked expired without its record, and the next run completes the expiry

#### Scenario: The same configuration saved twice at once
- **WHEN** two saves of one configuration version with the same content run together
- **THEN** the version is stored once with one `config_changed` record

#### Scenario: Two decisions at once
- **WHEN** two maintainers approve and reject the same proposed candidate at the same moment
- **THEN** one decision is stored with one success record, and the other request is answered 409 and audited as denied

### Requirement: Refusals audited within bounds
ID AUDIT-007. A refused approval, or a refused request from GitHub for a review, by a person whose live repository permission is below `write` SHALL NOT be audited; it SHALL be logged with individual lines bounded per minute and a summary of each minute's count. A refusal of a person with `write` or more SHALL be audited at most once per person, pull request and head SHA.

#### Scenario: Refusals of people outside the repository
- **WHEN** 200 people without write permission comment `/yomorai review` or `/yomorai approve` on a pull request within one minute
- **THEN** each is refused, no audit record is written, at most 22 refusals are logged individually, and the next minute logs a summary of 200

#### Scenario: A collaborator refused repeatedly
- **WHEN** a person with write permission, below the approver threshold, is refused five times for one head SHA
- **THEN** one `approval_denied` record is written, and a refusal for the pull request's next head writes one more
