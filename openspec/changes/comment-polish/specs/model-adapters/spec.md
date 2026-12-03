# Spec Delta

## ADDED Requirements

### Requirement: A provider that cannot answer never fails a review
ID MODEL-016. A model call refused for a documented transient reason (out of capacity, timeout, aborted) or without a code SHALL be tried again a bounded number of times with a wait; other refusals SHALL not be. When the provider still cannot answer, intent, classification, visual description and intent link SHALL continue without the model, the differences decided by the rules and recorded as a gap with the adapter's short account of the error, never the provider's text.

#### Scenario: Capacity exceeded once
- **WHEN** Workers AI answers `3040: Capacity temporarily exceeded` and then succeeds
- **THEN** the call returns the answer after one wait

#### Scenario: The provider stays unavailable during classification
- **WHEN** every classification call fails with `provider_unavailable` after its retries
- **THEN** the review finishes, the differences are decided without an assessment with rule `provider_unavailable`, the review is partial, and an evidence gap names the error code

#### Scenario: A refused input
- **WHEN** Workers AI answers `5021` (input too large)
- **THEN** the call is not tried again, and the error names code 5021 without the request text

#### Scenario: The linker unavailable for an informational difference
- **WHEN** the intent linker's provider cannot answer, and the only differences left for it are informational
- **THEN** the review finishes as not partial, the evidence gap names the error code, and a note says the request could not be made about differences that do not affect the verdict
