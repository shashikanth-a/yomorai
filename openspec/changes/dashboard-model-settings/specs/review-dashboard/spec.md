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
ID DASH-014. A maintainer SHALL be able to send one tiny request to a model with the deployment's keys and see if it answered, its latency and a stable error code. Closed to API tokens; limited a minute to 6 per repository, 10 per person, 20 per installation; reserved, priced and recorded; a reservation SHALL be released if settling fails. A sent price only fills an unpriced model. No call to a non-public address unless a loopback-bound local run. No key or provider text in the answer.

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

#### Scenario: Limits per person and installation
- **WHEN** one person asks for an eleventh test within a minute across repositories, or an installation for a twenty-first
- **THEN** the API answers 429 `rate_limited` naming the limit, and no call is made

#### Scenario: A private endpoint
- **WHEN** a test's endpoint is, or resolves to, a loopback, private, shared, link-local or unique-local address
- **THEN** it is refused at `model.endpoint` with no call, unless the host is a local run listening only on loopback (or told to allow it)

#### Scenario: A price sent with the test
- **WHEN** the request carries a price for a model the price table prices
- **THEN** the table's price is charged; for an unpriced model the request's price is used and its ledger entry's price table version ends in `+test-request-price`

#### Scenario: Settlement fails
- **WHEN** writing the ledger entry or settling the reservation fails after the call
- **THEN** the reservation is released (at the entry's cost if it was written, else at 0) and the answer is `internal`

#### Scenario: The dashboard reads the answer through its schema
- **WHEN** the test's response is not a `ModelTestResponse`
- **THEN** the dashboard shows that it cannot read the answer, never a result
