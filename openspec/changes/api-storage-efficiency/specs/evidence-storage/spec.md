# Spec Delta

## ADDED Requirements

### Requirement: Evidence status without reading the bytes
ID STORE-008 (critical). Evidence uploaded to R2 SHALL carry its SHA-256, which R2 checks and keeps. Evidence statuses in listings and details SHALL come from object metadata: `missing` when absent, `verified` when the attested hash equals the recorded hash, `integrity_failed` otherwise; where no hash is attested the object SHALL be read and hashed. Serving content and exporting SHALL always read and verify the bytes (STORE-002).

#### Scenario: Finding with many screenshots
- **WHEN** a finding's evidence is listed and each object in R2 carries the hash it was uploaded with
- **THEN** each object is checked with one metadata request, no object body is downloaded, and every item is `verified`

#### Scenario: Object replaced in the bucket
- **WHEN** an object's bytes are replaced behind the deployment's back
- **THEN** its status is `integrity_failed`, its content is refused with 409 `evidence_integrity_failed`, and the finding is not presented as supported

### Requirement: Retention within platform limits
ID STORE-009. A retention run SHALL use one query per chunk of rows or hashes, as few object-store delete calls as the store allows, one transaction to mark rows and one audit record per repository, deleting blobs before marking rows. A Worker run SHALL bound its rows and repositories to stay well under the subrequests allowed per invocation and leave the rest for the next run.

#### Scenario: Large backlog
- **WHEN** many thousands of evidence items of many repositories expire at once
- **THEN** each nightly run removes as many as its bound allows with fewer than 1000 subrequests, and later runs remove the rest
