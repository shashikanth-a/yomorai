# Proposal: Default models and sampling

## Why

- **Vision is the slowest stage of a review.** The paid plan's describer, `@cf/qwen/qwen3.8-27b` at effort `low`, took 14.9 s per call at the median and 41.7 s at the 95th percentile on 10 real visual differences from a live deployment (5 runs each), because its 554 output tokens on average are mostly reasoning, which cannot be turned off. `@cf/mistralai/mistral-small-3.1-24b-instruct` described the same differences in 3.5 s (p95 4.9 s) with 141 output tokens, 50 of 50 answers schema-valid, at $0.00084 a call instead of $0.0027, and is on the Workers AI free tier. Reviews must finish in about a minute.
- **Every call is sent at temperature 0, and only temperature can be configured.** Model vendors publish sampling for their models (Mistral Small 3.1: temperature 0.15; Qwen3 thinking mode: 0.6 / 0.95 / 20 and "do not use greedy decoding"; Gemma 4: 1.0 / 0.95 / 64; GLM-5 evaluated at 1.0 / 0.95). Yomorai neither records them nor lets a repository set `top_p` or `top_k`.

## What changes

1. **Vision default (MODEL-015, amended in place).** `@cf/mistralai/mistral-small-3.1-24b-instruct` describes visual differences on both plans. Its catalogue entry records image input, `json_schema` / `json_object` / none (each checked live, including a schema the old describer's grammar engine refuses), no reasoning control, the free tier, its price and the date. The `visual` output limit is re-measured from its replies: p95 205 tokens, limit 320; a configured describer that reasons keeps the earlier 3,776. Intent, classification, linker and judge keep their models.
2. **Sampling per model (MODEL-017, new; MODEL-014 amended in place).**
   - The catalogue (`DOCUMENTED_MODELS`) gains, per model, `samplingParameters` (the fields the provider accepts, checked by live calls), `sampling` (the default temperature, top-p and top-k with its source) and `price`.
   - `models.profiles.<site>` gains `topP` and `topK`. Each sampling field comes from the profile, else the model's default, else temperature 0 with no top-p or top-k.
   - Adapters send `top_p` and `top_k` only when set and only to a model recorded to accept them; anything else is a configuration error, refused before sending. Each call records the sampling it used.
   - The defaults were decided by measurement (design.md): Mistral 0.15 (its model card), Gemma 4 Google's 1.0 / 0.95 / 64, GLM-5.3 and Qwen 3.8 temperature 0, because their vendors' sampling was no better on Yomorai's own calls (and GLM's was slower).
3. **Output limits per model (MODEL-014, MODEL-009, amended in place).** About half of the Free plan's intent calls failed: `qwen3.8-27b` writes intent replies longer than the 1,216-token limit measured on `glm-5.3`, and a reply whose reasoning used the whole limit came back with `content: null`, which the binding adapter reported as an answer without text, so the cut-off repair never ran. `measuredLimit` now reads limits measured per model first (`MEASURED_OUTPUT_TOKENS_BY_MODEL`; qwen: intent 3,520, classification, repair and fallback 5,696), and a null content is empty text with its finish reason, so a cut-off is repaired with double the limit (design D5).
4. **Spend views date each price table version (BUDGET-008, amended in place).** With version `2026-12-04.1`, a view over entries priced by `2026-12-01.1` showed that version beside the current table's date. A view now names its entries' version with that version's own date, or "mixed versions" with each version's date (design D6).
5. **One price.** The built-in price table's Workers AI rows are built from the catalogue's `price`, so the price shown with a model is the price the ledger charges. Version `2026-12-04.1` adds Mistral Small 3.1 at $0.351 / $0.555 per million tokens.

Sampling changes only what a model proposes or describes; the deterministic gate still decides every classification (AGENTS rule 4).

## Impact

- **Code:** `packages/schemas` (`models.ts` catalogue fields and helpers, `config.ts` `topP` / `topK` and their validation, `spend.ts` the recorded profile), `packages/core` (`ModelRequest.topP` / `topK`, the price table from the catalogue), `packages/ai` (`samplingFields`, profiles, plan defaults, the measured `visual` limit and `measuredLimit`, traces), `packages/engine` (the task context's limit), `packages/adapters-cloudflare` (the binding input), `packages/telemetry` (allowlisted trace fields).
- **Docs:** providers, configuration reference, self-hosting (price table and defaults), CHANGELOG. The README names the models verified in a deployment, not the defaults, and is unchanged.
- **Formal models:** none; sampling is not part of approval, execution, budget, isolation, classification or cache logic.
- **Requirements:** added MODEL-017; amended in place MODEL-014 (sampling in the profile; limits per model), MODEL-015 (one describer on both plans), MODEL-009 (a reply whose reasoning used the whole limit is cut off) and BUDGET-008 (each price table version with its own date).
- **Not in this change:** the `json_schema` grammar failure (Workers AI error 8007) of the reply schemas, fixed separately; the dashboard's model settings.
