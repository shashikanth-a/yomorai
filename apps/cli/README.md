# yomorai (command-line interface)

Runs and inspects reviews: locally, with the same engine as a deployment
(local Chromium, SQLite and an evidence folder), or against a deployment's API
with `--remote`.

```sh
node apps/cli/src/bin.ts <command>          # or: pnpm --filter @yomorai/cli start -- <command>
```

The entry point loads the TypeScript sources through `tsx` with the
repository's `tsconfig.json`, so it works from any working directory. There is
no bundled build in this version.

Human-readable output goes to stdout and diagnostics (progress, notes, errors)
to stderr. Every command has `--help` and `--json`. With `--json` an error is
`{ "error": { "code", "message", "retryable" } }`. Secrets are never printed.

## Commands

| Command | What it does |
| --- | --- |
| `init [--dir <dir>] [--force] [--repo owner/name]` | Writes a commented starter `yomorai.config.yaml` (placeholder origins to edit) and `.yomorai/project.json`. Refuses to overwrite a configuration without `--force`. |
| `init --cloudflare [--dry-run] [--name <name>] [--worker-url <url>] [--yes]` | Walks through a self-hosted installation: GitHub App manifest, D1, R2, secrets, migrations, deploy, `doctor`. `--dry-run` prints the manifest and every command and runs nothing. Without it, each step that creates a cloud resource asks for confirmation first (`--yes` answers yes); the manifest is written to `.yomorai/github-app-manifest.json`. |
| `connect --repo owner/name [--url <deployment>] [--token <t>]` | Stores the project link. With a URL, the token is verified against `GET /api/me` before anything is stored; a token given with `--token` is saved to `~/.config/yomorai/credentials.json` (mode 0600). |
| `doctor [--config <path>] [--url <deployment>]` | Checks Node, the configuration, Chromium, the Lighthouse runner, each configured model (availability and capabilities), the trace destination, the deployment's health and schema version, and (optional, contributors) Java and the TLA+ tools. Each check is `pass`, `warn` or `fail` with a reason. A configured model that the provider does not offer is a failure naming the model; nothing is substituted. |
| `review --production <url> --preview <url> [...]` | Runs a review locally. See below. |
| `review --remote --repo owner/name --pr <n> [...]` | Submits the review to the deployment and follows its events until it finishes or waits for a person. |
| `status <review-id> [--remote]` | State, stages, failure and finding counts. |
| `findings <review-id> [--remote] [--severity a,b] [--classification a,b]` | Lists findings. `--json` prints an array that validates against the published `Finding` schema. |
| `evidence export <review-id> --out <file.tar> [--remote]` | Writes the review, its findings and its evidence to one archive with a manifest of hashes, then reads the file back and recomputes every hash. Exit 1 on a mismatch. |
| `evidence verify <file.tar>` | Recomputes the hashes of an existing archive. Exit 1 on a mismatch. |
| `tests generate <review-id> [--out <dir>] [--export files\|patch\|pull-request] [--branch <name>] [--remote]` | Lists the test candidates of a review. `--export` exports approved candidates only; `pull-request` needs `--remote`. |
| `approve <pr\|review-id> --sha <sha> [--repo owner/name] [--remote]` | Approves the review of exactly that commit. Exit 2 when the approval is refused, with the reason. |
| `audit verify [--remote]` | Recomputes the audit hash chain. Exit 1 and the position of the first break when a record was modified, deleted or reordered. `--remote` needs a token with the `approve` scope; the deployment reuses one verification for ten minutes. |
| `serve [--port <n>] [--host <h>] [--data-dir <dir>] [--config <path>]` | Starts the local API server for the data directory and prints its URL and the token generated for this run. |

Flags shared by the commands that read reviews: `--data-dir <dir>` (default
`.yomorai/data`), `--remote`, `--url <deployment>`, `--json`.

### `review` (local)

| Flag | Meaning |
| --- | --- |
| `--production <url>`, `--preview <url>` | The two deployments. Must be `https`, or `http` on `localhost` / `127.0.0.1`. Their origins are added to the allowlists for this run, and the output says so. |
| `--pr <n>` with `--repo owner/name` | Reads the pull request (title, description, diff, source files) from GitHub when `GITHUB_TOKEN` is set. Without it the intent is unknown: the output says so and the recorded uncertainty is high. |
| `--categories visual,dom,accessibility,functional,performance,runtime` | Only these categories run; the others are reported as `not_requested`. |
| `--routes /a,/b` | Only these routes. A route named here is visited even when the change is not known to affect it. |
| `--viewports desktop-1440,mobile-390` | Only these viewport profiles. |
| `--config <path>` | Configuration file. Default: `yomorai.config.yaml` (or `.yml`, `.json`, `.github/yomorai.yaml`) in the working directory. Without any file, a minimal built-in configuration is used and noted. |
| `--data-dir <dir>` | Where the review and its evidence are stored. |
| `--no-models` | No model is called. Otherwise the models in the configuration are used when their API keys are in the environment; a model whose key is missing is skipped and noted. |
| `--html <file>` | Also writes the report as HTML. |
| `--trace` | Exports a trace to the destination configured in the environment. |
| `--json` | One JSON document: `reviewId`, `status`, `exitCode`, `failedStage`, `categories`, `findings`, `evidenceGaps`, `intent`, `allowlisted`, `notes`. |

Stage progress is printed to stderr as `[stage] status`. Production is
protected by the same guard as in a deployment: requests that would change
data are blocked there. When the preview reports its commit on the configured
`buildIdPath`, that commit is recorded; a second local run of the same commit
is stored under a local run identifier, and the output says so.

Authentication profiles are not used by local reviews from the command line.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | The command succeeded. For `review`: completed with no regression or unintended change at or above `report.failOn`. |
| 1 | `review`: such findings exist. `doctor`: a check failed. `audit verify`, `evidence export`, `evidence verify`: verification failed. |
| 2 | Configuration, input or authorization error (invalid configuration, unknown review, missing or rejected token, refused approval, bad flag). |
| 3 | Incomplete: the review failed, was stopped or cancelled, exhausted its budget, or (remote) waits for approval; or the deployment could not be reached. The failing stage is printed. |

## Environment variables

| Variable | Used for |
| --- | --- |
| `YOMORAI_URL` | Deployment URL for remote mode (after `--url`, before the project file). |
| `YOMORAI_TOKEN` | API token for remote mode (before the credentials file). |
| `GITHUB_TOKEN` | Reading a pull request for `review --pr`. `GITHUB_API_URL` selects another API base. |
| Model keys | The secret named by `apiKeySecret` of each model role; defaults `DEEPSEEK_API_KEY`, `CLOUDFLARE_API_TOKEN` (with `CLOUDFLARE_ACCOUNT_ID`), `MODEL_API_KEY`. |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | Trace destination for `--trace`; checked by `doctor`. |
| `LANGFUSE_SAMPLE_RATE`, `YOMORAI_TRACE_CONTENT` | Share of reviews traced (0 to 1, default 1) and trace content (`full`, `metadata` or `none`); shown by `doctor`, which fails on an invalid value. |
| `XDG_CONFIG_HOME`, `HOME` | Location of `yomorai/credentials.json`. |
| `TLA_TOOLS_JAR` | Optional path of the TLA+ tools for the contributor check in `doctor`. |

## Files

| Path | Content |
| --- | --- |
| `yomorai.config.yaml` | Repository configuration. |
| `.yomorai/project.json` | `{ "repository": "owner/name", "url": "<deployment>" }`. |
| `.yomorai/data/` | Local reviews: `yomorai.sqlite` and `evidence/`. |
| `~/.config/yomorai/credentials.json` | API tokens by deployment origin, mode 0600. A file readable by other users is refused. |

## For tests and other hosts

`buildProgram(io)` and `runCli(argv, io)` in `src/program.ts` run commands
in-process with injected streams, environment, working directory and `fetch`.
`normalizeFindings` in `src/parity.ts` removes generated identifiers,
timestamps and measured durations from findings so that two hosts of the
engine can be compared. `src/testing.ts` is a small server that answers with
the shapes of the API contract.
