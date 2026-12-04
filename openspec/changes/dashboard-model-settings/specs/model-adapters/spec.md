# Spec Delta

## ADDED Requirements

### Requirement: Model keys go only to model providers
ID MODEL-019. No model reference SHALL name a deployment secret as `apiKeySecret`, send a key over plain HTTP except to loopback, or put credentials in its endpoint. On a deployment it SHALL be an allowlist: only default key names and `MODEL_KEY_NAMES` resolve; the Cloudflare token goes only to its own account's Workers AI API and gateway, `DEEPSEEK_API_KEY` only to DeepSeek, other keys only to defaults or `MODEL_ENDPOINTS`. Config checks, provider build and model test apply it.

#### Scenario: A deployment secret as a model key
- **WHEN** a configuration names `GITHUB_APP_PRIVATE_KEY` (or any other deployment secret) as a model's `apiKeySecret`
- **THEN** it is refused at `models.<role>.apiKeySecret`, saying the secret belongs to the deployment, and no provider is built with it

#### Scenario: The Cloudflare token to another host
- **WHEN** a model uses `CLOUDFLARE_API_TOKEN` (named or by default) with an endpoint that is not Cloudflare's API
- **THEN** it is refused at `models.<role>.endpoint`

#### Scenario: Plain HTTP
- **WHEN** a model's endpoint is `http://` to a host other than localhost or 127.0.0.1
- **THEN** it is refused at `models.<role>.endpoint`; `http://127.0.0.1` is accepted for local runs

#### Scenario: Shared keys to an unlisted host
- **WHEN** on a deployment a model would send `MODEL_API_KEY` (or another listed key) to an endpoint that is not its provider's default and not in `MODEL_ENDPOINTS`, or `DEEPSEEK_API_KEY` anywhere but `api.deepseek.com`
- **THEN** it is refused at `models.<role>.endpoint`, telling the operator to add the endpoint to `MODEL_ENDPOINTS`, and no key is read

#### Scenario: The Cloudflare token to a foreign gateway or account
- **WHEN** on a deployment a model would send `CLOUDFLARE_API_TOKEN` to another account, to a gateway other than `models.gateway.id`, or to a provider other than `workers-ai` behind the gateway
- **THEN** it is refused at `models.<role>.endpoint`; the deployment's own Workers AI API and its configured gateway are accepted

#### Scenario: A key name the deployment does not list
- **WHEN** on a deployment a model names an `apiKeySecret` that is neither a default model key nor in `MODEL_KEY_NAMES`
- **THEN** it is refused at `models.<role>.apiKeySecret` and the provider's secret store does not resolve that name

#### Scenario: Saved or checked on a deployment
- **WHEN** a configuration the deployment's policy refuses is validated or saved through the API, checked on a pull request's webhook, or prepared for a review
- **THEN** it is refused at the field with the policy's message (a failing check on the commit; no review starts); once the operator lists the name or endpoint it is accepted

#### Scenario: A local run
- **WHEN** the CLI, the MCP server or the local dashboard reads keys from the user's own environment
- **THEN** any https endpoint is accepted, and plain HTTP only to localhost or 127.0.0.1
