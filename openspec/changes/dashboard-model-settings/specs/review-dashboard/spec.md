# Spec Delta

## ADDED Requirements

### Requirement: Models in effect and the model catalogue
ID DASH-013. The dashboard SHALL show, per role (reasoning, visual, linker, judge), the model a review would use and its source: configured, plan default, derived from the reasoning model, or none. It SHALL offer the documented models with their capabilities and price where known, or a custom model with its price. Enabling a role SHALL NOT set an output limit; profiles SHALL offer only documented efforts. The data SHALL reach the dashboard through the API as a typed response.

#### Scenario: Plan defaults shown
- **WHEN** a deployment runs with plan `paid` and the repository configures no models
- **THEN** each role shows the paid plan's model with a "plan default" badge, and nothing says the review runs on deterministic rules alone

#### Scenario: Catalogue model chosen
- **WHEN** a maintainer chooses a documented model for the reasoning role and saves
- **THEN** the configuration holds that provider and model and no output limit for the role

#### Scenario: Custom model without a price
- **WHEN** a maintainer enters a custom model that the price table does not have
- **THEN** the form warns that it would be refused until a price is given, and prices entered are saved under `budgets.prices`

### Requirement: Test a model from the dashboard
ID DASH-014. A maintainer SHALL be able to send one tiny request to a chosen model with the deployment's own keys and see whether it answered, its latency and a stable error code. It SHALL be closed to API tokens, limited to 6 a minute per repository, priced, reserved against the repository and installation budgets before the call and recorded in the spend ledger. The answer SHALL carry no key, secret or provider error text. Its provider SHALL be built as a review builds it.

#### Scenario: A model answers
- **WHEN** a maintainer tests a priced model whose provider answers
- **THEN** the answer is `ok` with the latency, and one ledger entry with stage `model_test` records the call

#### Scenario: A model fails
- **WHEN** the provider is unavailable, the key is not set or the model has no price
- **THEN** the answer is not `ok` and carries the error code (`model_unavailable`, `invalid_config`, `unpriced_operation`) and no key

#### Scenario: The test takes the review's route
- **WHEN** a Workers AI model is tested on a deployment with the `AI` binding
- **THEN** the call goes over REST when `CLOUDFLARE_API_TOKEN` is set and through the binding when it is not, exactly as a review's call would, and a key MODEL-019 refuses is never replaced by a binding call

#### Scenario: Too many tests
- **WHEN** a seventh test of the repository is asked for within a minute
- **THEN** the API answers 429 `rate_limited` and no call is made
