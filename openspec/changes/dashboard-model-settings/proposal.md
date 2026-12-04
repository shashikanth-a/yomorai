# Proposal: Model settings that show what runs, and a way to test a model

## Why

The dashboard's model settings did not match what a deployment does:

- On a deployment with a plan (`YOMORAI_PLAN`), a repository that configures no models runs the plan's default models (MODEL-015), but the form said "Not configured … deterministic rules alone". It never showed the models in effect.
- Turning a role on wrote `maxOutputTokens: 2000`, which overrides the measured per-call limits (the visual call needs up to 3,776 tokens).
- The linker (CLASS-020), the judge (VERIFY-012) and fallback models (MODEL-011) could not be set, nor the per-call profiles (MODEL-014).
- A model outside the built-in price table is refused (`unpriced_operation`, BUDGET-007) unless `budgets.prices` has it, and nothing in the form said so or let a price be entered.
- A model reference's `apiKeySecret` and `endpoint` come from the repository's configuration, and nothing stopped a configuration from naming a deployment secret (the GitHub App's private key, the session secret) as a model key, sending `CLOUDFLARE_API_TOKEN` to another host, or sending a key over plain HTTP. A maintainer of one repository could have a review send the deployment's secrets to a host of their choosing.
- A model could be tried only with `yomorai doctor`, locally with local keys, or by an operator through `POST /healthz/models`.

## What changes

- **Effective models and the catalogue (DASH-013).** `GET /api/repos/:owner/:repo/models` answers, for the reasoning, visual, linker and judge roles, the model in effect and where it comes from (`configured`, `plan_default`, `derived` from the reasoning model, or `none`), its fallback, whether it has a price, and each call site's resolved profile; and the catalogue of documented models (family, image input, structured-output modes, reasoning efforts, recommended sampling and price where known, paid-only, unverified). Read-only, readable by anyone who may read the settings; typed by `ModelSettingsResponse` in `@yomorai/schemas/light`.
- **Model test (DASH-014).** `POST /api/repos/:owner/:repo/models/test` sends one tiny JSON request (with a 1-pixel image for the visual role) to the chosen provider and model with the deployment's own keys, and answers whether it replied, the latency and a stable error code. Maintainers only, never API tokens; at most 6 tests a minute per repository, 10 per person and 20 per installation (429 `rate_limited`); never to a private, loopback or link-local address except from a local run listening on loopback; a price sent with the test only fills in a model the table does not price; the call is priced from the repository's price table, reserved against the repository and installation budgets before it is made and recorded in the spend ledger (stage `model_test`) like any model call. The answer never carries a key or a provider's error text.
- **Model keys go only to model providers (MODEL-019).** One rule (`modelKeyIssue`, `packages/schemas/src/model-keys.ts`) refuses a deployment secret that is not a model key as `apiKeySecret` (the list is kept equal to the Worker's secrets by a test), `CLOUDFLARE_API_TOKEN` sent anywhere but `api.cloudflare.com` and `gateway.ai.cloudflare.com`, and a plain-HTTP endpoint other than localhost and 127.0.0.1, for every role, fallback and the judge. Configuration validation applies it (so saving refuses it, with the message at the field), `providerForRole` applies it again where the key is read, and so does the model test. On a deployment, whose keys serve every repository it reviews, it is also an allowlist: only default key names and `MODEL_KEY_NAMES` resolve, the Cloudflare token goes only to the deployment's own account (Workers AI API and the configured gateway's `workers-ai` route), `DEEPSEEK_API_KEY` only to DeepSeek, and other keys only to their provider's default or an endpoint in `MODEL_ENDPOINTS`.
- **Dashboard.** The models section, loaded on demand, shows each role's model in effect with a "plan default" or "configured" badge; a role is chosen from the catalogue (price, image support, reasoning levels shown) or as a custom model (provider, model id, endpoint, key secret name, and prices written to `budgets.prices`, with a warning when a model has no price); a fallback; per call site an "Advanced" group (effort limited to the documented values, sampling fields the configuration accepts, output limit with the default as placeholder, timeout, structured output, retries); and a Test button per role. Enabling a role no longer writes an output limit. Saving goes through the existing save and validation path.

## Hardening (same release)

- **Custom-named model keys are redacted (MODEL-004).** On the deployment the redactor knew only the default key names (`MODEL_API_KEY`, `DEEPSEEK_API_KEY`, `CLOUDFLARE_API_TOKEN`); a key under a name the repository chose was read but not redacted. A review now adds the value of every model key its configuration names to its redactor and to the isolate's loggers and stores, as local reviews already did.
- **The model test takes the review's route (DASH-014).** The test and a review build a provider with one function, `deploymentModelProvider`.
- **Profiles against the plan's defaults (MODEL-015).** Configuration validation knows no plan, so a profile for a call site whose model comes from the plan (`effort: high` for the Free plan's `qwen3.8-27b`) was refused only when a review called the model. On a deployment with a plan the API's validate and save, the webhook's configuration check and review preparation now check profiles against the model in effect.

## Impact

- API: two routes; `ApiHost` gains optional `modelPlan` and `modelCalls` (the Worker and the local server implement them).
- Schemas: `ModelSettingsResponse`, `ModelTestRequest`, `ModelTestResponse` (light); `ErrorCode` gains `rate_limited` (HTTP 429).
- Budget: no change to the protocol. A test is one more operation reserved before it starts and settled with exactly its ledger entry (BUDGET-002, BUDGET-006), so `formal/` is unchanged.
- Configuration: a configuration that sends a key where MODEL-019 refuses is now invalid; such a configuration stored before this change stops reviews with `invalid_config` until it is corrected.
- Requirements: adds DASH-013, DASH-014 and MODEL-019.
