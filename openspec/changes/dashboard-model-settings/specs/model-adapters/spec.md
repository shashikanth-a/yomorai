# Spec Delta

## ADDED Requirements

### Requirement: Model keys go only to model providers
ID MODEL-019. A model reference (each role, each fallback, the judge) SHALL NOT name a deployment secret that is not a model key as its `apiKeySecret`; SHALL NOT send `CLOUDFLARE_API_TOKEN` to any host but Cloudflare's API; and SHALL NOT use a plain-HTTP endpoint other than localhost or 127.0.0.1, or one carrying credentials. One rule SHALL be applied by configuration validation, where a provider reads its key, and by the model test, with a message naming the field to correct.

#### Scenario: A deployment secret as a model key
- **WHEN** a configuration names `GITHUB_APP_PRIVATE_KEY` (or any other deployment secret) as a model's `apiKeySecret`
- **THEN** it is refused at `models.<role>.apiKeySecret`, saying the secret belongs to the deployment, and no provider is built with it

#### Scenario: The Cloudflare token to another host
- **WHEN** a model uses `CLOUDFLARE_API_TOKEN` (named or by default) with an endpoint that is not Cloudflare's API
- **THEN** it is refused at `models.<role>.endpoint`

#### Scenario: Plain HTTP
- **WHEN** a model's endpoint is `http://` to a host other than localhost or 127.0.0.1
- **THEN** it is refused at `models.<role>.endpoint`; `http://127.0.0.1` is accepted for local runs
