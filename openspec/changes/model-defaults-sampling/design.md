# Design: Default models and sampling

## D1. Catalogue fields (MODEL-015, MODEL-017, BUDGET-007)

`DocumentedModel` in `packages/schemas/src/models.ts` gains three optional fields. The dashboard and `doctor` read them; nothing else in a model's entry changes.

| Field | Type | Meaning |
|---|---|---|
| `samplingParameters` | `readonly ('temperature' \| 'top_p' \| 'top_k')[]` | Fields the provider accepts for the model, checked by live calls on `verifiedOn`. Absent: `temperature` and `top_p` (the chat-completions protocol's own). |
| `sampling` | `{ temperature?: number; topP?: number; topK?: number; source: string }` | The default sampling. `source` is the vendor's page, or this design when a measurement chose otherwise. Absent: temperature 0. |
| `price` | `{ inputPerMTok: number; outputPerMTok: number; cachedInputPerMTok?: number }` | List price in US dollars per million tokens. `PRICE_TABLE` builds its Workers AI rows from it. |

Helpers: `samplingParametersFor(id)` and `defaultSamplingFor(id)` (`{ temperature, topP?, topK? }`).

A profile field wins over the model's default field by field: `temperature: 0` in configuration with a model whose default also sets `topP` sends both `temperature: 0` and the default `top_p`. Setting `topP` or `topK` for a model whose `samplingParameters` lacks it is a configuration error, and an adapter given such a request refuses it before sending (`invalid_config`), as for an undocumented reasoning effort.

## D2. What Workers AI accepts (live, 2026-12-04)

Each model was called on `/ai/run/<model>` (the binding's input) and on `/ai/v1/chat/completions`. A field counts as accepted when the server validates it: a value of the wrong type or out of range is refused.

| Model | `top_p` | `top_k` | Output limit field | `json_schema` |
|---|---|---|---|---|
| `mistral-small-3.1-24b-instruct` | in its input schema, 0 to 2 (7 refused, 5006) | in its input schema, 1 to 50 (999 refused, 5006) | `max_completion_tokens` and `max_tokens` honoured (40 → 40, `finish_reason: length`); none sent: stops at 256 | enforced: a schema contradicting the prompt is followed; a string with pattern and length limits compiles |
| `qwen3.8-27b` | in its input schema; 7 refused (`top_p must be in (0, 1]`) | not in its schema; validated by the server (`"x"` refused, `int_parsing`) | both honoured | accepted for a string with pattern and length limits; the intent reply schema is refused (8007), fixed separately |
| `glm-5.3` | as qwen | as qwen | both honoured | accepted, including pattern and length limits |
| `gemma-4-26b-a4b-it` | as qwen | as qwen | both honoured | refused for a string with pattern and length limits (8007), fixed separately |

All four are recorded with `samplingParameters: ['temperature', 'top_p', 'top_k']`. `deepseek-v4.1-flash-1017` was not probed and keeps the protocol's own two fields.

## D3. Vision default: Mistral Small 3.1 on both plans

Benchmark (the vision bake-off of 2026-12-04, `describe_visual` on 10 real visual differences from 4 live reviews, one observation per call as the engine sends it, request built with the engine's own code and sent through the Workers AI adapter over REST from outside Cloudflare, 5 runs each, 3 calls in flight per model; percentiles nearest-rank):

| Model (sampling) | Valid | Evidence refs valid | Latency p50 / p95 / max (s) | Output tokens mean / p95 / max | Cost per call |
|---|---|---|---|---|---|
| `qwen3.8-27b`, effort `low`, temperature 0 (old paid default) | 50/50 | 50/50 | 14.9 / 43.6 / 65.0 | 554 / 913 / 919 | $0.00267 |
| `mistral-small-3.1-24b-instruct`, temperature 0 | 50/50 | 50/50 | 3.5 / 4.9 / 5.4 | 141 / 205 / 205 | $0.00084 |
| `gemma-4-26b-a4b-it`, thinking off, `json_object` (old free default) | 50/53 (3 × 8007 with `json_schema`) | 50/53 | 3.6 / 6.4 | 126 | $0.00023 |

The descriptions were judged by hand about as good as Qwen's, and Mistral's the most consistent. Mistral is on the Workers AI free tier, so both plans use it. Its output limit: 1.5 × p95 205 = 308, rounded up to 320 (`MEASURED_OUTPUT_TOKENS.visual`). That limit would cut off a describer that reasons, so `measuredLimit` keeps the 2026-12-01 limit (p95 2,495 on `qwen3.8-27b`, 3,776) for a model that documents reasoning at an effort other than `none`, and for a model the catalogue does not know; Gemma with thinking off (p95 168) gets 320.

## D4. Sampling defaults, measured

Vendor guidance: Mistral Small 3.1 temperature 0.15 (model card; Workers AI's default too). Qwen3 thinking mode temperature 0.6, top_p 0.95, top_k 20, "DO NOT use greedy decoding, as it can lead to performance degradation and endless repetitions". GLM-5 evaluated at temperature 1.0, top_p 0.95 (0.7 for agentic tasks); Z.ai's API defaults are 1.0 / 0.95. Gemma 4: temperature 1.0, top_p 0.95, top_k 64 "across all use cases".

**Vision** (same 10 differences × 5 runs; "same severity" counts differences whose 5 answers agree; "= reference" counts answers whose severity equals the one production stored, itself a Qwen temperature-0 answer):

| Variant | Valid | p50 / p95 / max (s) | Output tokens mean / p95 / max | Same severity in 5 runs | = reference | Cost per call |
|---|---|---|---|---|---|---|
| Qwen, temperature 0 | 50/50 | 14.9 / 43.6 / 65.0 | 554 / 913 / 919 | 10/10 | 50/50 | $0.00267 |
| Qwen, 0.6 / 0.95 / 20 | 50/50 | 13.0 / 38.2 / 69.9 | 562 / 971 / 1,174 | 7/10 | 47/50 | $0.00270 |
| Mistral, temperature 0 | 50/50 | 3.5 / 4.9 / 5.4 | 141 / 205 / 205 | 9/10 | 45/50 | $0.00084 |
| Mistral, 0.15 | 50/50 | 3.2 / 4.9 / 5.1 | 138 / 184 / 203 | 8/10 | 43/50 | $0.00084 |

No Qwen reply repeated itself endlessly at temperature 0 (largest 919 tokens, every reply finished).

**Intent** (the replay set's 8 captured intent requests, sent as captured, effort `low`, output limit 1,216, 5 runs each (Qwen 3); "grounded" counts items whose quote is in the pull request and that are scoped, as the gate checks them):

| Model, sampling | Runs | Schema-valid | Items per answer | Grounded items | Same routes and categories in every run | Output tokens mean / p95 | Latency p50 / p95 (s) | Cost per call |
|---|---|---|---|---|---|---|---|---|
| GLM-5.3, temperature 0 | 5 | 40/40 | 3.77 | 143/151 | 2/8 | 450 / 696 | 3.4 / 4.8 | $0.00354 |
| GLM-5.3, 1.0 / top_p 0.95 | 5 | 40/40 | 3.70 | 146/148 | 1/8 | 475 / 747 | 3.8 / 5.7 | $0.00365 |
| GLM-5.3, 0.7 | 5 | 40/40 | 3.48 | 132/139 | 1/8 | 433 / 672 | 3.7 / 4.9 | $0.00347 |
| Qwen 3.8, temperature 0 (`json_object`) | 3 | 11/24 | 2.45 | 25/27 | 2/4 | 1,033 / 1,216 | 24.4 / 31.0 | $0.00381 |
| Qwen 3.8, 0.6 / 0.95 / 20 (`json_object`) | 3 | 11/24 | 2.55 | 26/28 | 0/4 | 992 / 1,216 | 21.6 / 42.3 | $0.00368 |

Qwen's intent replies were sent with `json_object`, because Workers AI refuses the intent reply schema for Qwen (8007, fixed separately). Every invalid Qwen reply, at either setting, was cut off at the 1,216-token limit or came back without text (its reasoning used the whole limit): 8 cut off and 5 without text at temperature 0, 5 and 8 at the vendor's sampling. Sampling does not change this; the limit does (not in this change).

**Classification** (the replay set, `runReplay`, 5 runs each (Qwen 3): 5 classification calls per run through `proposeClassifications` and the gate, 21 labelled observations; agreement is the share decided as expected after the gate):

| Model, sampling | Runs | Agreement after the gate, mean (min) | First-try schema-valid | Invented evidence | Output tokens per call mean / p95 | Call latency p50 / p95 (s) |
|---|---|---|---|---|---|---|
| GLM-5.3, temperature 0 | 5 | 0.914 (0.905) | 1.000 | 0.000 | 1,142 / 1,859 | 6.8 / 9.8 |
| GLM-5.3, 1.0 / top_p 0.95 | 5 | 0.933 (0.905) | 1.000 | 0.000 | 1,212 / 1,967 | 8.3 / 12.7 |
| GLM-5.3, 0.7 | 5 | 0.914 (0.905) | 1.000 | 0.006 | 1,203 / 2,212 | 7.3 / 11.7 |
| Qwen 3.8, temperature 0 (`json_object`) | 3 | 0.905 (0.905) | 1.000 | 0.000 | 2,302 / 3,745 | 47.8 / 92.7 |
| Qwen 3.8, 0.6 / 0.95 / 20 (`json_object`) | 3 | 0.905 (0.905) | 1.000 | 0.000 | 2,403 / 3,905 | 50.7 / 84.2 |

Regression recall was 1.000 in every run. A difference of 0.019 in agreement is 0.4 of 21 observations per run.

**Intent linker** (`gemma-4-26b-a4b-it`, thinking off, the link evaluation's 2 cases × 5 runs): temperature 0 and Google's 1.0 / 0.95 / 64 both gave link precision 1, intent coverage 1 and 0 of 10 proposals refused, 46 and 47 output tokens per call on average.

**Decisions.**

- **Mistral Small 3.1: temperature 0.15** (its model card). Measured alike to 0 (50/50 valid each, p95 4.9 s each, output p95 184 vs 205); the vendor's value decides.
- **Gemma 4 (intent linker, free-plan judge): 1.0 / 0.95 / 64** (Google). Measured alike to 0 on the link set; the vendor's value decides.
- **GLM-5.3: temperature 0.** The vendor's 1.0 / 0.95 was no better (intent 40/40 valid either way; classification agreement 0.933 vs 0.914, within half an observation per run) and slower: classification call p50 8.3 vs 6.8 s and p95 12.7 vs 9.8 s, intent p95 5.7 vs 4.8 s, 5 to 6 % more output tokens. 0.7 was no better either.
- **Qwen 3.8: temperature 0.** The vendor's 0.6 / 0.95 / 20 gave the same validity (vision 50/50, intent 11/24) and classification agreement (0.905), more output tokens on classification (2,403 vs 2,302), and less consistent descriptions (the same severity in all 5 runs for 7 vs 10 of 10 differences). No reply at temperature 0 repeated itself endlessly: every vision reply finished, the largest at 919 tokens, and the intent cut-offs happened at both settings. The vendor's warning against greedy decoding is recorded here; the catalogue's `sampling.source` for Qwen and GLM points to this design.
- **DeepSeek v4.1 Flash (paid-plan judge): temperature 0**; the vendor publishes no recommendation, and it was not measured.

Runs used Workers AI's REST API from outside Cloudflare; latencies include the upload and are higher than inside a Worker. Rate-limit (3021) and capacity (3040) refusals were waited out and retried; the latency recorded is the successful attempt's. The data (real pull requests and screenshots of a live deployment) is kept outside the repository.

## D5. Output limits per model (MODEL-014, MODEL-009)

The call-site limits were measured on the paid plan's `glm-5.3`. The Free plan's `qwen3.8-27b` was measured on its own on 2026-12-04 over Workers AI REST, with the request the engine builds (the compilable `json_schema` reply schema, effort `low`, temperature 0) and an output limit of 16,384, so no reply was cut off (data and scripts kept with the sampling benchmark, `qwen-limits.mts`, `qwen-classify.mts`):

| Call site | Replies | Median | Mean | p95 | Max | Limit (1.5 × p95, up to 64) | Default limit |
|---|---|---|---|---|---|---|---|
| intent (8 captured requests × 4) | 32 | 1,222 | 1,300 | 2,335 | 2,859 | 3,520 | 1,216 |
| classification (replay set × 3) | 15 | 2,592 | 2,457 | 3,758 | 3,758 | 5,696 | 4,160 |

16 of the 32 intent replies were longer than 1,216 tokens. At 1,216 the same 8 requests gave 3 replies with `finish_reason: "length"`, one of them with `content: null`: qwen returns its reasoning in `message.reasoning`, counts it in `completion_tokens`, and when the reasoning alone uses the limit the answer has no content. The binding adapter took that for an answer without text (`invalid_model_output`), which completeJson does not repair, so the call failed; the REST adapter already read a null content as empty text. Now both report empty text with the finish reason, the call is recorded `truncated` and repaired once with double the limit (MODEL-009). The reasoning is never parsed as the answer.

`measuredLimit` reads `MEASURED_OUTPUT_TOKENS_BY_MODEL[model][site]` first; repair and fallback take the larger of the model's two limits. Only qwen has entries; other models keep the call-site limits.

## D6. Price table version and date in spend views (BUDGET-008)

Ledger entries carry the price table version that priced them, not its date. A view named its entries' versions but the current table's date. A version is its table's date and a sequence (`2026-12-04.1`), and a table with configured prices is `<version>+config-<date>`, so `priceTableDateOf` dates a version from itself (the current table's own date for its own version; `unknown` for a version that names none). One version: that version and its date. Several: `mixed versions: a, b` with the dates `da, db` in the same order. No entries: the current table.

