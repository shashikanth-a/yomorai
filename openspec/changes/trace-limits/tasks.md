# Tasks

## 1. Limits in the exporter path

- [x] 1.1 `traceLimitsFromEnv`: `LANGFUSE_SAMPLE_RATE` (0 to 1, default 1, invalid falls back to 1) and `YOMORAI_TRACE_CONTENT` (full, metadata, none; unknown falls back to metadata), each problem reported (LIFE-016, LIFE-017).
- [x] 1.2 Sampling by a hash of the trace id, applied in `exporterFromEnv` (Langfuse and OTLP) and `scoreExporterFromEnv` (LIFE-016).
- [x] 1.3 `metadata`: spans rebuilt from a field allowlist, names from a fixed vocabulary, scenario ids hashed, label-only strings, no generation input or output, status message reduced to its error code, score comments dropped (LIFE-017).
- [x] 1.4 `none`: no span exporter and no score exporter (LIFE-018).

## 2. Hosts

- [x] 2.1 Worker: env typing and `wrangler.jsonc` vars; `trace_setting_invalid` warning; tracing capability and `/healthz/deep` show the effective limits (LIFE-016, LIFE-017, LIFE-018).
- [x] 2.2 CLI: `doctor` shows the effective limits and fails on an invalid value; `review --trace` notes an invalid value and `none` (LIFE-016, LIFE-017, LIFE-018).

## 3. Tests and docs

- [x] 3.1 Unit tests: parsing, determinism and share, all-or-nothing per review across invocations with scores, OTLP sampling, the allowlist, `none` (LIFE-016, LIFE-017, LIFE-018).
- [x] 3.2 Acceptance: a whole scripted review traced through `exporterFromEnv` under `metadata`, every observation kind walked for text; doctor and capability output (LIFE-016, LIFE-017, LIFE-018).
- [x] 3.3 Docs: observability, self-hosting, CLI reference and Worker README; retention and spend alerts are set in the destination (LIFE-016, LIFE-017, LIFE-018).

## 4. Review follow-ups

- [x] 4.1 Allowlisted values under `metadata` must be identifier-shaped (lower case, digits, `_ . : -`, no `/`); `repository`, `headSha`, `baseSha` and `reviewId` have their own shapes. URLs, paths and page words are dropped (LIFE-017).
