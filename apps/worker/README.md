# Yomorai Worker

The Cloudflare deployment of Yomorai: one Worker that receives GitHub webhooks, serves the HTTP API and the dashboard, and runs reviews. Everything runs in your own Cloudflare account and talks to your own GitHub App.

## What is in here

| File | What it does |
|---|---|
| `src/index.ts` | The Worker. `fetch` serves `/api/*`, `/webhooks/github`, `/auth/*` and `/healthz` through `@yomorai/api`, and everything else from the dashboard's static assets. `scheduled` runs evidence retention. |
| `src/repo-agent.ts`, `src/repo-core.ts` | `RepoAgent`, one Durable Object per repository. It is the only writer of review state, approvals and publication decisions. Each change is written to the object's storage in the same turn and then copied to D1. |
| `src/ledger.ts`, `src/ledger-core.ts` | `LedgerObject`, one Durable Object per GitHub App installation. It holds the budget ledger, so reservations for a shared budget are made one at a time. |
| `src/workflow.ts`, `src/review-run.ts` | `ReviewWorkflow`, one Workflow instance per review. It reads the configuration from the default branch, gathers the pull request and its source, and runs the engine. A retried step resumes at the first unfinished stage. |
| `src/webhook.ts` | Webhook intake. The signature is verified before the body is parsed. |
| `src/host.ts`, `src/session.ts` | The API's host on Cloudflare, and dashboard sign-in through GitHub. |
| `src/perf-container.ts` | `PerfRunner`, the Durable Object that runs the Lighthouse container. |
| `src/selftest.ts`, `src/selftest-review.ts`, `src/selftest-models.ts` | The operator self-test behind `SELFTEST_TOKEN`: `GET /healthz/deep`, `POST /healthz/review` and `GET /healthz/review/<id>` (a full review of two given origins without GitHub), and `POST /healthz/models` (live model parameter check). See [self-hosting](../../docs/self-hosting.md#operator-self-test). |
| `src/placement.ts`, `src/placement-probe.ts` | Location hints for the Durable Objects and Workflow instances the deployment creates, and the operator placement check `GET /healthz/placement` with its one-step `PlacementProbeWorkflow`. See [self-hosting](../../docs/self-hosting.md#placement). |

## Bindings

Declared in `wrangler.jsonc`.

| Binding | Kind | Used for |
|---|---|---|
| `DB` | D1 database | Reviews, findings, evidence records, usage, the audit log, configuration versions, API token hashes and encrypted authentication profiles. Replace `database_id` with your database's id. |
| `EVIDENCE` | R2 bucket | Evidence objects under `evidence/sha256/<hash>`, written once. Prepared review inputs are kept under `review-inputs/` while a review runs. |
| `BROWSER` | Browser Run | The browsers that open production and preview. |
| `AI` | Workers AI | Only for a repository that configures a `workers-ai` model while no `CLOUDFLARE_API_TOKEN` is set. |
| `REPO_AGENT` | Durable Object (`RepoAgent`, SQLite) | Review state per repository. |
| `LEDGER` | Durable Object (`LedgerObject`, SQLite) | Budget ledger per installation. |
| `PERF_RUNNER` | Durable Object with a container (`PerfRunner`) | The Lighthouse runner built from `apps/perf-runner/Dockerfile`. |
| `BATCH_RUNNER` | Durable Object (`BatchRunner`, SQLite, stores nothing) | One per scenario batch of a review, so each batch's screenshots and DOM snapshots are not held in the review Workflow's isolate. An existing deployment adds it with a new migration tag. |
| `REVIEW_WORKFLOW` | Workflow (`ReviewWorkflow`) | One instance per review. |
| `PLACEMENT_PROBE` | Workflow (`PlacementProbeWorkflow`) | One step that reports where Workflow steps run; started only by `GET /healthz/placement`. |
| `ASSETS` | Static assets | The built dashboard (`apps/web/dist`). Build it before deploying. |
| cron `17 3 * * *` | Trigger | Daily retention run: evidence past its retention period is deleted and the deletion is audited. |

`nodejs_compat` is enabled because `@cloudflare/playwright` requires it. `keep_names` is enabled because the Agents SDK routes workflow callbacks by class name.

## Variables

Set in `wrangler.jsonc` under `vars`. None of them is secret.

| Variable | Meaning |
|---|---|
| `DASHBOARD_URL` | Public URL of this deployment. Used for links in check runs and comments. Empty: the origin the Worker was reached at (the GitHub webhook delivery, or the dashboard request that approved the review), for example `https://yomorai.<account>.workers.dev`. Set it to pin one origin when the Worker answers on several. |
| `CORS_ORIGINS` | Comma-separated origins allowed to call the API from another origin. Empty means same-origin only. |
| `CLOUDFLARE_ACCOUNT_ID` | Needed only when a `workers-ai` model is reached over REST with `CLOUDFLARE_API_TOKEN`. It is also the only account the token is sent to (MODEL-019). |
| `MODEL_ENDPOINTS` | Endpoints (URL prefixes, comma-separated) a model key may be sent to besides its provider's default, for example `https://openrouter.ai/api/v1`. Never extends `CLOUDFLARE_API_TOKEN` or `DEEPSEEK_API_KEY`. Empty: an `openai-compatible` model is refused until its endpoint is listed ([models](../../docs/models.md#where-keys-go)). |
| `MODEL_KEY_NAMES` | Secret names beyond `DEEPSEEK_API_KEY`, `MODEL_API_KEY` and `CLOUDFLARE_API_TOKEN` that hold model keys (comma-separated), for a configuration's `apiKeySecret`. No other name resolves as a model key; a deployment secret never does. |
| `PERF_RUNNER_URL` | Base URL of a performance runner hosted elsewhere. Empty means the container is used. |
| `LANGFUSE_BASE_URL` | Langfuse host, for example `https://us.cloud.langfuse.com`. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Full OTLP/HTTP traces URL of any OpenTelemetry backend. |
| `LANGFUSE_SAMPLE_RATE` | Share of reviews whose trace and scores are exported, 0 to 1. Empty: 1. Decided per review, for Langfuse and OTLP alike ([observability](../../docs/observability.md#limits-sampling-and-content)). |
| `YOMORAI_TRACE_CONTENT` | `full` (empty), `metadata` (no prompt, completion, page or pull-request text) or `none` (nothing is exported). |
| `YOMORAI_PROFILE_KEY_VERSION` | Label stored with each encrypted authentication profile. Change it when you rotate the key. |
| `YOMORAI_LOCATION_HINT` | Location hint (`wnam`, `enam`, `weur`, `eeur`, `apac`, `oc`, `apac-ne`, `apac-se`) for the Durable Objects and Workflow instances the deployment creates. Empty: the region D1 reports serving from. Existing objects never move ([placement](../../docs/self-hosting.md#placement)). |
| `BROWSER_ACCOUNT_LIMIT` | The account's Browser Run concurrency (Workers Paid: 200, Free: 3). Default 3. |
| `BROWSERS_PER_REPOSITORY` | Remote browsers one repository may hold at once, never above `BROWSER_ACCOUNT_LIMIT`. Default 12 (measured on Workers Paid; with the Free plan's limit of 3, 3). A review fans its scenario batches out up to this many at once, down to one scenario per browser (BROWSER-016); on Workers Paid 12 lets the second wave of a typical review (12 interaction scenarios) run all at once. Browser time is billed per browser-hour, and Browser Run bills concurrent browsers above 10 (monthly average) separately. |
| `BROWSER_LAUNCH_INTERVAL_MS` | Least time between two new browser launches of one repository, so a wide fan-out stays under Browser Run's 3 new browsers per second. Default 400. Warm sessions are reconnected without a launch. |
| `CONTEXTS_PER_BROWSER` | Contexts per remote browser, at most 8. Default 4. |

## Secrets

Set each with `wrangler secret put <NAME>`. None belongs in `wrangler.jsonc` or in the repository.

| Secret | Needed | What it is for |
|---|---|---|
| `GITHUB_APP_ID` | Always (or created by `/setup`) | Id of your GitHub App. Used to sign the App's tokens. |
| `GITHUB_APP_PRIVATE_KEY` | Always | The App's private key (PEM). Exchanged for short-lived installation tokens, which read pull requests and publish check runs and comments. |
| `GITHUB_WEBHOOK_SECRET` | Always | Verifies the `X-Hub-Signature-256` of every webhook delivery. A delivery that does not verify is answered 401 and audited. |
| `GITHUB_CLIENT_ID` | Always | Client id of the same GitHub App, for dashboard sign-in. |
| `GITHUB_CLIENT_SECRET` | Always | Client secret for the sign-in code exchange. |
| `SESSION_SECRET` | Always | At least 32 random characters. The dashboard's session cookie is encrypted and authenticated with a key derived from it. Changing it signs everyone out. |
| `YOMORAI_PROFILE_KEY` | For authentication profiles | 64 hex characters (32 bytes). Encrypts stored credentials and browser storage states with AES-256-GCM. Without it, authentication profiles cannot be saved or used. |
| `DEEPSEEK_API_KEY` | For a `deepseek` model | API key of the DeepSeek model a repository configures. |
| `MODEL_API_KEY` | For an `openai-compatible` model | API key for that endpoint. A model role can name another secret with `apiKeySecret`; set that secret under the name it gives. |
| `CLOUDFLARE_API_TOKEN` | Optional | Reaches Workers AI over REST. Without it, a `workers-ai` model uses the `AI` binding. |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | Optional | Export one trace per review to Langfuse (with `LANGFUSE_BASE_URL`). |
| `OTEL_EXPORTER_OTLP_HEADERS` | Optional | `name=value` pairs, comma-separated, sent with OTLP exports (for example an authorization header). |
| `PERF_RUNNER_TOKEN` | For performance analysis | At least 16 characters. The bearer token the performance runner requires; the Worker passes it to the container as `RUNNER_TOKEN`. Without it performance is reported as not measured. |
| `SETUP_TOKEN` | One-click deploy only | Exactly 64 lower-case hex characters (`openssl rand -hex 32`). Opens the setup page (`/setup`) that creates the GitHub App while none is configured. Remove it after the setup. |
| `YOMORAI_CREDENTIALS_KEY` | One-click deploy only | 64 hex characters (32 bytes). Encrypts the GitHub App credentials the setup page stores in D1 (AES-256-GCM). Without the same key they cannot be read. |
| `SELFTEST_TOKEN` | Optional | Enables the operator self-test routes (`/healthz/deep`, `/healthz/placement`, `/healthz/review`, `/healthz/models`). Unset: they answer 404. |

With no trace destination set, no trace data leaves the deployment.

## Configuration of a repository

The Worker reads `yomorai.config.yaml` (or `.yml`, `.json`, `.github/yomorai.yaml`) from the repository's **default branch**. If there is no file, the configuration saved in the dashboard applies. A pull request's own branch is never read, so a pull request cannot change the policy that governs it. A file that is in force is also stored as a configuration version, so the dashboard shows what applies.

## Deploy

1. Create the D1 database and the R2 bucket, and put the database id in `wrangler.jsonc`.
2. Apply the database migrations: `wrangler d1 migrations apply yomorai --remote` runs the files in `migrations/` that the database has not had yet, one per schema version (`0001_initial.sql`, `0002_spend_ledger.sql`, `0003_app_credentials.sql`, `0004_report_summaries.sql`, `0005_query_indexes.sql`; listed by `yomorai init --cloudflare`). The Worker answers 503 `schema_out_of_date` on API routes until the schema is current.
3. Build the dashboard: `pnpm --filter @yomorai/web build`.
4. Set the secrets listed above.
5. From this directory: `wrangler deploy`. Building the container image needs Docker; `--containers-rollout=none` deploys the Worker without it, and performance analysis then needs `PERF_RUNNER_URL`.
6. Point the GitHub App's webhook URL at `https://<your worker>/webhooks/github` and its callback URL at `https://<your worker>/auth/github/callback`.

To check that the Worker bundles without deploying anything:

```sh
wrangler deploy --dry-run --outdir /tmp/yomorai-worker --containers-rollout=none
```

## Limits to know about

- A review whose scenario needs a human-assisted sign-in fails on this deployment: the remote live-view channel for it is not implemented in this release.
- A `PUT` of configuration from the dashboard applies at once, but a configuration file on the default branch takes over again at the next webhook.
- Dashboard event streams follow a review through D1 and update within about two seconds.
