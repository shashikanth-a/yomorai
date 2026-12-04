# Providers

What Yomorai uses from each external provider, what was verified and when,
and what has not been verified. The primary-source research, with URLs and
the date each fact was checked, is in [research/providers.md](research/providers.md)
(all checked on 2026-11-30). Model identifiers, limits and prices are
configuration; nothing in the code assumes a model exists.

## Browsers

| Host | Provider | Notes |
|---|---|---|
| CLI, MCP server, GitHub Action local mode | Playwright's Chromium on the machine | Exercised by every end-to-end test (`verification/e2e/`) |
| Cloudflare deployment | Browser Run (formerly Browser Rendering) through `@cloudflare/playwright` and the `BROWSER` binding | Run in every review on a Workers Paid deployment, in the operator self-test (2026-12-01) and on a live pull request of a real repository (release 0.0.4); see [Status](status.md#verified-on-cloudflare). No test runs it: the adapter (`packages/adapters-cloudflare/src/browser.ts`) is type-checked in CI |

Every execution gets a fresh browser context with service workers blocked,
fixed locale (`en-US`) and time zone (UTC), reduced motion, and the production
guard installed before the first navigation. The guard is verified with a
probe request whose blocking must be observed; otherwise the execution aborts.

Facts from the research that matter here:

- Workers Paid defaults: 200 concurrent browsers per account, 3 new browsers
  per second; the Free plan allows 10 browser-minutes a day.
- Price: 10 browser-hours a month included, then $0.09 per hour; 10
  concurrent browsers included, then $2.00 each (monthly average of daily
  peaks). Concurrency, not time, is the binding cost.
- **Unconfirmed:** whether `serviceWorkers: 'block'` works under Browser Run
  (the upstream test is excluded there), and parts of `routeWebSocket`. If a
  provider cannot intercept WebSockets, production cannot be guarded and the
  execution fails with `production_guard_failed` rather than continuing.
- Human-in-the-loop live view exists in Browser Run, but this release does not
  use it: human-assisted sign-in is not available on the deployment.

## Lighthouse — a separate provider

Lighthouse needs Node and its own Chrome; it cannot run inside a Worker
isolate. It therefore runs in the performance runner (`apps/perf-runner`),
separate from the scenario browser: in-process for the CLI, as a Cloudflare
Container (or any host you point `PERF_RUNNER_URL` at) for the deployment.
Every measurement names its provider, the Lighthouse version and a settings
key; measurements with different keys are never compared.

- Version pinned by the lockfile (Lighthouse 13.x; 13.6.0 was current on
  2026-11-30). Node 22.19 or later.
- Runs locally in `verification/e2e/perf.e2e.test.ts`. The container was
  deployed on Cloudflare on 2026-12-01, but no review on a deployment is
  recorded as measuring performance through it and the `PerfRunner` Durable
  Object: not verified.
- Lighthouse against Browser Run over CDP: no evidence that it works; the
  option exists behind `CDP_PROVIDER_ENABLED = false` and a conformance check,
  and is off.

## Models

Models are optional. Without them, findings rest on deterministic analysis and
anything the gate cannot decide alone is `inconclusive`. Which models to use,
with complete configuration examples for each provider, is in
[Choosing models](models.md). Two roles:

| Role | Does | Typical provider |
|---|---|---|
| `visual` | Describes visual differences from screenshots. Its output has no verdict field. | Workers AI: `@cf/mistralai/mistral-small-3.1-24b-instruct` (default on both plans) |
| `reasoning` | Adds intent items and proposes classifications, which the gate checks | Workers AI: `@cf/zai-org/glm-5.3` (Workers Paid default) or `@cf/qwen/qwen3.8-27b` (Free default); or DeepSeek (`deepseek-flash` or `deepseek-v4-pro`) |

All three providers are reached through one OpenAI-compatible
chat-completions adapter (`packages/ai/src/adapters.ts`) using plain `fetch`:

| `provider` | Endpoint | Key |
|---|---|---|
| `workers-ai` | `https://api.cloudflare.com/client/v4/accounts/<CLOUDFLARE_ACCOUNT_ID>/ai/v1` (REST), or the Worker's `AI` binding when no token is set | `CLOUDFLARE_API_TOKEN` |
| `deepseek` | `https://api.deepseek.com` unless `endpoint` is set | `DEEPSEEK_API_KEY` |
| `openai-compatible` | `endpoint` (required) — any server speaking the chat-completions protocol, including a self-hosted Gemma | `MODEL_API_KEY` |

`apiKeySecret` names a different variable or secret for the key.
`yomorai doctor` lists the provider's `/models`, sends a JSON request, and for
`visual` a one-pixel image; a model that is missing or cannot do what its role
needs is a failure, and nothing is substituted.

**Verified live: Workers AI through the binding only.** On a Workers Paid
deployment, `@cf/zai-org/glm-5.3`, `@cf/qwen/qwen3.8-27b` and
`@cf/google/gemma-4-26b-a4b-it` answered in reviews of a live pull request
(release 0.0.4), refusals included (a refusal never fails a review,
MODEL-016); the 2026-12-01 self-test also called
`@cf/deepseek-ai/deepseek-v4.1-flash-1017` and found image input accepted
except by `glm-5.3` ([Status](status.md#verified-on-cloudflare)). No test in
this repository calls a live model: the adapters are tested against recorded
response shapes (`verification/contracts/model-adapters.contract.test.ts`) and
the pipeline against scripted fake models. **Not verified live:** DeepSeek's
own API, other OpenAI-compatible providers and Workers AI over REST. DeepSeek's
schema-constrained output is assumed unavailable; output is validated
client-side and an invalid answer is retried `models.maxRetries` times, then
discarded.

**Reply schemas (MODEL-018), verified live on 2026-12-04 over Workers AI REST.**
With `structuredOutput: json_schema` the reply schema is compiled into a
grammar, and engines differ per model. `@cf/google/gemma-4-26b-a4b-it`
refused every reply schema Yomorai sent before 0.0.6 with HTTP 400, error 8007:
"pattern, minLength/maxLength cannot be enforced together" for the ids, and
"Unknown format: starts_with" for the intent's routes. What is sent is now a
projection of the validation schema (`compilableSchema`,
`packages/ai/src/grammar-schema.ts`) without the combinations xgrammar
refuses (the list vLLM's xgrammar backend checks: pattern or format with a
length, unknown formats, `multipleOf`, `uniqueItems`/`contains`,
`propertyNames` and `patternProperties` combinations, multi-branch `allOf`);
an id's length is folded into its pattern (`^[A-Za-z0-9_.:-]{1,64}$`). Every
reply is still validated against the full schema. With the projection, the
intent, visual description, classification and intent link schemas (repair and
fallback send the same ones) compiled and produced schema-valid replies on
gemma-4-26b, `@cf/qwen/qwen3.8-27b`, `@cf/zai-org/glm-5.3`,
`@cf/mistralai/mistral-small-3.1-24b-instruct` and
`@cf/deepseek-ai/deepseek-v4.1-flash-1017`. Without the projection qwen
also refused the intent schema ("Unknown format: starts_with"). The judge and
draft call sites send no reply schema.

**Rate limit.** Workers AI answered HTTP 429 with code 3021, "rate limiting:
inference request per min rate reached", under about six parallel calls on one
model (2026-12-04). The code is not in Cloudflare's error table; it is the
per-minute limit of the limits page. The binding adapter tries it again with
the same bounded waits as 3040 (1 s, 4 s, 15 s; MODEL-016). The
OpenAI-compatible adapter waits out HTTP 429 (or a 3021 body) the same way,
for as long as a `Retry-After` header asks, up to 30 s, and then reports the
provider unavailable.
`@cf/mistralai/mistral-small-3.1-24b-instruct`, the vision default since
2026-12-04, was checked over Workers AI's REST API (image input, `json_schema`,
the output limit, `top_p` and `top_k`) and benchmarked on real visual
differences, but has not yet answered in a deployed review.

Each model's default sampling (temperature, and `top_p` / `top_k` where the
model accepts them) is recorded with its source in the model catalogue,
`packages/schemas/src/models.ts`, and can be overridden per call site with
`models.profiles.<site>.temperature`, `topP` and `topK`
([Configuration](configuration.md)).

Model identifiers and prices change; the names above are those listed by the
providers on 2026-11-30 (Mistral Small 3.1 on 2026-12-04).

## GitHub

The deployment uses a GitHub App with the permissions in
[Self-hosting](self-hosting.md#permissions). The REST client and webhook
parsing are tested against recorded payloads
(`verification/contracts/github.contract.test.ts`) and a fake GitHub; no test
calls github.com. A deployment has run against github.com (release 0.0.4): the
App created through the manifest flow, webhooks, approval, check runs and
their buttons, the comment with images, Re-run and `/yomorai review`.

## Deployment providers

Preview and production URLs come from GitHub Deployments, bot comments,
Cloudflare Pages, Cloudflare Workers versions, or a fixed URL. Each is tested
against recorded API responses
(`verification/contracts/deployments.contract.test.ts`). A URL is never
assembled by Yomorai or proposed by a model; it must come from a provider
response or the configuration and pass the origin allowlist.
