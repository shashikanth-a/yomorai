# Proposal: Limits on what traces send

## Why

With Langfuse (or any OTLP backend) configured, every review is exported in full: redacted prompts, model replies and page and pull-request text in span inputs and outputs, plus scores. An operator has no deployment-wide way to send only some reviews, to keep text out of the destination, or to turn export off without removing the keys. Volume drives the destination's bill, and some operators may send timings and costs to a hosted backend but not content. Retention and spend alerts belong to the destination (Langfuse's project and billing settings). How much is sent can only be decided on the sending side.

## What changes

- **Sampling (LIFE-016).** `LANGFUSE_SAMPLE_RATE`, the Langfuse SDKs' variable: a number from 0 to 1, default 1. The decision is a hash of the review's trace id, so every span and score of one review is sent or dropped together, even when its stages run in separate invocations. It applies to the Langfuse exporter, the OTLP exporter and scores. An invalid value falls back to 1, the behaviour before this change, which loses nothing; `doctor` reports it as an error, the Worker logs `trace_setting_invalid` and the deep health check fails.
- **Content (LIFE-017).** `YOMORAI_TRACE_CONTENT`: `full` (default; today's behaviour), `metadata` or `none`. Under `metadata` each exported span is rebuilt from an allowlist of fields; nothing is removed by a denylist:
  - span names from a fixed vocabulary derived from structured fields (`review`, `stage:<stage>`, `generation:<call site>`, `tool:browser`, `tool:lighthouse`, `guardrail:gate`), never the original name, which holds scenario names and routes; scenario ids (which embed route and label slugs) become an opaque hash salted with the trace id;
  - kept: timings and levels; model ids and parameters; token counts; cost; verdicts, classification labels and error codes;
  - string values survive only in allowlisted keys and only as labels (no whitespace, at most 80 characters);
  - generations lose their input and output entirely;
  - a status message keeps only its leading error code;
  - scores lose their comment.

  An unknown value falls back to `metadata`, the safer side, and is reported the same way.
- **Off (LIFE-018).** `none` exports nothing (spans or scores), whatever destination is configured.
- **Shown.** `yomorai doctor`, the Worker's tracing capability and `/healthz/deep` show the effective sample rate and content level.
- **Docs.** observability, self-hosting, the CLI reference and the Worker README describe both settings. They also say that retention and spend alerts are set in the destination.

## Impact

Changed: `packages/telemetry` (a `limits` module applied inside `exporterFromEnv` and `scoreExporterFromEnv`, so every host is covered), `apps/worker` (env typing, `wrangler.jsonc` vars, logging, capability, deep health check), `apps/cli` (`doctor`, `review --trace` notes) and docs.

Formal models: none. Tracing is outside approval, execution, budget, isolation, classification and cache logic, and an export never decides anything.

Requirements: adds LIFE-016, LIFE-017 and LIFE-018. They refine LIFE-012 and VERIFY-013 without changing them. Per-repository `models.retention` still decides whether the engine puts prompts on a span at all. The deployment-wide content level only narrows what leaves.
