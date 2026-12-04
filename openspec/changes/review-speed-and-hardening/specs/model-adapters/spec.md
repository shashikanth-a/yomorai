# Spec Delta

## ADDED Requirements

### Requirement: Bounded parallel model calls
ID MODEL-007. Independent model calls of a review (classification batches, the visual description, intent inference alongside deployment discovery) SHALL run concurrently up to a configurable bound per role (default 3), each with its own budget reservation (BUDGET-002) and model I/O record; results SHALL be identical to sequential execution apart from timing.

#### Scenario: Seven classification batches
- **WHEN** a review produces 7 classification batches and the bound is 3
- **THEN** at most 3 batch calls are in flight at once and every batch is recorded and reserved separately

#### Scenario: Intent while the deployments are polled
- **WHEN** a Cloudflare review's preview deployment is not ready at the first probe
- **THEN** the intent model call is already running in a step of its own, and scenario planning starts once both it and deployment discovery are done

#### Scenario: Linking while classification runs
- **WHEN** one classification batch has answered for every difference of a scenario and another batch is still running
- **THEN** that scenario's linker call starts, and the findings are the same as when every batch answers at once

#### Scenario: Linking under a tight budget
- **WHEN** a scenario is ready to link while a classification batch has not yet reserved its call, and the budget left covers that batch but not both calls
- **THEN** the linker call reserves only after every batch has reserved, the batch is made, and the linker call is refused and recorded as an evidence gap, whichever model answers first

#### Scenario: Classification unavailable after early linking
- **WHEN** a scenario was linked on one batch's answer and another batch then finds the model unavailable, so that no classification counts and a difference of that scenario the call was not about becomes open
- **THEN** no second linker call is made for that scenario: its one call's answer is used again, and the difference it was not about is recorded as an evidence gap

### Requirement: Screenshots redacted before vision calls
ID MODEL-008 (critical). Before any image is sent to a model, regions covered by configured masks and secret selectors, and regions of text nodes in which the redactor finds a secret or configured sensitive pattern, SHALL be filled with an opaque colour in the image itself; an image whose sensitive regions cannot be determined SHALL NOT be sent, and the call SHALL be skipped with reason `image_not_redactable`.

#### Scenario: Token rendered on the page
- **WHEN** a crop sent for visual description contains an element whose text matches a configured secret pattern
- **THEN** the pixels of that element are filled before the call and the model never receives them

### Requirement: Refusal and truncation handling
ID MODEL-009. A model reply cut off by the output limit SHALL never be parsed as a result: it SHALL be repaired once with a larger output limit or a smaller batch, after which the affected observations SHALL be `inconclusive`. A refusal or content-filter reply SHALL be recorded with its own outcome `model_refused` and SHALL NOT be parsed either.

#### Scenario: Truncated reply
- **WHEN** a classification reply ends because it reached the output token limit
- **THEN** the batch is retried once with a doubled limit or split in two, and the first reply is recorded as `truncated`

#### Scenario: Reasoning used the whole limit
- **WHEN** a reasoning model's reply reaches the output token limit before any answer text, its reasoning in a separate field and no content
- **THEN** the reply is recorded as `truncated` with empty text, never parsed from its reasoning, and repaired once with a doubled limit like any cut-off reply

### Requirement: Repair retry includes the previous reply
ID MODEL-010. A retry after invalid structured output SHALL include the model's previous reply and the validation errors, within the retry bound of MODEL-003.

#### Scenario: Missing field
- **WHEN** a reply lacks a required field
- **THEN** the retry request contains that reply as the assistant turn and the validation error, and the I/O records show both calls

### Requirement: Recorded fallback model
ID MODEL-011. A per-role fallback model MAY be configured; it SHALL be used only after the primary model is unavailable or exhausts its retries, and every finding, intent record and model I/O record produced by it SHALL name the fallback model (MODEL-002: no silent substitution).

#### Scenario: Primary unavailable
- **WHEN** the primary reasoning model returns 503 for every attempt and a fallback is configured
- **THEN** the fallback answers, and the findings' assessments name the fallback model

### Requirement: Skip model calls the gate decides
ID MODEL-012. Observations whose classification the gate fixes regardless of any proposal (incomplete evidence, a recorded environmental cause, a baseline mismatch, and deterministic failures for which no intent item names the observation's category and route) SHALL NOT be sent to the classification model; their findings SHALL record `no_assessment_needed`.

#### Scenario: Masked carousel
- **WHEN** an observation has environmental cause `masked_dynamic`
- **THEN** it is not part of any classification request and its finding is decided by the gate alone

### Requirement: Gateway response caching
ID MODEL-013. On the Cloudflare deployment, model requests routed through the AI gateway SHALL opt into response caching for byte-identical requests with a configurable time-to-live (default 1 hour, never below the gateway minimum), and a cached response SHALL be recorded as cached in the model I/O record; requests whose retention policy is `none` SHALL skip the cache.

#### Scenario: Re-review of an identical batch
- **WHEN** a superseding review sends a classification request identical to one sent 10 minutes earlier
- **THEN** the gateway answers from cache and the I/O record marks the response as cached

#### Scenario: Still truncated after the repair
- **WHEN** the repaired request with the larger limit is also cut off by the output limit
- **THEN** no proposal is parsed from it and the batch's observations are decided as `inconclusive` with reason `model_output_truncated`

### Requirement: Per-call model profiles
ID MODEL-014. Every model call site (intent, vision, classification, drafting, judging, repair, fallback) SHALL use an explicit configurable profile: model id, reasoning effort or thinking budget (none where unsupported), output token limit, sampling (MODEL-017), timeout, retries and structured-output mode. Defaults SHALL favour speed: the lowest effort passing the evaluation thresholds, output limits near 1.5 × measured p95, per model where they differ. Each call SHALL record its profile.

#### Scenario: Profile recorded
- **WHEN** a classification batch is sent with the default profile
- **THEN** its model I/O record names the model, the effort, the output limit, the sampling (temperature, and top-p and top-k when sent) and the structured-output mode that were used

#### Scenario: A model with its own measured limit
- **WHEN** the intent call site uses `@cf/qwen/qwen3.8-27b`, whose measured intent replies are longer than the default model's, and the profile sets no output limit
- **THEN** the request carries the limit measured for that model at that call site, not the default model's

#### Scenario: Unsupported setting
- **WHEN** a profile sets a reasoning effort for a model whose page documents no reasoning control
- **THEN** `doctor` and review start report the profile as invalid instead of sending the parameter silently

### Requirement: Default Workers AI models per plan
ID MODEL-015. The Cloudflare deployment SHALL ship default model profiles per account plan, configurable per repository, using a model id only after its needed capabilities are confirmed in provider documentation and recorded with the date. Defaults SHALL be confirmed or replaced by the bake-off (VERIFY-015). An unavailable configured model SHALL fail `doctor` and review start, never be substituted silently. Profiles SHALL be checked against the plan's defaults in effect.

#### Scenario: Paid plan defaults
- **WHEN** an installation on a paid plan has not configured models
- **THEN** the paid-plan profile's models are used for vision, intent and classification, and judging, and each call records the model id

#### Scenario: One describer on both plans
- **WHEN** an installation on either plan has not configured models
- **THEN** visual differences are described by `@cf/mistralai/mistral-small-3.1-24b-instruct`, which is on the Workers AI free tier, accepts images and `json_schema`, has no reasoning control and has a recorded price

#### Scenario: A profile the plan's default does not document
- **WHEN** a repository on the Free plan configures no reasoning model and sets `models.profiles.classify.effort: high`, which the plan's `qwen3.8-27b` does not document
- **THEN** validating or saving the configuration in the dashboard is refused at `models.profiles.classify.effort`, naming the plan's model and its accepted efforts; a configuration on the default branch is reported on the pull request's check and no review runs

#### Scenario: Judge family validated
- **WHEN** a repository configures a judge of the same model family as its classifier
- **THEN** configuration validation fails; a judge of the vision describer's family is accepted with a warning
