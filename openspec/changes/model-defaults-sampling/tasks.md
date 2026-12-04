# Tasks

## 1. Catalogue and price

- [x] 1.1 `DocumentedModel` gains `samplingParameters`, `sampling` (temperature, topP, topK, source) and `price` (US dollars per million input, output and cached input tokens); helpers `samplingParametersFor` and `defaultSamplingFor` (MODEL-017).
- [x] 1.2 `@cf/mistralai/mistral-small-3.1-24b-instruct` in the catalogue: image input, `json_schema` checked live, no reasoning, free tier, price, source, verified 2026-12-04 (MODEL-015).
- [x] 1.3 The price table's Workers AI rows built from the catalogue; version `2026-12-04.1` (BUDGET-007).

## 2. Sampling

- [x] 2.1 `models.profiles.<site>.topP` (0 < p ≤ 1) and `topK` (1 to 100); `top_k` or `top_p` for a model not recorded to accept it is a configuration error (MODEL-017).
- [x] 2.2 `resolveProfile`: each sampling field from the profile, else the model's default, else temperature 0; recorded on the call's profile (MODEL-014, MODEL-017).
- [x] 2.3 Adapters (REST and binding) send `top_p` / `top_k` only when set and accepted; refuse otherwise before sending; traces carry them (MODEL-017).
- [x] 2.4 Which fields each default model accepts, checked by live calls on Workers AI (`/ai/run` and `/ai/v1/chat/completions`) (MODEL-017).

## 3. Defaults from measurement

- [x] 3.1 Vision: Mistral Small 3.1 on both plans; its output limit from 50 live replies (p95 205, limit 320; 3,776 kept for a describer that reasons) (MODEL-014, MODEL-015).
- [x] 3.2 Vision sampling: Qwen 3.8 at its vendor sampling and Mistral at 0.15 against temperature 0, same 10 differences × 5 runs (MODEL-017).
- [x] 3.3 Intent and classification: GLM-5.3 at temperature 0, 1.0 / top_p 0.95 and 0.7, and Qwen 3.8 at temperature 0 and its vendor sampling, on the replay set, 5 runs each (Qwen 3); the intent linker (Gemma 4) at temperature 0 and Google's sampling on the link set (MODEL-017).

## 4. Tests and docs

- [x] 4.1 Contract, acceptance and unit tests tagged MODEL-014, MODEL-015, MODEL-017 and BUDGET-007.
- [x] 4.2 Providers, configuration reference, self-hosting price table and defaults, CHANGELOG.

## 5. Per-model output limits and spend dates

- [x] 5.1 qwen3.8-27b intent (32 replies) and classification (15 replies) output tokens measured live at an output limit of 16,384; limits 3,520 and 5,696 in `MEASURED_OUTPUT_TOKENS_BY_MODEL`, read first by `measuredLimit` (MODEL-014).
- [x] 5.2 The Workers AI binding adapter reports a chat-completions reply with `content: null` as empty text with its finish reason, so a reply whose reasoning used the whole limit is repaired as cut off; the reasoning field is never the answer (MODEL-009, MODEL-014).
- [x] 5.3 Spend views name each price table version with its own date, or mixed versions each with its date (BUDGET-008).
- [x] 5.4 Tests tagged MODEL-014, MODEL-009 and BUDGET-008; CHANGELOG, concepts, status and self-hosting docs.
