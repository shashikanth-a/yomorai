# Choosing models

Yomorai works without any model. Models add descriptions and proposals on
top of the deterministic analysis; they never decide a classification. This
page explains what each model role does, which models a Cloudflare
deployment uses by default, how to configure your own on either host, and
how to choose between them. Every key is listed in the
[configuration reference](configuration.md#models); the provider facts and
their dates are in [Providers](providers.md#models).

## What models do in Yomorai

| Role | Call sites | Does | Needs |
|---|---|---|---|
| `visual` | `visual` | Describes a visual difference in words from the production and preview crops. Its reply has no verdict field. | Image input and JSON output |
| `reasoning` | `intent`, `classify`, `repair`, `draft` | Reads the pull request's intent (what it says it changes, and where) and proposes a classification for each difference, which the gate checks | Reliable JSON that follows a schema |
| `linker` | `intent_link` | Proposes links from differences still unlinked after the deterministic steps to intent items, each with a verbatim quote that code verifies | Fast and cheap; at most one call per scenario |
| `judge` | `judge` | Scores reviews in the nightly evaluations, not in reviews. Its family must differ from the reasoning model's (VERIFY-012). | A different model family |

Each role except the judge may name a **fallback** model. It is called only
after the role's own model is unavailable through all its attempts
(MODEL-011), and every finding, intent record and model I/O record it
produces names it.

**Models describe and propose; deterministic rules decide.** The
classification gate checks its rules in a fixed order, and a model's
proposal is one input to them: incomplete evidence is `inconclusive` and an
observed deterministic failure a `confirmed_regression`, whatever a model
says ([Concepts](concepts.md#the-five-classifications)). Sampling, effort and
model choice change the proposals and descriptions, never the rules. A model
cannot add evidence: what was not observed is an evidence gap.

**Without models** Yomorai runs deterministic analysis only. Visual
differences are reported without a description, intent and affected routes
come from the diff, the description and the route map, and anything the gate
cannot decide alone is `inconclusive`. This is the default for every local review and for a
deployment without `YOMORAI_PLAN`.

## On a Cloudflare deployment

### Plan defaults

A repository that configures neither a `visual` nor a `reasoning` model uses
the defaults of the deployment's plan, chosen with the Worker variable
`YOMORAI_PLAN` (`free` or `paid`). Unset, there are no default models and
reviews use deterministic analysis only. Set it in your
`wrangler.values.jsonc` (`"vars": { "YOMORAI_PLAN": "paid" }`, see
[`yomorai deploy-config`](cli.md)) or in the Cloudflare dashboard. The
defaults are fixed in the code (`PLAN_DEFAULTS` in
`packages/ai/src/profiles.ts`); every model is on Workers AI.

| Plan | Role | Model | Reasoning | Sampling | Output limit (tokens) | Measured latency p50 / p95 | Cost per call |
|---|---|---|---|---|---|---|---|
| both | Vision | `@cf/mistralai/mistral-small-3.1-24b-instruct` | none (the model does not reason) | temperature 0.15 | 320 | 3.5 s / 4.9 s | $0.00084 |
| Free | Reasoning | `@cf/qwen/qwen3.8-27b` | `low` | temperature 0 | intent 3,520; classification 5,696 | intent 24.4 s / 31.0 s; classification 47.8 s / 92.7 s ¹ | intent about $0.0038 |
| Paid | Reasoning | `@cf/zai-org/glm-5.3` | `low` | temperature 0 | intent 1,216; classification 4,160 | intent 3.4 s / 4.8 s; classification 6.8 s / 9.8 s | intent about $0.0035 |
| both | Linker | `@cf/google/gemma-4-26b-a4b-it` | thinking off (`none`) | temperature 1.0, top-p 0.95, top-k 64 | 512 | not measured | about $0.0004 (about 46 output tokens) |
| Free | Judge | `@cf/google/gemma-4-26b-a4b-it` | thinking off (`none`) | temperature 1.0, top-p 0.95, top-k 64 | 1,024 | not measured | not measured |
| Paid | Judge | `@cf/deepseek-ai/deepseek-v4.1-flash-1017` | `none` | temperature 0 | 1,024 | not measured | not measured |

Measured on 2026-12-04 over Workers AI's REST API from outside Cloudflare, so
latencies include the upload and are higher than inside a Worker
(`openspec/changes/model-defaults-sampling/design.md` has every number).
Vision: 10 real visual differences × 5 runs, every answer schema-valid. Paid
reasoning: 8 captured intent requests × 5 runs (40 of 40 valid) and 5
classification calls × 5 runs (agreement with the labels after the gate
0.914). ¹ Qwen's latencies were measured with `json_object` and the old
1,216-token intent limit, at which about half its intent replies were cut
off; its limits have since been measured on its own replies and raised (see
[Output limits](#output-limits-and-cut-off-replies)).

Vision moved to Mistral Small 3.1 on both plans on 2026-12-04: against the
previous `qwen3.8-27b` it answered in 3.5 s instead of 14.9 s at the median
and 4.9 s instead of 43.6 s at the 95th percentile, at $0.00084 instead of
$0.0027 per call, every answer valid, and it is on the Workers AI free tier.
`glm-5.3` and `deepseek-v4.1-flash-1017` need paid Workers AI billing.

The plan defaults have not yet been confirmed by the model bake-off
(`verification/evals/bakeoff.ts`), which needs live credentials. Which of
them have answered in a deployed review is recorded in
[Status](status.md#verified-on-cloudflare).

**Partial configuration.** Configuring either a `visual` or a `reasoning`
model turns off the plan's vision, reasoning and judge defaults: a
repository that configures only `reasoning` gets no visual descriptions. The
linker is resolved on its own: `models.linker` when configured, otherwise
the plan's linker, with the reasoning model in use as its fallback.

### Changing them in the dashboard

**Settings → Models** shows, for each role, the model **in effect** as a
review would resolve it, with a badge for where it comes from:
`configured`, `plan default`, `from reasoning model` (a linker without a
plan) or `not set`. Beside it: the provider, the price per million input and
output tokens (or "no price: calls are refused (unpriced_operation)"), the
fallback, and "changed · not saved" while an edit is pending.

For each role choose:

- **Plan default** (or **Not set** without a plan): no entry in the
  configuration.
- **Documented model**: one of the models in Yomorai's catalogue
  (`packages/schemas/src/models.ts`), with its family, image input,
  reasoning levels, structured output modes, price, sampling and whether it
  needs a paid plan. The visual role lists only models that accept images.
- **Custom model**: provider, model id, endpoint, the *name* of the
  secret holding the key, and the price per million tokens, which is saved
  under `budgets.prices`.

A fallback can be added for every role but the judge. **Advanced: per-call
settings** sets, per call site, the reasoning effort (only the levels the
model documents), temperature, top-p, top-k (where the model accepts them),
output limit, timeout, structured output mode and retries; empty fields show
the default that applies. **Model data** sets `models.retention` and
`models.maxRetries`.

The **Test** button sends one tiny request to the chosen model with the
deployment's own keys: "reply with `{"ok": true}`", with a 1-pixel image for
the visual role, a 512-token limit and a 30-second timeout, never cached. It
is priced like a review call, reserved against the repository and
installation budgets (and a monthly test budget as large as
`budgets.perReviewUsd`) and recorded in the spend ledger. It reports whether
the model answered, with valid JSON, its latency, tokens and cost. The
provider's own error text is never shown, only a fixed message per error
code. A model without a price is not called. The test builds its provider
exactly as a review does, so it answers for the route a review's call would
take (over REST or through the binding, see below).

**Profiles are checked against the models in effect.** With a plan, a
per-call setting is checked against the call site's model, plan default
included, when the configuration is validated or saved: `effort: high` for
classification is refused on the Free plan, whose `qwen3.8-27b` documents
`low`, `medium` and `xhigh`, and accepted on the Paid plan, whose `glm-5.3`
documents it. A file on the default branch with such a setting is reported on
the pull request's check, and no review runs until it is corrected.

**The file on the default branch wins.** A deployment reads
`yomorai.config.yaml` (or `.yml`, `.json`, `.github/yomorai.yaml`) from the
repository's default branch; the configuration saved in the dashboard applies
only when there is no such file, and is replaced by the file at the next
webhook. If the repository has a file, change `models` there:

```yaml
models:
  visual:
    provider: workers-ai
    model: "@cf/mistralai/mistral-small-3.1-24b-instruct"
  reasoning:
    provider: workers-ai
    model: "@cf/zai-org/glm-5.3"
    fallback:
      provider: deepseek
      model: deepseek-flash
  linker:
    provider: workers-ai
    model: "@cf/google/gemma-4-26b-a4b-it"
```

Quote model ids that start with `@`: YAML does not allow `@` at the start of
a plain value.

### Where keys go

Keys are Worker secrets, set with `wrangler secret put <NAME>` in
`apps/worker` ([Self-hosting](self-hosting.md#3-secrets)). The configuration
and the dashboard hold only the secret's **name**, never its value.

| `provider` | Key, unless `apiKeySecret` names another | Endpoint |
|---|---|---|
| `workers-ai` | `CLOUDFLARE_API_TOKEN` (over REST); without it, the Worker's `AI` binding | Workers AI's REST API for the deployment's `CLOUDFLARE_ACCOUNT_ID`, or through `models.gateway` |
| `deepseek` | `DEEPSEEK_API_KEY` | `https://api.deepseek.com` |
| `openai-compatible` | `MODEL_API_KEY` | `endpoint` (required) |

To use two OpenAI-compatible providers, give each key its own name, for
example `apiKeySecret: OPENROUTER_API_KEY`, and set that secret. A review
redacts the value of every key its configuration names, under any name, like
the deployment's own secrets: from model I/O records, evidence, traces and
logs.

**What is refused (MODEL-019).** A model reference comes from repository
configuration, which a maintainer of the repository can change. So that it
cannot send the deployment's own credentials to a host of its choosing, a
configuration is rejected (`invalid_config`, naming the field) when:

- `apiKeySecret` names a deployment secret that is not a model key: the
  GitHub App's credentials, `SESSION_SECRET`, `SETUP_TOKEN`,
  `SELFTEST_TOKEN`, `PERF_RUNNER_TOKEN`, the trace export keys, or any name
  starting with `GITHUB_`, `YOMORAI_`, `SESSION_`, `SETUP_`, `SELFTEST_`,
  `LANGFUSE_`, `OTEL_` or `PERF_RUNNER_`;
- the key would be `CLOUDFLARE_API_TOKEN` and the endpoint is not
  `api.cloudflare.com` or `gateway.ai.cloudflare.com`;
- the endpoint uses plain `http` to anything but `localhost`, `127.0.0.1` or
  `[::1]`, so a key is never sent unencrypted;
- the endpoint carries credentials (`https://user:pass@...`).

The same rule is applied when the configuration is validated, again where
the key is read for a review, and by the dashboard's Test button. A refused
Workers AI reference is not quietly sent through the binding instead.

**On a deployment, an allowlist.** One Worker's keys serve every repository
it reviews, so a maintainer of one repository must not be able to send them
anywhere. On the deployment these also hold, when a configuration is
validated or saved in the dashboard, checked on a pull request (a failing
check names the field) and prepared for a review, and again where a review or
the Test button builds a provider (the message names the field and what to
change):

- Only model key names resolve: `DEEPSEEK_API_KEY`, `MODEL_API_KEY`,
  `CLOUDFLARE_API_TOKEN` and the names the operator lists in the Worker
  variable `MODEL_KEY_NAMES` (for example `OPENROUTER_API_KEY`). Any other
  name is refused at `apiKeySecret`, and the provider's secret store does not
  resolve it.
- `CLOUDFLARE_API_TOKEN` goes only to the deployment's own account
  (`CLOUDFLARE_ACCOUNT_ID`): Workers AI's REST API, or the `workers-ai` route
  of the gateway named in `models.gateway.id`. Leave `endpoint` empty to use
  them. Another account, another gateway, or another provider behind the
  gateway is refused.
- `DEEPSEEK_API_KEY` goes only to `https://api.deepseek.com`.
- Every other key goes only to its provider's default endpoint or to an
  endpoint the operator lists in `MODEL_ENDPOINTS` (URL prefixes,
  comma-separated, for example `https://openrouter.ai/api/v1`). With
  `MODEL_ENDPOINTS` unset, an `openai-compatible` model is refused with a
  message saying which endpoint to add.

Locally (CLI, MCP server, `yomorai serve`) the keys are your own environment's,
so only the rules above the allowlist apply.

**The Test button's own limits (DASH-014).** A test is refused, before any
call, when its endpoint is or resolves to a loopback, private, shared,
link-local or unique-local address; `yomorai serve` listening on loopback
allows them, so a model on `localhost` can be tested. At most 6 tests a
minute per repository, 10 per person and 20 per installation. A price
entered for the test only prices a model the table does not; it never
lowers a listed price, and the ledger entry marks it
(`+test-request-price`).

## Locally: CLI, MCP server and GitHub Action local mode

Local reviews have **no default models**: no plan applies. Name the models in
`yomorai.config.yaml` and put each key in the environment under the name the
configuration expects. A model whose key is not set is skipped, and the
review says so. Without `models.linker`, the linker is the reasoning model
(with its fallback), called with the linker's own short profile.

| Host | Where the keys come from | Models off |
|---|---|---|
| CLI (`yomorai review`) | The shell's environment | `yomorai review --no-models` |
| MCP server | The `env` of the server's entry in your agent's MCP configuration | Leave `models` out of the configuration |
| GitHub Action, local mode | The step's `env`, from repository secrets; set the input `models: true` | `models: false` (the default) |

### Workers AI over REST

From your machine Workers AI is reached over its REST API with
`CLOUDFLARE_API_TOKEN` (a token allowed to use Workers AI) and
`CLOUDFLARE_ACCOUNT_ID`:

```yaml
models:
  visual:
    provider: workers-ai
    model: "@cf/mistralai/mistral-small-3.1-24b-instruct"
  reasoning:
    provider: workers-ai
    model: "@cf/qwen/qwen3.8-27b"
  linker:
    provider: workers-ai
    model: "@cf/google/gemma-4-26b-a4b-it"
```

```sh
export CLOUDFLARE_API_TOKEN=...      # from your secret store, not a file in the repository
export CLOUDFLARE_ACCOUNT_ID=...
yomorai doctor
yomorai review --production https://app.example.com --preview https://preview.example.com
```

This is the Free plan's set; for the Paid plan's use `@cf/zai-org/glm-5.3`
as the reasoning model.

### What `yomorai doctor` checks

- **`model:visual`, `model:reasoning`**: the key is set; the provider's
  `/models` lists the model (a host that lists none is not taken as
  evidence of absence); a JSON request is answered with JSON; and for
  `visual`, a one-pixel image is accepted. A model that fails is a failure,
  and nothing is substituted. The linker, judge and fallbacks are not called.
- **`price:<role>`**: every configured model, fallbacks and the linker
  included, has a price; a model without one would not be called.
- **`model:profiles`**: per call site, the model, effort, output limit and
  structured output mode that a review would use.
- **`model:judge`**: a warning when the judge shares the visual model's
  family (its scores on visual descriptions are then advisory).
- The configuration's own validation: an effort, sampling field or
  structured output mode the model does not document is an error, and so is
  anything MODEL-019 refuses.

## Providers, with complete examples

All three providers speak the OpenAI chat-completions protocol through one
adapter (`packages/ai/src/adapters.ts`); `endpoint` is the base URL before
`/chat/completions`. Every example on this page is a valid configuration
fragment: a test validates each one with the configuration schema.

### `workers-ai`

As above. The catalogue records each Workers AI model's image input,
structured output modes, reasoning control, accepted sampling fields and
price. A Workers AI model outside the catalogue works too, with JSON mode at
most and a price you give it.

### `deepseek`

DeepSeek's own API, with `DEEPSEEK_API_KEY`. Both models below are in the
built-in price table. Use DeepSeek for `reasoning`, not `visual`.

```yaml
models:
  reasoning:
    provider: deepseek
    model: deepseek-flash
    fallback:
      provider: deepseek
      model: deepseek-v4-pro
```

DeepSeek's API has not been called live by this project; the adapter is
tested against recorded response shapes ([Providers](providers.md#models)).

### `openai-compatible`

Any server that speaks chat completions. `endpoint` is required and the key
is `MODEL_API_KEY` unless `apiKeySecret` names another. Models outside the
catalogue are sent no reasoning parameter, use JSON mode (`json_object`)
rather than a reply schema, accept `temperature` and `topP` but not `topK`,
and need a price under `budgets.prices`. For the `visual` role the model must
accept images: pick a vision model, and run `yomorai doctor`, which sends it
an image.

**OpenRouter** (key in `OPENROUTER_API_KEY`):

```yaml
models:
  visual:
    provider: openai-compatible
    endpoint: https://openrouter.ai/api/v1
    model: mistralai/mistral-small-3.2-24b-instruct
    apiKeySecret: OPENROUTER_API_KEY
  reasoning:
    provider: openai-compatible
    endpoint: https://openrouter.ai/api/v1
    model: z-ai/glm-5.3
    apiKeySecret: OPENROUTER_API_KEY
budgets:
  prices:
    date: "2026-12-04"
    browserHourUsd: 0.09
    perfRunnerHourUsd: 0.25
    storageGbMonthUsd: 0.015
    models:
      mistralai/mistral-small-3.2-24b-instruct: { inputPerMTok: 0.075, outputPerMTok: 0.2 }
      z-ai/glm-5.3: { inputPerMTok: 0.0697, outputPerMTok: 1.4 }
```

OpenRouter lists, per model, the request parameters it supports. Mistral
Small 3.2 takes images and `response_format`; OpenRouter's Mistral Small 3.1
does not list `response_format`, so it is not used here.

**OpenAI** (key in `OPENAI_API_KEY`):

```yaml
models:
  visual:
    provider: openai-compatible
    endpoint: https://api.openai.com/v1
    model: gpt-5.4-mini
    apiKeySecret: OPENAI_API_KEY
  reasoning:
    provider: openai-compatible
    endpoint: https://api.openai.com/v1
    model: gpt-5.4-mini
    apiKeySecret: OPENAI_API_KEY
budgets:
  prices:
    date: "2026-12-04"
    browserHourUsd: 0.09
    perfRunnerHourUsd: 0.25
    storageGbMonthUsd: 0.015
    models:
      gpt-5.4-mini: { inputPerMTok: 0.75, outputPerMTok: 4.5 }
```

Not called live by this project. OpenAI marks the GPT-4.1 and GPT-4o models
deprecated; GPT-5.4 mini accepts text and images and is a reasoning model.
Yomorai sends it no reasoning effort (it is not in the catalogue) and sends
`max_tokens`, which OpenAI's Chat Completions reference marks deprecated in
favour of `max_completion_tokens` and incompatible with its o-series models.
Run `yomorai doctor` before you rely on it: if OpenAI refuses the request,
every call fails, and doctor says so.

**A self-hosted vLLM server.** On the same machine, plain `http` to
`localhost` is allowed; anywhere else, put it behind `https`:

```yaml
models:
  visual:
    provider: openai-compatible
    endpoint: http://localhost:8000/v1
    model: Qwen/Qwen3-VL-8B-Instruct
  reasoning:
    provider: openai-compatible
    endpoint: https://vllm.internal.example.com/v1
    model: Qwen/Qwen3-14B
budgets:
  prices:
    date: "2026-12-04"
    browserHourUsd: 0.09
    perfRunnerHourUsd: 0.25
    storageGbMonthUsd: 0.015
    models:
      Qwen/Qwen3-VL-8B-Instruct: { inputPerMTok: 0, outputPerMTok: 0 }
      Qwen/Qwen3-14B: { inputPerMTok: 0, outputPerMTok: 0 }
```

Serve each with `vllm serve <model id>`. Qwen3's model card serves it with
`--enable-reasoning --reasoning-parser deepseek_r1`, which keeps the
reasoning out of the reply text that Yomorai parses.

**Ollama** on your machine:

```yaml
models:
  visual:
    provider: openai-compatible
    endpoint: http://localhost:11434/v1
    model: qwen3-vl:8b-instruct
  reasoning:
    provider: openai-compatible
    endpoint: http://localhost:11434/v1
    model: qwen3:14b
budgets:
  prices:
    date: "2026-12-04"
    browserHourUsd: 0.09
    perfRunnerHourUsd: 0.25
    storageGbMonthUsd: 0.015
    models:
      qwen3-vl:8b-instruct: { inputPerMTok: 0, outputPerMTok: 0 }
      qwen3:14b: { inputPerMTok: 0, outputPerMTok: 0 }
```

vLLM and Ollama need no key unless you configured one, but Yomorai still
reads one: set `MODEL_API_KEY` to any value (`export MODEL_API_KEY=local`).
A price of 0 is a price: the call is allowed and costs nothing in the ledger.
A deployment cannot reach your machine's `localhost`, so local servers are
for local reviews.

**The model ids and prices above are examples, checked on 2026-12-04** against
OpenRouter's model list (`https://openrouter.ai/api/v1/models`), OpenAI's
[pricing](https://developers.openai.com/api/docs/pricing),
[GPT-5.4 mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini) and
[Chat Completions reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
pages, the Ollama library ([qwen3-vl](https://ollama.com/library/qwen3-vl/tags),
[qwen3](https://ollama.com/library/qwen3/tags)), Hugging Face
([Qwen3-VL-8B-Instruct](https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct),
[Qwen3-14B](https://huggingface.co/Qwen/Qwen3-14B)) and vLLM's
[supported models](https://docs.vllm.ai/en/latest/models/supported_models.html).
Prices change: enter your provider's current list price and the date you read
it.

## Choosing

### What each role needs

- **Vision**: image input and JSON output. Its replies are short (the
  default's 95th percentile is 205 tokens), so a fast model that does not
  reason is the better choice: reasoning made the previous default four
  times slower at the median and nine times slower at the 95th percentile,
  with descriptions judged no better.
- **Reasoning**: a model that reliably follows a JSON schema, because every
  intent and classification reply is validated and an invalid one is
  retried, then discarded. Classification replies are the longest calls
  (95th percentile 2,753 tokens on `glm-5.3`, 3,758 on `qwen3.8-27b`).
- **Linker**: cheap and fast. Its reply is a short list of links with
  quotes, and code verifies each quote, so a small model is enough.
- **Judge**: a family other than the reasoning model's (an error otherwise)
  and preferably other than the visual model's.

### Structured output: `json_schema` or `json_object`

With `json_schema` (the default for models whose documentation lists it) the
reply schema is sent and the provider compiles it into a grammar, so the
reply has the right shape. With `json_object` the model is only asked for
JSON, and the shape is checked afterwards. Every reply is validated against
the full schema either way.

Grammar engines differ per model (MODEL-018). Workers AI refused the schemas
Yomorai sent before 0.0.6 for `gemma-4-26b-a4b-it` and `qwen3.8-27b` with
error 8007 (for example "pattern, minLength/maxLength cannot be enforced
together"). Yomorai now sends a projection of each schema without the
combinations the xgrammar engine refuses, and all five catalogue models
compiled every reply schema on 2026-12-04. A model outside the catalogue
defaults to `json_object`, and `json_schema` cannot be configured for it. If
a provider refuses a schema anyway, set that call site's
`structuredOutput: json_object`.

### Reasoning effort

The default is the lowest effort the model documents: `low` for
`glm-5.3` and `qwen3.8-27b`, `none` (thinking off) for `gemma-4-26b-a4b-it`
and `deepseek-v4.1-flash-1017`. A model without a documented reasoning
control is sent nothing. Reasoning tokens are generated before the answer,
counted as output and billed, so a higher effort is slower and costs more:
`qwen3.8-27b` at `low` wrote a median of 1,222 tokens for an intent reply that
`glm-5.3` answers in about 450. Raise the effort only for a call site whose
results you have measured to improve, and raise its output limit with it.

```yaml
models:
  reasoning:
    provider: workers-ai
    model: "@cf/zai-org/glm-5.3"
  profiles:
    classify:
      effort: high
      maxOutputTokens: 8192
      timeoutMs: 180000
```

An effort, sampling field or structured output mode the call site's model
does not document is refused when the configuration is validated. On a
deployment with a plan that includes the plan's default models
([above](#changing-them-in-the-dashboard)); `yomorai doctor` and local reviews
know no plan and check the models the file names.

### Sampling

Each catalogue model's default sampling is its vendor's recommendation,
unless a measurement on Yomorai's own calls chose otherwise (MODEL-017):

- **Mistral Small 3.1: temperature 0.15**, its model card's value; measured
  alike to 0.
- **Gemma 4: temperature 1.0, top-p 0.95, top-k 64**, Google's
  configuration for all uses; measured alike to 0 on the link evaluation.
- **GLM-5.3: temperature 0.** The vendor's 1.0 / 0.95 was no better (intent
  40 of 40 valid either way, classification agreement 0.933 against 0.914,
  within half an observation per run) and slower (classification p95 12.7 s
  against 9.8 s).
- **Qwen 3.8: temperature 0.** The vendor's 0.6 / 0.95 / 20 gave the same
  validity and agreement and less consistent descriptions; no reply at
  temperature 0 repeated itself.
- **DeepSeek v4.1 Flash, and any model outside the catalogue: temperature
  0.** `top_p` and `top_k` are not sent unless configured.

Override per call site when you use a model the catalogue does not know and
its vendor recommends a sampling, or when you have measured that another
setting helps. `topK` is accepted only for models recorded as accepting it.

```yaml
models:
  profiles:
    intent_link:
      temperature: 0
    visual:
      temperature: 0
      topP: 0.9
```

### Output limits and cut-off replies

Default output limits are about 1.5 times the 95th percentile of measured
replies per call site, rounded up to 64 tokens (MODEL-014): intent 1,216,
classification 4,160, vision 320, linker 512, judge 1,024, drafting 2,000.
Some models have their own: `qwen3.8-27b` writes longer replies and gets
3,520 for intent and 5,696 for classification. A vision model that reasons
(or one the catalogue does not know) gets 3,776 instead of 320, because its
reasoning counts as output. A reply cut off by the limit is repaired once
with double the limit (MODEL-009). Reasoning that uses the whole limit can
leave no answer text: that is treated as cut off too, never as an answer.
Set `models.<role>.maxOutputTokens` for every call of a role, or
`models.profiles.<site>.maxOutputTokens` for one call site (it wins).

### Timeouts, retries and rate limits

Per-call timeouts: intent and drafting 90 s; vision, classification,
judging, repair and fallback calls 120 s; the linker 60 s. A call that hangs
is cut off; a slow one is not. Change one with
`models.profiles.<site>.timeoutMs`.

A timeout is a deadline for the whole call to the provider, rate-limit waits
included: each attempt gets what is left of it, and a wait that does not fit
is not made (MODEL-016). A structured call (one reply, with its retries and
repairs) gets `timeoutMs` × (1 + retries) for its model, and as much again
for the fallback if it gets there. With the defaults a classification call
takes at most 4 + 4 minutes.

These bounds have to fit the review's Workflow steps, which run for at most
25 minutes. A step's model calls are stopped 20 minutes in, leaving 5 minutes
for the report and its publication; a call still running then is decided by
the rules and recorded as an evidence gap, so the step finishes. So that one
slow call cannot take a whole stage, a configuration is refused when any call
site's `timeoutMs` × (1 + retries), plus the fallback's, exceeds 10 minutes;
the error names the profile (or `models.maxRetries`) to lower. The example
above, 180 s with one retry, is 6 + 4 = 10 minutes and is accepted;
`maxRetries: 3` with the default timeouts (8 + 8 minutes) is not.

`models.maxRetries` (default 1, at most 3) is how often a call is repeated
after invalid output or an unavailable provider; `profiles.<site>.retries`
overrides it per call site. Invalid output still invalid after the last
attempt is discarded and the review continues without it; a model still
unavailable after the last attempt hands the call to its fallback, if any.

Rate limits are waited out before they count as a failure (MODEL-016): HTTP
429, or Workers AI's per-minute limit (code 3021, seen under about six
parallel calls on one model). The REST adapter waits as long as
`Retry-After` asks, up to 30 s, otherwise 1, 4 and 15 s; the Worker's binding
waits 1, 4 and 15 s on 3021 and on capacity errors (3040, 3007, 3008). Then
the provider is reported unavailable. `models.maxConcurrentCalls` (default
3) limits calls of one role in flight; lower it if your provider's limit is
tight.

### Fallbacks

A fallback is for availability, not quality: it answers only when the role's
own model could not, and is recorded as such. Choose one from another
provider or at least another model, give it a price, and remember that its
replies are validated against the same schemas. On a deployment with a plan
the linker's fallback is the reasoning model in use.

### Prices and budgets

A model is called only if it has a price (BUDGET-007): the built-in, dated
price table ([Self-hosting](self-hosting.md#cost-model)) has the catalogue's
Workers AI models and DeepSeek's `deepseek-flash` and `deepseek-v4-pro`.
Give any other model a price under `budgets.prices.models`, keyed by model
id, in US dollars per million tokens. `budgets.prices` adds to and replaces
entries of the built-in table, but its `date` and its browser, performance
runner and storage prices replace the built-in ones, so copy those from the
table (0.09, 0.25 and 0.015 in the examples above) unless yours differ.

Before each call Yomorai reserves its largest possible cost (the estimated
input and the full output limit) against the review, repository and
installation budgets (`budgets.perReviewUsd`, default $1;
`perRepositoryMonthlyUsd`, $50; `perInstallationMonthlyUsd`, $200), and
afterwards records what the provider reported. A large output limit
therefore reserves more, even when replies are short. Spend is shown per
review, model and stage in the dashboard, `yomorai spend` and, with
`report.costFooter: true`, the pull-request comment.

```yaml
budgets:
  perReviewUsd: 0.5
report:
  costFooter: true
```

### What is sent and what is kept

Only an allowlisted projection of the evidence reaches a model, after the
redactor has removed known secret values ([Security](security.md#secrets-and-prompt-privacy)).
Before an image is sent, password fields, configured masks and the elements
in `models.redaction.selectors` are filled; an image whose sensitive regions
cannot be determined is not sent (`image_not_redactable`).
`models.redaction.patterns` adds your own sensitive text patterns.

`models.retention` sets what is kept of each call: `metadata_only` (the
default: model, tokens and outcome), `full` (prompts and replies too, for
`retention.modelIoDays`, default 14 days) or `none` (nothing, and requests
through an AI Gateway skip its cache).

```yaml
models:
  retention: full
  redaction:
    selectors: ["input[type=password]", "[data-private]"]
    patterns: ['\bORDER-[0-9]{6}\b']
  gateway:
    id: yomorai-cache
retention:
  modelIoDays: 7
```

`models.gateway` routes Workers AI requests through a Cloudflare AI Gateway
and caches identical requests (default one hour).

## Troubleshooting

| Symptom | Cause | What to do |
|---|---|---|
| The review fails with `unpriced_operation`; `doctor` fails `price:<role>`; the dashboard shows "no price" | The model is not in the price table, so it is never called | Add it under `budgets.prices.models` (or the price fields of a custom model in the dashboard) |
| `invalid_config` naming `models.<role>.apiKeySecret` or `models.<role>.endpoint` | MODEL-019: a deployment secret as the key, `CLOUDFLARE_API_TOKEN` to a host other than Cloudflare's API, plain `http` beyond `localhost`, or credentials in the URL; on a deployment also a key name not in `MODEL_KEY_NAMES`, an endpoint not in `MODEL_ENDPOINTS`, or the Cloudflare token outside the deployment's own account and gateway | Store the key under a name of its own and name it in `apiKeySecret`; use `https`; on a deployment, have the operator add the name to `MODEL_KEY_NAMES` and the endpoint to `MODEL_ENDPOINTS` |
| `invalid_config` at `models.profiles.<site>`, ending "(the free plan’s default model for this call site)" | A per-call setting the plan's default model does not document, such as `effort: high` for the Free plan's `qwen3.8-27b` | Use a value the message lists, or configure the role's model yourself |
| `invalid_config`: "Secret … is not set" | The key's secret or environment variable is missing | `wrangler secret put <NAME>` on a deployment; export it locally |
| HTTP 400 with error 8007 ("Failed to compile json grammar") | The provider's grammar engine refused a reply schema | Upgrade to 0.0.6 or later; for a model outside the catalogue, set the call site's `structuredOutput: json_object` |
| `provider_unavailable` after HTTP 429 or code 3021 | The provider's rate limit outlasted the waits | Lower `models.maxConcurrentCalls`; spread reviews; add a fallback on another provider |
| Replies cut off (`model_output_truncated`, finish reason `length`, or a reply without text) | The output limit is below what the model writes, often its reasoning | Lower the effort, or raise `models.profiles.<site>.maxOutputTokens`; check the spend view's output tokens per call |
| `model_unavailable` | The provider does not offer the model id | `yomorai doctor`; use the id the provider lists |

Every error code is in [Troubleshooting](troubleshooting.md).
