# Spec Delta

## ADDED Requirements

### Requirement: Test candidates after the verdict
ID TESTGEN-005 (critical). Test candidates SHALL be generated, for the runs TESTGEN-001 allows, only after the verdict is published (LIFE-015); the check run and comment SHALL NOT wait for them or depend on them, and SHALL NOT be published again for them. The review SHALL end only once test generation has ended. A failure SHALL be recorded on the `generate_tests` stage, not retried, and SHALL NOT fail the review. A retried attempt SHALL store no candidate twice.

#### Scenario: The pull request does not wait for test candidates
- **WHEN** a review classifies its differences and test candidates take 40 s to generate
- **THEN** the check run is completed with its conclusion and the comment is posted before test generation starts, and the review ends after it

#### Scenario: Test generation fails
- **WHEN** the test generator fails after the verdict was published
- **THEN** the `generate_tests` stage is recorded as failed with the error, the review ends `succeeded` with the published conclusion, and nothing is published again

#### Scenario: A test step retried after its attempt died
- **WHEN** a test generation attempt stored its candidates and died before recording its result
- **THEN** the retried attempt stores no second candidate, and the stored report, not the comment, counts every stored candidate

#### Scenario: Performance holds the verdict back
- **WHEN** performance is still being measured when the other results are published as interim results
- **THEN** test candidates are generated only after the final publication carries the verdict
