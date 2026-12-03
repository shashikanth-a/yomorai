# CLI reference

The `yomorai` command runs reviews locally with the same engine as a
deployment (local Chromium, SQLite and an evidence folder), or drives a
deployment's API with `--remote`. Source: `apps/cli/src/commands/`.

```sh
npx yomorai <command> [flags]                  # or, from a clone: node apps/cli/src/bin.ts
```

Below, `yomorai` stands for either. Every command accepts `--help` and
`--json`. Human-readable output goes to stdout, progress and diagnostics to
stderr. With `--json`, an error is printed as
`{ "error": { "code", "message", "retryable" } }` (codes: [Troubleshooting](troubleshooting.md)).
Values of environment variables whose names end in `TOKEN`, `SECRET`,
`PASSWORD`, `API_KEY` or `PRIVATE_KEY`, and a token given with `--token`, are
replaced by `[REDACTED]` in all output.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success. For `review`: completed with no confirmed regression or unintended change at or above `report.failOn`. |
| 1 | `review`: such findings exist (remote: the conclusion is `failure`). `doctor`: a check failed. `evidence export`, `evidence verify`, `audit verify`: verification failed. |
| 2 | Configuration, input or authorization error: invalid configuration, unknown review, missing or rejected token, refused approval, unknown flag. |
| 3 | Incomplete: the review failed, was cancelled, exhausted its budget, or (remote) is waiting for approval; the deployment could not be reached; or the review compared no page in both environments. `audit verify` and `spend`: the audit log or spend ledger was still being written while it was checked, so not all of it could be verified (nothing was found wrong; run it again). A partial review that compared some pages exits by its findings. The report's "Exit code" line always matches. |

Errors with the codes `invalid_config`, `invalid_input`, `not_authorized`,
`not_found` and `origin_not_allowed` exit 2; every other error exits 3.

## Setting up

### `yomorai init`

```sh
yomorai init [--dir <dir>] [--force] [--repo owner/name]
```

Writes a commented starter `yomorai.config.yaml` and `.yomorai/project.json`,
and says what it detected and where from. Refuses to overwrite an existing
configuration without `--force` (exit 2).

- **A Cloudflare Pages project** is detected from a
  `wrangler pages deploy ... --project-name <name>` in the `package.json`
  scripts, or from `pages_build_output_dir` in `wrangler.toml` (or
  `wrangler.json[c]`). The configuration then has `cloudflare-pages` discovery
  for that project and the preview origin `https://*.<project>.pages.dev`.
  `wrangler pages project list --json`, when Wrangler is installed and signed
  in and answers within 20 seconds, gives the project's real `pages.dev` host and its custom domains, which
  become the production origins (the `pages.dev` host when there is none).
  The account id comes from the Wrangler configuration or
  `CLOUDFLARE_ACCOUNT_ID`. The Worker needs the secret `CLOUDFLARE_API_TOKEN`
  for Pages discovery. A preview pattern directly on a shared hosting domain
  (`https://*.pages.dev`) is refused; the project's own subdomain is used.
- **Anything not detected** stays a placeholder marked `# EDIT`
  (`https://app.example.com`, `EDIT-your-cloudflare-account-id`); `doctor`
  warns while one is left.
- **Trust:** the configuration sets `trust.autoApproveAuthors: write`, so pull
  requests from the repository's own branches by authors with write access
  start without a separate approval.

```sh
yomorai init --cloudflare [--dry-run | --run] [--name <name>] [--worker-url <url>] [--yes]
```

Walks through a self-hosted installation, step by step: D1 database, R2
bucket, the three secrets the Worker needs before its setup page, model keys,
migrations, deploy, the setup page, `doctor`. `--dry-run` prints the GitHub App
manifest and every command and runs nothing. Otherwise (`--run` says so
explicitly) `--worker-url` is required, the manifest is written to
`.yomorai/github-app-manifest.json` (the setup page posts the same one), and
each step that creates a cloud resource asks before it runs (`--yes` answers
yes). A failed step stops the walk-through with exit 3. `--name` (default
`yomorai`) names the Worker, database and GitHub App.

`SETUP_TOKEN`, `SESSION_SECRET` and `YOMORAI_CREDENTIALS_KEY` are generated
(32 bytes from the operating system's random source, as hex) and passed to
`wrangler secret put` on stdin; no value is printed or put in an argument.
Copies of the setup token and the credentials key are kept in
`~/.config/yomorai/<name>/setup-token` and `credentials-key` (or under
`$XDG_CONFIG_HOME`), mode 0600 in a 0700 directory; running the step again
reuses them, so the key that sealed stored credentials is never replaced. At
the end it prints the setup URL and the command that copies the token
(`pbcopy`, `xclip` or `Set-Clipboard`). The steps are listed in
[Self-hosting](self-hosting.md#guided-installation).

### `yomorai deploy-config`

```sh
yomorai deploy-config [--template apps/worker/wrangler.jsonc] [--values apps/worker/wrangler.values.jsonc] [--out apps/worker/wrangler.deploy.jsonc] [--check]
```

Writes a deployment's Wrangler configuration from the committed
`wrangler.jsonc` and a local, uncommitted file of its own values (both
`wrangler.values.jsonc` and `wrangler.deploy.jsonc` are in `.gitignore`):

```jsonc
{
  "databaseId": "<what wrangler d1 create printed>",
  "accountId": "<optional>",
  "name": "<optional Worker name>",
  "container": true,                       // false: no Lighthouse container and no PERF_RUNNER binding
  "vars": { "YOMORAI_PLAN": "paid" },      // plain variables over the template's; secret-like names are refused
  "durableObjectMigrations": [ ... ]       // the migrations this deployment applied, when they differ from the template's
}
```

A deployment created before a Durable Object class existed has its own
migration history. It is kept as it is, and a class the template binds that
the history never creates is appended as a new migration (the output says
which; record it in the values file once deployed). Without a values file, the
values of an existing `wrangler.deploy.jsonc` (ids, variables that differ from
the template, migrations) are written to one first. `--check` writes nothing
and exits 1 when the file is stale or drifts from the template. Deploy with
`wrangler deploy --config wrangler.deploy.jsonc` in `apps/worker`.

### `yomorai connect`

```sh
yomorai connect --repo owner/name [--url <deployment>] [--token <token>]
```

Links the working directory to a repository and optionally a deployment
(`.yomorai/project.json`). With `--url`, the token (from `--token` or
`YOMORAI_TOKEN`) is first checked against `GET /api/me`; a token given with
`--token` is stored in `~/.config/yomorai/credentials.json` with mode 0600. A
credentials file readable by other users is refused.

### `yomorai doctor`

```sh
yomorai doctor [--config <path>] [--url <deployment>]
```

Checks, each `PASS`, `WARN` or `FAIL` with a reason:

| Check | Fails when |
|---|---|
| `node` | Node is older than 22.5 (the built-in SQLite module is needed) |
| `config` | the configuration is invalid (a missing file, placeholder `example.com` origins and the placeholder Cloudflare account id are warnings) |
| `chromium` | Playwright's Chromium does not launch |
| `lighthouse` | never; a warning when performance measurement is unavailable |
| `model:visual`, `model:reasoning` | a configured model's key is not set, the provider is unreachable, the model is not offered, or it cannot return JSON (and, for `visual`, accept an image). Nothing is substituted. |
| `tracing` | a configured trace destination is unreachable |
| `deployment` | the linked deployment is unhealthy or its database schema is behind |
| `worker-config` | `apps/worker/wrangler.jsonc` (or `YOMORAI_WRANGLER_CONFIG`) lacks the CPU limit (only in a checkout) |
| `deploy-config` | `apps/worker/wrangler.deploy.jsonc` (or `YOMORAI_DEPLOY_CONFIG`) lacks a `run_worker_first` path, a binding or a Durable Object class the template requires, or still has the placeholder database id; each difference is named (only when the file exists) |
| `java`, `tla-tools` | never (optional, for contributors running `pnpm tlc`) |

Exit 0 when no check failed; warnings do not fail.

## Reviewing

### `yomorai review` (local)

```sh
yomorai review --production <url> --preview <url> [flags]
```

| Flag | Meaning |
|---|---|
| `--production <url>`, `--preview <url>` | The two deployments. `https`, or `http` on `localhost` / `127.0.0.1`; no credentials in the URL. Their origins are added to the allowlists for this run, and the output says so. |
| `--pr <n>` with `--repo owner/name` | Read the pull request (title, description, diff, source files) from GitHub when `GITHUB_TOKEN` is set. Without it the intent is unknown, and the output says so. `--repo` defaults to the linked project. |
| `--categories <list>` | Only these of `visual,dom,accessibility,functional,performance,runtime`; the others are reported `not_requested`. |
| `--routes <list>` | Only these routes, e.g. `/,/pricing`. A route named here is visited even when the change is not known to affect it. |
| `--viewports <list>` | Only these viewport profiles. |
| `--config <path>` | Configuration file. Default: `yomorai.config.yaml`, `.yml`, `.json` or `.github/yomorai.yaml` in the working directory; without one, a minimal built-in configuration is used and noted. |
| `--data-dir <dir>` | Where reviews and evidence are stored (default `.yomorai/data`). |
| `--no-models` | Call no model. Otherwise configured models are used when their API keys are in the environment; a model whose key is missing is skipped and noted. |
| `--html <file>` | Also write the report as HTML. |
| `--trace` | Export a trace to the destination configured in the environment ([Observability](observability.md)). |
| `--json` | One JSON document: `reviewId`, `repository`, `branch`, `commit` (`author`, `subject`), `status`, `exitCode`, `failedStage`, `conclusion`, `partial`, `partialReasons`, `failOn`, `categories`, `intent`, `findings`, `failingFindingIds`, `evidenceGaps`, `allowlisted`, `notes`, `costUsd`, `spend` (the review's spend view). |

A local review is named after what git reports in the working directory: the
repository from the `origin` remote (`owner/name`, from an https or ssh URL on
GitHub or another host; without a remote, `local/<directory>`), the branch, and
the head commit's subject and author. The dashboard and the reports show these
where a pull request would show its number, title and author. `--repo` or the
linked project's repository takes precedence over the remote. Git is only read;
on a detached HEAD there is no branch, and before the first commit no subject
or author. Reviews recorded by earlier versions under `local/review` stay
readable: `yomorai serve` lists that repository read-only beside the current
one, and `--repo local/review` reaches it from `spend` and `memory`.

When the review finishes, its estimated cost is printed: the total, by
category, by model and by stage, the price table and its date, and the
statement that the amounts are estimates and the provider's billing is
authoritative. `yomorai spend <review-id>` shows it again.

The production guard is the same as in a deployment. Authentication profiles
are not used by `yomorai review`. When nothing confirms the preview's commit
(no `environments.preview.readiness.buildIdPath`, or it returned no SHA), the
output notes that the preview's commit is unverified; a deployment refuses a
`static` preview without `buildIdPath`.

### `yomorai review --remote`

```sh
yomorai review --remote --pr <n> [--repo owner/name] [--url <deployment>]
```

Asks the deployment to review the pull request and follows its events until
it finishes or waits for a person. A pull request that needs approval prints
the `yomorai approve` command for it and exits 3. When the head's review has
finished, the request reviews the commit again as a new review; while one is
waiting, queued or running, it follows that one. The Cloudflare deployment
accepts only `prNumber`: passing `--production`, `--preview`, `--categories`,
`--routes` or `--viewports` with `--remote` is refused with `invalid_input`,
because a deployment takes these from the repository configuration.

## Reading results

Each of these reads the local data directory, or the deployment with
`--remote` (and `--url`). Shared flags: `--remote`, `--url <deployment>`,
`--data-dir <dir>`, `--json`.

| Command | What it does |
|---|---|
| `yomorai status <review-id>` | State, stages, failure and finding counts. |
| `yomorai findings <review-id> [--severity a,b] [--classification a,b]` | Lists findings. With `--json`, an array that validates against the `Finding` schema. |
| `yomorai evidence export <review-id> --out <file.tar>` | Writes the review, its findings and its evidence to one archive with a manifest of SHA-256 hashes, then reads it back and checks every hash. Exit 1 on a mismatch. |
| `yomorai evidence verify <file.tar>` | Rechecks the hashes of an archive. Exit 1 on a mismatch. |
| `yomorai tests generate <review-id> [--out <dir>] [--export files\|patch\|pull-request] [--branch <name>]` | Lists the review's Playwright test candidates. `--export` writes the **approved** candidates only, as files (default directory `tests/yomorai`), a patch, or (with `--remote`) a pull request on a new branch. |
| `yomorai approve <pr-or-review-id> --sha <sha> [--repo owner/name]` | Approves the review of exactly that commit (at least 7 hex characters, matched against the current head only). Exit 2 with the reason when refused. |
| `yomorai audit verify` | Recomputes the audit hash chain. Exit 1 and the position of the first break when a record was changed, removed or reordered. Exit 3 and "still being written", with the last record verified, when records kept being appended faster than the walk could reach them (a review is writing); nothing is known to be wrong. With `--remote`, the API token needs the `approve` scope, and the deployment reuses one verification for ten minutes. |
| `yomorai spend [review-id] [--period YYYY-MM\|YYYY-MM-DD] [--installation] [--repo owner/name]` | Estimated spend from the spend ledger: of one review (by category, model and stage, with its model calls), or of the repository (or the whole installation) for a month or a day. Names the price table and its date and says the amounts are estimates. Exit 1 when the ledger fails its integrity check. Exit 3 and "still being written" when entries kept being appended while it was checked (a review is running); the totals are shown but not verified. |
| `yomorai memory list [--repo owner/name]` | Repository memory: remembered differences and noise masks (active, expired, removed, with who created them and when they expire), and proposed masks waiting for a maintainer. |
| `yomorai memory remember <review-id> <finding-id> [--kind accepted_baseline] [--days 30]` | Remembers a finding as an accepted difference (`--kind accepted_baseline`) or a noise mask (`--kind noise_mask`) for its route, viewport and fingerprint, for `--days` (default 30, at most 180). A deterministic failure is refused (`deterministic_failure_not_acceptable`). |
| `yomorai memory accept <candidate-id> [--days 30]` | Accepts a proposed noise mask; until then it applies to nothing. |
| `yomorai memory renew <entry-id> [--days 30]` | Extends an entry from now. |
| `yomorai memory remove <entry-id>` | Removes an entry. Locally the person running these commands owns the data and acts as maintainer; with `--remote` the deployment checks maintainer permission and audits every action. |

## Serving the local data

```sh
yomorai serve [--port <n>] [--host <h>] [--data-dir <dir>] [--config <path>]
```

Starts the HTTP API (the same API a deployment serves) for the local data
directory, on `127.0.0.1:4319` by default (`--port 0` picks a free port), and
prints its URL and an API token generated for this run.

## For coding agents and new machines

### `yomorai mcp`

```sh
yomorai mcp
```

Starts the MCP server on stdio, for coding agents (`npx -y yomorai mcp` in an
agent's MCP configuration). `YOMORAI_URL` and `YOMORAI_TOKEN` select the remote
backend; otherwise reviews run locally. Tools and safety: [MCP server](mcp.md).

### `yomorai install-browser`

```sh
yomorai install-browser [--with-deps]
```

Installs the Chromium build that the Playwright version Yomorai runs with
expects; once per machine. `--with-deps` also installs Chromium's system
libraries on Linux. A plain `npx playwright install` may install the build of
another Playwright version, which Yomorai then cannot launch.

## Environment variables

| Variable | Used for |
|---|---|
| `YOMORAI_URL` | Deployment URL for remote mode (after `--url`, before the project file) |
| `YOMORAI_TOKEN` | API token for remote mode (before the credentials file) |
| `GITHUB_TOKEN`, `GITHUB_API_URL` | Reading a pull request for `review --pr` |
| `DEEPSEEK_API_KEY`, `MODEL_API_KEY`, `CLOUDFLARE_API_TOKEN` with `CLOUDFLARE_ACCOUNT_ID`, or the name in `apiKeySecret` | Model keys |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL`, or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | Trace destination for `--trace` |
| `LANGFUSE_SAMPLE_RATE`, `YOMORAI_TRACE_CONTENT` | Share of reviews traced (0 to 1, default 1) and trace content (`full`, `metadata` or `none`) for `--trace`; shown by `doctor` ([observability](observability.md#limits-sampling-and-content)) |
| `XDG_CONFIG_HOME`, `HOME` | Location of `yomorai/credentials.json` |
| `TLA_TOOLS_JAR` | Path of the TLA+ tools for the contributor check in `doctor` |

## Files

| Path | Content |
|---|---|
| `yomorai.config.yaml` | Repository configuration ([reference](configuration.md)) |
| `.yomorai/project.json` | `{ "repository": "owner/name", "url": "<deployment>" }` |
| `.yomorai/data/` | Local reviews: `yomorai.sqlite` and `evidence/` |
| `~/.config/yomorai/credentials.json` | API tokens by deployment origin, mode 0600 |

## Local reviews and approval

A local review goes through the same coordinator as a deployment: the review
is created for the commit, approved by the local user (recorded in the audit
log as approver), and published to the local store only if the commit is
still current. When the preview reports its commit on the configured
`buildIdPath`, that commit is recorded; otherwise a local run identifier is
used.
