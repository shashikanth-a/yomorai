# Spec Delta

## ADDED Requirements

### Requirement: A provider that cannot answer never fails a review
ID MODEL-016. A model call refused for a documented transient reason, a rate limit or no code SHALL be tried again a bounded number of times with a wait, all within one deadline; other refusals SHALL not be. When the provider still cannot answer, intent, classification, visual description and intent link SHALL continue without the model, the differences decided by the rules and recorded as a gap with the adapter's short account of the error, never the provider's text.

#### Scenario: Capacity exceeded once
- **WHEN** Workers AI answers `3040: Capacity temporarily exceeded` and then succeeds
- **THEN** the call returns the answer after one wait

#### Scenario: One deadline per call
- **WHEN** an adapter call has a timeout (the call site profile's `timeoutMs`, else 120 s) and its attempts are slow or rate limited with a `Retry-After`
- **THEN** every attempt gets only what is left of that timeout, a wait the rest cannot fit is not made, and the call fails as `provider_unavailable` saying the next wait would pass its deadline

#### Scenario: The caller aborts during a wait
- **WHEN** the request's signal aborts while the adapter waits before another attempt
- **THEN** the wait ends at once and the call fails as `provider_unavailable` (`AbortError`); a structured call does not try it again nor hand it to the fallback

#### Scenario: A structured call has a time budget
- **WHEN** a structured call retries an unavailable model, repairs a cut-off reply or retries invalid output
- **THEN** its attempts with one model take at most the profile's `timeoutMs` × (1 + `retries`), each attempt's timeout capped by what is left, and none starts once it is spent; the fallback model gets a budget of its own

#### Scenario: A profile whose worst case cannot fit a step
- **WHEN** a configuration gives a call site `timeoutMs` × (1 + retries) that, with the fallback's, exceeds 10 minutes
- **THEN** it is refused at validation with a message at `models.profiles.<site>` (or `models.profiles.fallback`, or `models.maxRetries` when that is the cause) naming the worst case and the 10-minute bound

#### Scenario: The stage deadline
- **WHEN** a review step's model calls are still running 20 minutes into the step (5 minutes before its 25-minute timeout)
- **THEN** they stop as `provider_unavailable`, the differences they concern are decided by the rules with an evidence gap, and the step finishes; two worst-case calls in a row always fit before the deadline

#### Scenario: The provider stays unavailable during classification
- **WHEN** every classification call fails with `provider_unavailable` after its retries
- **THEN** the review finishes, the differences are decided without an assessment with rule `provider_unavailable`, the review is partial, and an evidence gap names the error code

#### Scenario: A refused input
- **WHEN** Workers AI answers `5021` (input too large)
- **THEN** the call is not tried again, and the error names code 5021 without the request text

#### Scenario: The linker unavailable for an informational difference
- **WHEN** the intent linker's provider cannot answer, and the only differences left for it are informational
- **THEN** the review finishes as not partial, the evidence gap names the error code, and a note says the request could not be made about differences that do not affect the verdict
