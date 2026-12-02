# Observability

Three things, all in `packages/telemetry`: structured logs, metrics, and an
optional trace per review. Logs stay inside your deployment. A trace leaves it
only if you configure a destination.

## Structured logs

Each log line is one JSON object: `time`, `level`, `event`, and fields such as
`traceId`, `reviewId`, `stage`, `attempt`, `outcome`, `durationMs`,
`errorCode`. Stage events are `stage_started`, `stage_finished` (with
`outcome` `succeeded`, `retrying` or `failed`), `stage_skipped_already_completed`,
`stage_not_started` and `review_duration_limit`. Every string field passes the
redactor before it reaches the sink.

| Host | Where logs go |
|---|---|
| Cloudflare Worker | `console` (warnings and info via `console.warn`, errors via `console.error`), which Workers Logs collects; `observability.enabled` is set in `wrangler.jsonc` |
| CLI and MCP server | No structured log by default. The CLI prints stage progress (`[stage] status`) and notes to stderr. |

## Metrics

`Metrics` (counters `stage_attempts` and durations `stage_ms` per stage and
outcome) exists and the stage runner records into it when a host supplies
one. Both hosts (the local engine and the Worker) supply one for every review.
The metrics stay in the process: they are not exported anywhere in this release.
Stage durations also appear in the logs and the trace.

## Traces

One trace per review, exported as OTLP/HTTP JSON with plain `fetch` (no SDK),
so the same code runs in Workers and Node. Attribute names follow the Langfuse
mapping, so a Langfuse project shows a review as an agent trace; any other
OpenTelemetry backend receives ordinary spans with the same attributes.

### Shape

```
review owner/repo#pr                     agent       (root; session id owner/repo#pr)
├── stage:discover_deployments           span
├── stage:analyze_intent                 span
│   └── infer intent                     generation  (model, token usage)
├── stage:execute_preview                span
│   └── browser: <scenario> (preview)    tool
├── stage:execute_production             span
│   └── browser: <scenario> (production) tool        (twice per scenario)
├── stage:measure_performance            span        (beside the browser stages)
│   └── lighthouse <route> (<form factor>) tool
├── stage:describe_visual                span
│   └── describe visual differences      generation
├── stage:classify                       span
│   ├── classify findings                generation
│   └── gate <observation id>            guardrail   (proposed vs decided)
└── … report, publish
```

The session id groups every review of one pull request. Stages of a
deployment run in separate durable invocations, so the root span id is
derived from the trace id; each stage attaches to the same root without shared
memory. A failed stage attempt ends its span with level `WARNING` (retrying)
or `ERROR`.

### What is redacted or left out

- Every exported value passes the same redactor as logs (configured secret
  values and secret-shaped text such as tokens, keys and authorization
  headers are replaced by `[REDACTED]`).
- Model prompts and responses are included in `generation` observations only
  when `models.retention` is `full`. With the default `metadata_only`, a
  generation carries the model, its parameters (effort, output limit,
  structured-output mode, call site), token usage (input, output, reasoning,
  cached input), its priced cost (`cost_details` in dollars, and
  `metadata.costMicros`), its status and whether it was answered from cache.

### Scores

A finished review attaches scores to its trace: `gate_override_rate`,
`inconclusive_rate`, `schema_validity` (model calls valid on the first
try) and `cost_micros`. The nightly evaluation attaches its own
(`eval_adversarial_agreement`, `eval_regression_recall`,
`eval_schema_validity`). Scores go to Langfuse's scores endpoint when
Langfuse is configured (with `--trace` for the CLI). Under `metadata_only`
or `none` only the score's name, value and identifiers are sent, never a
comment.
- An export failure is logged (`trace_export_failed`) and never fails a review.

### Limits: sampling and content

Two settings decide how much leaves, for the whole deployment (Worker `vars`)
or the CLI (shell environment). They apply to the Langfuse exporter, the OTLP
exporter and scores alike.

| Variable | Values | Meaning |
|---|---|---|
| `LANGFUSE_SAMPLE_RATE` | `0` to `1`, default `1` | Share of reviews exported. The decision is a hash of the review's trace id, so a review is exported whole (every span and every score, from every durable step) or not at all. `0.1` exports about one review in ten. The name is the Langfuse SDKs' own variable. |
| `YOMORAI_TRACE_CONTENT` | `full` (default), `metadata`, `none` | What a trace carries. `full`: the redacted observations described above. `metadata`: fixed-vocabulary span names, timings, levels, model ids and parameters, token counts, cost, verdicts, classification labels and error codes; no prompt, completion, page or pull-request text. `none`: nothing is exported, spans or scores, even with keys set. |

Under `metadata` each span is rebuilt from an allowlist of fields
(`METADATA_FIELDS` in `packages/telemetry/src/limits.ts`). Nothing is removed
by a denylist, so a new field stays out until it is added to the list. A
string survives only in an allowlisted field and only as a label: no
whitespace, at most 80 characters. A generation keeps its model, parameters,
usage and cost, never its input or output. A status message keeps only its
leading error code, and a score loses its comment. Span names are replaced
by a fixed vocabulary derived from structured fields, never from the original
name: `review`, `stage:<stage>`, `generation:<call site>`, `tool:browser`,
`tool:lighthouse`, `guardrail:gate`, or the bare observation type. Scenario
names and routes are therefore not exported. A scenario id, which embeds slugs
of its route and of the control it exercises, is exported as an opaque hash
salted with the trace id. It still pairs a scenario's preview and production
runs within one review. This is narrower than
the repository's `models.retention`: with `full` retention and `metadata`
content, prompts are kept in your deployment's evidence but not exported.

An invalid value never stops a review. An invalid sample rate counts as `1`,
the behaviour before these settings existed, so nothing is lost silently. An
unknown content level counts as `metadata`, the safer side. Either way
`yomorai doctor` reports an error, the Worker logs `trace_setting_invalid`, and
`/healthz/deep` fails its `trace export` check. `doctor`, `/healthz/deep` and
the deployment's tracing capability show the effective values, for example
`sample rate 0.25, content metadata`.

Set these on the sending side. Yomorai cannot read your destination's
settings, and the destination cannot un-send what it received. Retention (how
long traces are kept) and spend alerts are set in the destination: for
Langfuse, in the project's data-retention settings and the organisation's
billing and usage alerts.

### Turning it on

Set either the Langfuse variables or a generic OTLP endpoint. Values below are
placeholders.

| Variable | Meaning |
|---|---|
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | Langfuse project keys. Takes precedence when both are set. |
| `LANGFUSE_BASE_URL` | e.g. `https://us.cloud.langfuse.com`; default `https://cloud.langfuse.com`. Spans go to `<base>/api/public/otel/v1/traces` with basic authentication. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Full OTLP/HTTP traces URL of any backend, e.g. `https://collector.example.com/v1/traces` |
| `OTEL_EXPORTER_OTLP_HEADERS` | `name=value` pairs, comma-separated, sent with each export |
| `LANGFUSE_SAMPLE_RATE`, `YOMORAI_TRACE_CONTENT` | [Limits](#limits-sampling-and-content); default every review, full content |

- **Deployment:** the keys and headers are Worker secrets (`wrangler secret
  put LANGFUSE_SECRET_KEY` …), the base URL, endpoint, sample rate and
  content level are `vars` in `wrangler.jsonc`. With none set, nothing is exported.
- **CLI:** export the variables in your shell and pass `--trace` to
  `yomorai review`. `yomorai doctor` checks that the destination is reachable
  and shows the effective sample rate and content level.
- **Sample-application script:** `pnpm tsx scripts/review-variant.ts <variant> --trace`
  reads the same variables from the environment or a `.env` file in the
  repository root; `pnpm tsx scripts/trace-smoke.ts` sends one small test trace.

The destination is one you choose and operate; it is listed among the
outbound destinations in [Security](security.md#what-leaves-your-account).
The trace code is unit-tested (`packages/telemetry/src/telemetry.test.ts`)
against an in-memory exporter; export to a live Langfuse project is not part
of the test suites.
