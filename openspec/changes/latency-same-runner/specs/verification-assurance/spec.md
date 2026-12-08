# Spec Delta

## ADDED Requirements

### Requirement: Latency regressions measured on the same runner
ID VERIFY-016. The nightly latency benchmark (VERIFY-009) SHALL first measure the last release on the same runner in the same job, and SHALL fail when the commit's total exceeds that release's total by more than 20%, or when that release's total was not measured. A result from another night SHALL NOT be the reference.

#### Scenario: A slower runner
- **WHEN** the nightly runner is 30% slower than the night before and the code is unchanged
- **THEN** the last release, measured first on that runner, is slower by the same amount, and the run passes

#### Scenario: A slower commit
- **WHEN** the commit's total is more than 20% above the last release's on the same runner
- **THEN** the nightly run fails, naming both totals and the release's commit

#### Scenario: No reference measurement
- **WHEN** the last release's benchmark records no total
- **THEN** the nightly run fails, saying the comparison was not made
