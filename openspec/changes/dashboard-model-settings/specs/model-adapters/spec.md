# Spec Delta

## ADDED Requirements

### Requirement: Model keys go only to model providers
ID MODEL-019. No model reference SHALL name a deployment secret as `apiKeySecret`, send a key over plain HTTP except to loopback, or put credentials in its endpoint. On a deployment it SHALL be an allowlist: only default key names and `MODEL_KEY_NAMES` resolve; the Cloudflare token goes only to its own account's Workers AI API and configured gateway, `DEEPSEEK_API_KEY` only to DeepSeek, other keys only to defaults or `MODEL_ENDPOINTS`. Validation, provider build and model test apply it.

#### Scenario: A deployment secret as a model key
- **WHEN** a configuration names `GITHUB_APP_PRIVATE_KEY` (or any other deployment secret) as a model's `apiKeySecret`
- **THEN** it is refused at `models.<role>.apiKeySecret`, saying the secret belongs to the deployment, and no provider is built with it

#### Scenario: The Cloudflare token to another host
- **WHEN** a model uses `CLOUDFLARE_API_TOKEN` (named or by default) with an endpoint that is not Cloudflare's API
- **THEN** it is refused at `models.<role>.endpoint`

#### Scenario: Plain HTTP
- **WHEN** a model's endpoint is `http://` to a host other than localhost or 127.0.0.1
- **THEN** it is refused at `models.<role>.endpoint`; `http://127.0.0.1` is accepted for local runs
