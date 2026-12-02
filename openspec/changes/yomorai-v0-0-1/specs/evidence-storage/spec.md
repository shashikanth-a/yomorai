# Spec Delta

## Purpose

Persists reviews, executions and evidence in customer-controlled storage with provenance, tamper-evident integrity and configurable retention.

## ADDED Requirements

### Requirement: Customer-controlled persistence
ID STORE-001. Structured metadata SHALL be stored in the customer's database (D1 on Cloudflare, SQLite for local CLI) and binary evidence in the customer's object store (R2 on Cloudflare, local filesystem for CLI) behind storage interfaces; no data SHALL be sent to Yomorai-operated systems.

#### Scenario: Local CLI review
- **WHEN** a review runs via the CLI without remote configuration
- **THEN** metadata is written to a local SQLite file and evidence to a local directory

### Requirement: Content-addressed integrity
ID STORE-002 (critical). Each evidence object SHALL be stored under its SHA-256 content hash, and every finding SHALL reference evidence by hash; when evidence content is read for display, reporting or export, its hash SHALL be verified, and mismatches SHALL mark dependent findings `evidence_integrity_failed`. Statuses in evidence listings MAY come from the hash the object store attests (STORE-008).

#### Scenario: Tampered screenshot
- **WHEN** a stored screenshot's bytes no longer match its hash
- **THEN** the evidence viewer shows an integrity failure and the finding is not presented as supported

### Requirement: Evidence immutability within a review
ID STORE-003 (critical). Evidence for a review SHALL be write-once: once recorded, an evidence item SHALL NOT be replaced or modified; a retried stage SHALL write new items under a new attempt number.

#### Scenario: Retry writes new attempt
- **WHEN** a capture stage is retried
- **THEN** the earlier attempt's evidence is retained and the new evidence is recorded under attempt 2

### Requirement: Retention policies
ID STORE-004. Repositories SHALL configure retention periods per evidence class (screenshots, DOM, performance, model I/O, audit logs); expired evidence SHALL be deleted by a scheduled job, findings SHALL show `evidence_expired`, and audit logs SHALL have a minimum retention of 90 days.

#### Scenario: Screenshots expire
- **WHEN** screenshots pass their 30-day retention
- **THEN** they are deleted and the evidence viewer shows `evidence_expired` with the expiry date

### Requirement: Evidence export
ID STORE-005. A review's metadata, findings and evidence SHALL be exportable as a single archive with a manifest of hashes, from the dashboard, CLI and MCP.

#### Scenario: Export verification
- **WHEN** a user exports a review and recomputes the hashes in the manifest
- **THEN** every hash matches its file
