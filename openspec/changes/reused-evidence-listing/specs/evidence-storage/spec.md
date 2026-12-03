# Spec Delta

## ADDED Requirements

### Requirement: Reused evidence is read with the review that reused it
ID STORE-010 (critical). A review's evidence listing, finding details and export SHALL include the production evidence of each execution it reused from another review of the same repository (STORE-006), found through the evidence its findings cite. Each such item SHALL carry the status its stored bytes support, checked as the review's own evidence is (STORE-002).

#### Scenario: Production reused from an earlier review
- **WHEN** review B reuses review A's production execution and B's findings cite it
- **THEN** B's evidence listing includes that execution's production evidence, verified, and B's findings are supported

#### Scenario: Reused blob tampered
- **WHEN** the stored bytes of reused production evidence no longer match their recorded hash
- **THEN** B's evidence listing reports it `integrity_failed` and B's findings resting on it are unsupported

#### Scenario: Evidence of another repository, or another review's preview
- **WHEN** a finding cites evidence stored for another repository, or preview evidence of another review
- **THEN** it is neither listed nor counted for the finding, which is unsupported
