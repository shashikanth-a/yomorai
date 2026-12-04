# Tasks

## 1. Schemas and API

- [x] 1.1 `ModelSettingsResponse`, `ModelTestRequest`, `ModelTestResponse` in `@yomorai/schemas/light`; `ErrorCode` `rate_limited` (DASH-013, DASH-014).
- [x] 1.2 `GET /api/repos/:owner/:repo/models`: effective models per role with their source, resolved call profiles, the catalogue (DASH-013).
- [x] 1.3 `POST /api/repos/:owner/:repo/models/test`: maintainers only, rate-limited, priced, reserved and recorded in the spend ledger, never echoing keys (DASH-014).
- [x] 1.4 `ApiHost.modelPlan` and `ApiHost.modelCalls` in the Worker and the local server.

- [x] 1.5 `modelKeyIssue`: configuration validation, `providerForRole` and the model test share one rule; the deployment-secret list is tested against the Worker's secrets (MODEL-019).
- [x] 1.6 docs/configuration.md and docs/security/threat-model.md (MODEL-019).

## 2. Dashboard

- [x] 2.1 Models section loaded on demand: effective model and badge per role, catalogue or custom model with prices, fallback, advanced per-call profiles, Test button (DASH-013, DASH-014).
- [x] 2.2 Enabling a role writes no output limit (DASH-013).

## 3. Tests

- [x] 3.1 API contract tests (DASH-013, DASH-014).
- [x] 3.3 Every exfiltration path refused with its message, in configuration, provider and test; the dashboard shows the message at the field (MODEL-019).
- [x] 3.2 Dashboard tests: plan defaults shown, catalogue choice saved, custom model price warning and prices saved, profiles saved, test success and failure, no key in responses (DASH-013, DASH-014).

## 4. Hardening

- [x] 4.1 A review on the deployment redacts the value of every model key its configuration names, custom `apiKeySecret` names for every role, fallback and the judge included, in its redactor and in the isolate's loggers and stores (MODEL-004).
- [x] 4.2 One provider resolution for a review and the model test (`deploymentModelProvider`): REST with the role's key, the Workers AI binding only when that cannot be built, never past a MODEL-019 refusal (DASH-014, MODEL-019).
- [x] 4.3 Call profiles checked against the plan's default models on a deployment with a plan: API validate and save, the webhook's configuration check and review preparation (MODEL-014, MODEL-015).
- [x] 4.4 Tests for 4.1 to 4.3 (MODEL-004, DASH-014, MODEL-015); docs/models.md (MODEL-015).
