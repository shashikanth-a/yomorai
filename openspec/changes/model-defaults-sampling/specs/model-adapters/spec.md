# Spec Delta

## ADDED Requirements

### Requirement: Recommended sampling per model
ID MODEL-017. The model catalogue SHALL record per model the sampling fields its provider accepts, checked live and dated, and its default temperature, top-p and top-k with their source: the vendor's, unless a recorded measurement chose otherwise. Each sampling field of a call profile SHALL come from configuration, else the model's default, else temperature 0 and nothing. A field the model does not accept SHALL be a configuration error, never sent. Each call SHALL record its sampling.

#### Scenario: A model with a recommendation
- **WHEN** the vision call site uses `@cf/mistralai/mistral-small-3.1-24b-instruct` and its profile sets no sampling
- **THEN** the request carries temperature 0.15 (its model card's recommendation) and no `top_p` or `top_k`, and the call's I/O record names temperature 0.15

#### Scenario: Configuration overrides one field
- **WHEN** `models.profiles.visual` sets `temperature: 0, topP: 0.9, topK: 40` for that model
- **THEN** the request carries `temperature: 0`, `top_p: 0.9` and `top_k: 40`, and the I/O record names all three

#### Scenario: top_k for a model that does not take it
- **WHEN** `models.profiles.classify.topK` is set for `deepseek-flash`
- **THEN** configuration validation reports that the model is not documented to accept `top_k`, and an adapter given such a request refuses it with `invalid_config` before sending

#### Scenario: A model without a recommendation
- **WHEN** a call site uses a model the catalogue records no sampling for
- **THEN** the request carries temperature 0 and no `top_p` or `top_k`

#### Scenario: Sampling does not decide
- **WHEN** the same classification proposal arrives from a call at temperature 0 and from one at temperature 1.0
- **THEN** the gate decides the difference the same way; sampling changes only what the model proposes or describes

#### Scenario: Out of range
- **WHEN** a profile sets `topP: 0`, `topP: 1.5` or `topK: 0`
- **THEN** configuration validation fails
