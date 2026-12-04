# Self-hosting on Cloudflare

A deployment is one Worker in **your** Cloudflare account, talking to **your**
GitHub App. Nothing is operated by Yomorai. This page lists every resource,
permission and secret, and how to install, check, upgrade and roll back.

> **Read first.** The deployment has reviewed a live pull request of a real
> repository end to end on a Workers Paid account, GitHub side included. Some
> parts have not run on a deployment yet: the Lighthouse container,
> pre-capture and authenticated scenarios among them. See [Status](status.md).

## One-click deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/shashikanth-a/yomorai/tree/deploy)

The button deploys the `deploy` branch: a self-contained package that
`scripts/build-deploy.ts` builds from `main` (the CI workflow
`deploy-branch.yml` rebuilds it on every push). It holds the bundled Worker,
the dashboard, the D1 migrations and a Wrangler configuration; no sources.
It needs the Workers Paid plan (the CPU limit, Browser Run concurrency).

**What the button does in your account.** It asks for three secrets
(`.dev.vars.example` describes each; generate each with
`openssl rand -hex 32`):

| Secret | Purpose |
|---|---|
| `SETUP_TOKEN` | Opens the setup page while no GitHub App is configured; exactly 64 lower-case hex characters (`openssl rand -hex 32`). Remove it after the setup. |
| `SESSION_SECRET` | Encrypts the dashboard sign-in cookie. |
| `YOMORAI_CREDENTIALS_KEY` | 64 hex characters: encrypts the GitHub App credentials stored in D1. Keep a copy; without it they cannot be read. |

Then it creates the D1 database (`DB`) and the R2 bucket (`EVIDENCE`) and
writes their ids into the copied repository, runs the package's `deploy`
script (`wrangler d1 migrations apply DB --remote && wrangler deploy`) and
deploys. `wrangler deploy` itself creates the Durable Object classes
(`REPO_AGENT`, `LEDGER`, `BATCH_RUNNER`, from the configuration's
migrations) and the Workflow `REVIEW_WORKFLOW`; the button does not provision
Workflows, but nothing has to exist beforehand. `BROWSER` (Browser Run) and
`AI` (Workers AI) are bindings to account services. No KV namespace is used.

**The setup page.** Open `https://<your worker>/setup`:

1. Enter `SETUP_TOKEN`. It must be exactly 64 lower-case hex characters, the
   output of `openssl rand -hex 32`; generate it with that command. The
   Worker compares it in constant time and sets a
   60-minute HttpOnly, Secure, SameSite=Lax cookie that holds a MAC, not
   the token. (Lax, so that GitHub's redirect back to the Worker carries it;
   the `state` below protects that redirect, and form posts from other sites
   are refused.)
2. Choose the App's name and, optionally, an organization. The page posts the
   default manifest (the permissions and events below; webhook
   `/webhooks/github`, sign-in callback `/auth/github/callback`) to GitHub,
   with a `state` bound to your setup cookie. The cookie is issued again at
   this point, so you have an hour from creating the App on GitHub. A session
   lasts at most two hours from entering the token; with less than an hour
   of that left, the page asks for the token again.
3. Create the App on GitHub. GitHub sends you back to
   `/setup/github/callback`; the Worker checks the `state`, exchanges the
   one-hour code for the App's id, private key, webhook secret and OAuth
   client, and stores them in the `app_credentials` table, encrypted with
   AES-256-GCM under `YOMORAI_CREDENTIALS_KEY` (a random IV per record, the
   record name as authenticated data). The creation is
   audited.
4. Install the App on your repositories and sign in to the dashboard.

From then on every `/setup` route answers 404. The five App values come from
one source, never a mix of two Apps: when `GITHUB_APP_ID` and
`GITHUB_APP_PRIVATE_KEY` are Worker secrets (see [Secrets](#3-secrets)), all
five come from the secrets and nothing stored is read; otherwise all five come
from the stored record, and any other App secret you set is ignored. While
some but not all App secrets are set and no App is stored, `/setup` says so
and does not open: set all five, or delete them.

Stored values are redacted from the logs and audit records of a Worker
isolate from the moment that isolate has read the stored record (or, on the
setup page, received the credentials from GitHub). An isolate that never
reads the record, such as a repository agent that only coordinates, holds no
stored value to redact; a value that reaches it inside data from another
isolate (an error message) is not redacted there. The failure messages a
review records carry an error's own text, as they always have.

If GitHub created the App but the Worker could not store its credentials,
the page says so and shows the App's id, slug and client id, never a secret:
generate a new private key, webhook secret and client secret on the App's
settings page and set all five values as Worker secrets. If another tab
finished the setup first, the page names both Apps; delete the unused one.
If the database reports a stored App that cannot be read back, the page says
the outcome is unconfirmed: delete nothing, and check as it describes.
Nothing outside `/setup` mentions the setup page. A stored
record that does not decrypt (another key, an altered row) is reported by
`/healthz` and the API as `invalid_config`; it never reopens the setup page.

**Not included.** The Lighthouse container: the button does not provision
Containers, so the package has no container and no `PERF_RUNNER` binding.
Performance is reported as not measured unless you host the runner
elsewhere and set `PERF_RUNNER_URL` and `PERF_RUNNER_TOKEN`
([The performance runner](#8-the-performance-runner)). Model API keys,
`YOMORAI_PROFILE_KEY` and the trace exporters are set later with
`wrangler secret put`, as for any deployment.

**Rotating the credentials.**

- The App's private key or webhook secret: generate new ones on the App's
  GitHub settings page and set them as Worker secrets (`GITHUB_APP_ID`,
  `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_CLIENT_ID`,
  `GITHUB_CLIENT_SECRET`), which take precedence. Or start over: delete the
  stored record with `wrangler d1 execute DB --remote --command "DELETE FROM
  app_credentials"`, set `SETUP_TOKEN` again and create a new App at `/setup`
  (delete the old App on GitHub).
- `YOMORAI_CREDENTIALS_KEY`: there is no in-place rotation. The stored record
  is sealed under the old key, so delete it as above, set the new key, and run
  the setup again.
- A Worker notices a replaced or deleted record within a minute. If the
  database cannot be read, a Worker keeps using the App it read for up to 15
  minutes, so webhooks keep verifying through a short outage.
- The `deploy` branch is rebuilt only from `main`: one job builds the package
  without a write token, another pushes it without running any of its code. Its dependencies are pinned
  by `scripts/deploy-package-lock.json`; after a Wrangler upgrade run
  `pnpm build:deploy --lock`.

## Guided installation

```sh
node apps/cli/src/bin.ts init --cloudflare --dry-run
```

prints the GitHub App manifest and every step without running anything.
With `--run` (the default without `--dry-run`), pass `--worker-url
https://yomorai.<your-subdomain>.workers.dev`; each step that creates a cloud
resource asks first (`--yes` skips the questions). The steps, in order:

1. `wrangler d1 create yomorai` — copy the printed `database_id` into
   `apps/worker/wrangler.jsonc`, or into the values file of
   [`yomorai deploy-config`](#generated-deploy-configuration).
2. `wrangler r2 bucket create yomorai-evidence`.
3. `wrangler secret put` for `SETUP_TOKEN`, `SESSION_SECRET` and
   `YOMORAI_CREDENTIALS_KEY`. Each value is generated (32 random bytes, hex)
   and given to wrangler on stdin; none is printed. Copies of the setup token
   and the credentials key are kept in `~/.config/yomorai/<name>/` (mode
   0600), and a second run reuses them.
4. Model API keys, if you configure models (manual).
5. `wrangler d1 migrations apply yomorai --remote` (see
   [Database schema](#4-database-schema)).
6. `wrangler deploy`.
7. The setup page: open `https://<worker>/setup` and paste the token (the
   command prints the copy command, for example
   `pbcopy < ~/.config/yomorai/yomorai/setup-token`); create the GitHub App
   there, as in [One-click deploy](#one-click-deploy).
8. `yomorai doctor --url <worker url>`.

All `wrangler` commands run in `apps/worker`. The manual equivalent follows.

## 1. GitHub App

Create the App from the manifest that `init --cloudflare` writes to
`.yomorai/github-app-manifest.json`: open
`https://github.com/settings/apps/new` (or
`https://github.com/organizations/<org>/settings/apps/new`) and submit it.
GitHub returns the App id, a private key, the webhook secret and an OAuth
client id and secret. The webhook URL is `https://<worker>/webhooks/github`,
the callback URL `https://<worker>/auth/github/callback`. The App is private.

### Permissions

The default manifest (`appManifest({ variant: 'default' })` in
`packages/github/src/manifest.ts`) requests exactly these:

<!-- BEGIN permissions -->
| Permission | Access | Why |
|---|---|---|
| `checks` | `write` | Publish one check run per reviewed commit, with the approval button. Only GitHub Apps can write checks. |
| `pull_requests` | `write` | Read the pull request, its files and diff; receive `pull_request` events. Comments on pull requests are also listed under this permission. |
| `issues` | `write` | Receive `issue_comment` events (maintainer commands such as `/yomorai approve <sha>`) and create or update the single consolidated review comment. |
| `contents` | `read` | Read the configuration file from the default branch and the source files the route analysis needs. |
| `deployments` | `read` | Find preview deployments of the head commit and receive `deployment_status` events. |
| `metadata` | `read` | Mandatory for every App; also needed to read a collaborator's permission when someone approves. |
<!-- END permissions -->

The `test-export` variant differs only in `contents: write`, which opening a
pull request with exported test candidates requires. Use it only if you want
that; nothing else needs write access to code. Nothing pushes to existing
branches.

### Events

<!-- BEGIN events -->
| Event | Used for |
|---|---|
| `pull_request` | Create reviews; a new head commit supersedes the old review and its approval |
| `issue_comment` | `/yomorai approve <sha>`, `/yomorai review` (a maintainer's request, which approves and starts the review), `/yomorai cancel`, `/yomorai revoke`; an edit of the App's own comment that ticks its approval checkbox (GH-006) |
| `check_run` | The buttons on the check run (**Approve**, **Run again**, **Run review**) and GitHub's **Re-run** of Yomorai's check (`rerequested`) |
| `check_suite` | GitHub's **Re-run all checks** of a commit (`rerequested`): Yomorai reviews the head again |
| `deployment_status` | Learn that a preview deployment became ready |
<!-- END events -->

**An App created from an earlier manifest** (Yomorai 0.0.3 or older) is not subscribed to `check_suite`. A
manifest only applies when an App is created, so enable it by hand: open the
App's settings on GitHub (**Settings → Developer settings → GitHub Apps →
your App → Permissions & events**), tick **Check suite** under *Subscribe to
events*, and save. Until then, **Re-run all checks** does nothing; GitHub's
**Re-run** of the single Yomorai check, the **Run again** button and
`/yomorai review` work without it, since they use `check_run` and
`issue_comment`, which every App has.

## 2. Cloudflare resources and bindings

Declared in `apps/worker/wrangler.jsonc` (Workers Paid plan: Containers and
the higher Browser Run limits need it).

| Binding | Kind | Used for |
|---|---|---|
| `DB` | D1 database | Reviews, findings, evidence records, usage, audit log, configuration versions, API token hashes, encrypted authentication profiles. Replace the placeholder `database_id`. |
| `EVIDENCE` | R2 bucket | Evidence objects at `evidence/sha256/<hash>`, written once; review inputs under `review-inputs/` while a review runs |
| `BROWSER` | Browser Run | The browsers that open production and preview |
| `AI` | Workers AI | Only for a `workers-ai` model when no `CLOUDFLARE_API_TOKEN` is set |
| `REPO_AGENT` | Durable Object `RepoAgent` (SQLite) | One per repository: the single writer of review state, approvals and publication decisions |
| `LEDGER` | Durable Object `LedgerObject` (SQLite) | One per installation: the budget ledger |
| `PERF_RUNNER` | Durable Object with a container `PerfRunner` | The Lighthouse runner, `standard-3`, at most 2 instances |
| `BATCH_RUNNER` | Durable Object `BatchRunner` (SQLite, stores nothing) | One per scenario batch of a review: runs the batch's browser work outside the review Workflow's memory |
| `REVIEW_WORKFLOW` | Workflow `ReviewWorkflow` | One instance per review |
| `PLACEMENT_PROBE` | Workflow `PlacementProbeWorkflow` | One step, started by `GET /healthz/placement` to see where Workflow steps run |
| `ASSETS` | Static assets | The dashboard, built from `apps/web` to `apps/web/dist` |
| cron `17 3 * * *` | Trigger | Daily retention run |

Variables (`vars`, not secret): `DASHBOARD_URL`, `CORS_ORIGINS`,
`CLOUDFLARE_ACCOUNT_ID`, `MODEL_ENDPOINTS`, `MODEL_KEY_NAMES`, `PERF_RUNNER_URL`, `LANGFUSE_BASE_URL`,
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `LANGFUSE_SAMPLE_RATE`,
`YOMORAI_TRACE_CONTENT`, `YOMORAI_PROFILE_KEY_VERSION`, `YOMORAI_LOCATION_HINT`
([placement](#placement)). Each is
explained in [`apps/worker/README.md`](../apps/worker/README.md).
`LANGFUSE_SAMPLE_RATE` (0 to 1, default 1) sets the share of reviews whose
trace is exported, and `YOMORAI_TRACE_CONTENT` (`full`, `metadata` or `none`)
what a trace carries; see [Observability](observability.md#limits-sampling-and-content).

Model keys serve every repository the deployment reviews, so where they may
go is the operator's decision, not a repository's (MODEL-019,
[models](models.md#where-keys-go)):

| Variable | Default | Meaning |
|---|---|---|
| `MODEL_ENDPOINTS` | empty | Endpoints (URL prefixes, comma-separated) a model key may be sent to besides its provider's default (`https://api.deepseek.com`, Workers AI for `CLOUDFLARE_ACCOUNT_ID`). Empty: an `openai-compatible` model is refused, naming the endpoint to add. Never extends `CLOUDFLARE_API_TOKEN` (own account and `models.gateway.id` only) or `DEEPSEEK_API_KEY` (DeepSeek only). |
| `MODEL_KEY_NAMES` | empty | Secret names beyond `DEEPSEEK_API_KEY`, `MODEL_API_KEY` and `CLOUDFLARE_API_TOKEN` that hold model keys, for `apiKeySecret`. No other name resolves as a model key. |

## 3. Secrets

Set each with `wrangler secret put <NAME>` in `apps/worker`. None belongs in a
file. The Worker reads them only from its environment.

| Secret | Needed | Purpose |
|---|---|---|
| `GITHUB_APP_ID` | always | Signs the App's JWT |
| `GITHUB_APP_PRIVATE_KEY` | always | Exchanged for short-lived installation tokens |
| `GITHUB_WEBHOOK_SECRET` | always | Verifies `X-Hub-Signature-256` before a webhook body is parsed |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | always | Dashboard sign-in |
| `SESSION_SECRET` | always | At least 32 random characters; encrypts the dashboard session cookie and signs the [comment's image URLs](#screenshots-in-the-comment). The Worker refuses API requests until it is set. Rotating it ends existing sessions and image URLs. |
| `YOMORAI_PROFILE_KEY` | for authentication profiles | 64 hex characters (32 bytes); AES-256-GCM key for stored credentials |
| `DEEPSEEK_API_KEY` | for a `deepseek` model | Sent only to `https://api.deepseek.com` |
| `MODEL_API_KEY` (or the name in `apiKeySecret`, listed in `MODEL_KEY_NAMES`) | for an `openai-compatible` model | Sent only to an endpoint listed in `MODEL_ENDPOINTS` |
| `CLOUDFLARE_API_TOKEN` | optional | Workers AI over REST, and required for `cloudflare-pages` / `cloudflare-workers` discovery |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `OTEL_EXPORTER_OTLP_HEADERS` | optional | [Trace export](observability.md) |
| `PERF_RUNNER_TOKEN` | for performance analysis | At least 16 characters; passed to the container as `RUNNER_TOKEN`. Without it performance is reported as not measured. |
| `SETUP_TOKEN`, `YOMORAI_CREDENTIALS_KEY` | for the [setup page](#one-click-deploy) | The setup page's token (exactly 64 lower-case hex characters, `openssl rand -hex 32`), and the key of the GitHub App credentials it stores. `init --cloudflare` generates both and `SESSION_SECRET`. |
| `SELFTEST_TOKEN` | optional | Enables the [operator self-test](#operator-self-test) routes. Unset: they answer 404. |

<a id="secrets"></a>Generate random values locally, for example
`openssl rand -hex 32`, and paste them when `wrangler` asks.

## 4. Database schema

The schema is defined in TypeScript (`packages/storage/src/migrations.ts`,
currently version 5) and shared by D1 and local SQLite. The Worker answers
**503 `schema_out_of_date`** on every API and webhook route until the database
is at the version it needs, and `/healthz` reports both versions.

The D1 migrations that `wrangler d1 migrations apply yomorai --remote` runs
(the step `init --cloudflare` lists) are in `apps/worker/migrations`, one file
per schema version: `0001_initial.sql` (version 1), `0002_spend_ledger.sql`
(version 1 to 2), `0003_app_credentials.sql` (version 2 to 3, the GitHub
App credentials the [setup page](#one-click-deploy) stores),
`0004_report_summaries.sql` (version 3 to 4, the summary of each report that
the dashboard's lists read instead of the whole report; reports stored before
it get theirs the first time a list shows them) and `0005_query_indexes.sql`
(version 4 to 5, indexes for the review list filtered by state and for the
configuration in force). They are generated from the TypeScript migrations by
`node_modules/.bin/tsx docs/scripts/d1-schema.ts --write`, and a test fails if
a committed file is stale. Applied in order to local SQLite they create 25
tables and 7 triggers and leave the store at the version the Worker expects.

Wrangler records each file it has applied and applies only the ones it has
not, so the same command both sets up a new database and upgrades one at an
earlier version: a database at version 4 gets `0005_query_indexes.sql`
alone. A file never changes once released; a new schema version adds a file.
After upgrading the Worker, apply the migrations before anything else: until
they are applied the Worker answers 503 `schema_out_of_date` on every API and
webhook route.

`/healthz` (and `GET /healthz/deep`) then report the expected version.

## 5. Deploy

```sh
pnpm --filter @yomorai/web build            # the dashboard assets
cd apps/worker && wrangler deploy
```

Building the container image needs Docker. `wrangler deploy
--containers-rollout=none` deploys without it; performance analysis then needs
`PERF_RUNNER_URL` pointing at a runner hosted elsewhere. To check that the
Worker bundles without deploying:

```sh
wrangler deploy --dry-run --outdir /tmp/yomorai-worker --containers-rollout=none
```

Then install the GitHub App on the repositories to review and add a
`yomorai.config.yaml` to their default branch ([reference](configuration.md)).

### Generated deploy configuration

A hand-deployed Worker usually needs its own Wrangler configuration: the real
`database_id`, the plan's variables and, for a deployment created before a
Durable Object class existed, its own migration history. Keep those values in
`apps/worker/wrangler.values.jsonc` (not committed) and generate
`apps/worker/wrangler.deploy.jsonc` from it and the committed template:

```sh
node apps/cli/src/bin.ts deploy-config      # writes apps/worker/wrangler.deploy.jsonc
cd apps/worker && wrangler deploy --config wrangler.deploy.jsonc
```

Run it after every upgrade: a release that routes a new path to the Worker
(`run_worker_first`), adds a binding or a Durable Object class is then in the
deployed configuration. An existing hand-made `wrangler.deploy.jsonc` is read
once into a values file, its migrations included. `yomorai doctor` (check
`deploy-config`) names every difference in routing, bindings and Durable
Object migrations between the deployed file and the template. See
[`yomorai deploy-config`](cli.md#yomorai-deploy-config).

## 6. Check the installation

```sh
node apps/cli/src/bin.ts doctor --url https://yomorai.<your-subdomain>.workers.dev
```

The `deployment` check calls `/healthz` and fails when the deployment is
unhealthy or its schema is behind. The `model:*` checks probe each configured
model with the keys in **your local** environment, not the Worker's.

### Operator self-test

With the `SELFTEST_TOKEN` secret set, four routes check the deployment from
inside it, before any repository is connected. Each needs
`Authorization: Bearer <SELFTEST_TOKEN>`; without the secret they answer 404.
They read no customer data.

| Route | What it does |
|---|---|
| `GET /healthz/deep` | Database schema version, a write-once evidence write and read-back in R2, and one Browser Run page with the accessibility engine: this deployment's `/healthz/page`, or `?url=<https origin>`. Browser Run has been seen to get 404 from the deployment's own `workers.dev` hostname without the request reaching the Worker; pass `?url=` with another site you control in that case. |
| `POST /healthz/review` | Starts a full review of two origins with a pull request you supply, and answers `202 { reviewId, repository, baseSha, headSha }`. |
| `GET /healthz/review/<id>` | The review's state, per-stage timings, findings, spend by category and stage, and every metered operation (each model call with its tokens, reasoning tokens, latency, status and output limit). |
| `GET /healthz/placement` | Where the Worker, a Workflow step, a `BatchRunner` (one per location hint, reused by later checks) and, with `?repository=owner/name` (a repository with reviews), its `RepoAgent` and its installation's `LedgerObject` run, each with its round trips to D1 and R2 and D1's region, and the location hint in effect. See [Placement](#placement). |
| `POST /healthz/models` | Calls each default Workers AI model (or `{ "models": ["@cf/..."] }`) with every documented reasoning effort and a `json_schema` answer, an image, and a 32-token output limit, and reports what each accepted. |

The review is the real one: the `ReviewWorkflow` runs every stage, on Browser
Run, with the repository's plan-default models (`YOMORAI_PLAN`), the spend
ledger and evidence in R2. Only GitHub is left out: the review belongs to the
reserved repository `yomorai-selftest/<name>`, the token holder is recorded as
the approver, and the report is not published anywhere.

```sh
curl -X POST https://<your-worker>/healthz/review \
  -H "Authorization: Bearer $SELFTEST_TOKEN" -H 'content-type: application/json' \
  -d '{
    "production": "https://example-shop.pages.dev",
    "preview": "https://pr-102.example-shop.pages.dev",
    "routes": ["/", "/products", "/checkout"],
    "viewports": ["desktop-1440", "mobile-390"],
    "pr": { "number": 102, "title": "Tidy footer spacing", "body": "...", "diff": "<git diff output>" }
  }'
```

| Field | Meaning |
|---|---|
| `production`, `preview` | https origins. Both are visited; production only under the production guard. |
| `pr` | `title` and `body` (required), `number`, `labels`, `author`, and the changed files as `diff` (unified diff) or `files`. |
| `routes`, `viewports` | What to review (default `/` at `desktop-1440`). The routes are configured as critical routes. |
| `productionSha`, `previewSha` | The commits the origins serve. Default: read from `buildIdPath` (default `/build-id`). A new `previewSha` with the same production commit is a re-push: it reuses the production-baseline cache. |
| `name` | Reviews under one name share a baseline cache (default `sample`). |
| `source` | Optional source files of the head commit for impact analysis, bounded like a prepared review's. |

The same pull request and head commit cannot be reviewed twice; pass another
`previewSha` or `pr.number`. Model calls and Browser Run time are billed to
your account like any review's, and appear in the spend ledger under the
installation `selftest`.

### Placement

A review's steps call D1 and R2 dozens of times one after another, so they
should run in the region that holds them. D1 sends every query to its primary
([read replication](https://developers.cloudflare.com/d1/best-practices/read-replication/)),
and the database and the R2 bucket stay where they were created. Smart
Placement moves only the Worker's fetch handler, not Durable Objects or
Workflows ([placement](https://developers.cloudflare.com/workers/configuration/placement/)).
A Durable Object is created near the request that first reaches it, unless a
location hint says otherwise, and never moves
([data location](https://developers.cloudflare.com/durable-objects/reference/data-location/));
a Workflow instance is run by a Durable Object of the platform.

So the deployment creates each review's Workflow instance, its batch runners,
and any repository agent or installation ledger it creates from then on with a
location hint (DEPLOYOPS-014):

| `YOMORAI_LOCATION_HINT` | Hint used |
|---|---|
| empty (default) | The region of D1's primary (`served_by_region` of a query in a `first-primary` session), kept per isolate once known. While D1 does not say (or a replica answered), no hint, and D1 is asked again after 30 s. |
| `wnam`, `enam`, `weur`, `eeur`, `apac`, `oc` (or `apac-ne`, `apac-se`) | That one. Set it to D1's region (`wrangler d1 info <name>`, `running_in_region`) to save the one query per isolate. |
| anything else | Ignored and reported by `/healthz/placement`; D1's region is used. |

Check it with the placement check:

```sh
curl -s -H "Authorization: Bearer $SELFTEST_TOKEN" https://<your-worker>/healthz/placement
curl -s -H "Authorization: Bearer $SELFTEST_TOKEN" 'https://<your-worker>/healthz/placement?repository=owner/name'
```

Each component lists the data centre it ran in (`probe.colo`), its fastest and
slowest of three round trips to D1 (`probe.database.minMs`, `maxMs`, with D1's
`region`) and to R2 (`probe.evidence`). Within one region a round trip takes a
few milliseconds; a component more than 50 ms from D1 makes the check report
`ok: false` with a note. The Workflow step is measured by a one-step Workflow,
started by the repository's agent when you name a repository (as review
Workflows are) and by the Worker otherwise; the check deletes each instance
once it has read it (one still running at its deadline is kept a day).

**Existing objects do not move.** A repository's `RepoAgent` holds its
reviews, approvals and browser sessions, and an installation's `LedgerObject`
its budget reservations and spend; neither is recreated or copied. After an
upgrade, every new review's Workflow and batch runners are created near D1,
which is where a review makes most of its calls; an agent or ledger created
before keeps its location, and the placement check shows its round trip. A
repository first reviewed after the upgrade, or a new installation, gets its
agent and ledger near D1.

## 7. Upgrades and rollback

- Upgrade: pull the new release, apply any new migrations, `wrangler deploy`.
  Migrations are ordered and forward-only; each is applied with its
  `schema_version` row in one transaction.
- A Worker whose database is behind refuses to serve (503
  `schema_out_of_date`) rather than run against the wrong schema.
- Rollback: `wrangler rollback` to the previous Worker version. A previous
  version runs against a newer schema only if that schema is not behind what
  it expects (`current >= expected`); migrations within v0.0.x are meant to be
  additive.
- Rotating `YOMORAI_PROFILE_KEY` makes stored authentication profiles
  unreadable; change `YOMORAI_PROFILE_KEY_VERSION` and store the credentials
  again. Changing `SESSION_SECRET` signs everyone out.

## 8. The performance runner

Lighthouse needs Node and a Chrome it controls, so it cannot run in a Worker.
It runs in a container built from `apps/perf-runner/Dockerfile` (Node 26 with
Chromium, unprivileged user), invoked through the `PerfRunner` Durable Object.

- Instance type `standard-3` (2 vCPU, 8 GiB): the smallest that meets
  Lighthouse's guidance of two dedicated cores. One audit at a time.
- `POST /measure` requires `Authorization: Bearer <PERF_RUNNER_TOKEN>` and
  refuses any URL whose origin is not in its `ALLOWED_ORIGINS` (403
  `origin_not_allowed`).
- Settings are Lighthouse's desktop and mobile presets, identical for both
  environments; measurements with different settings are never compared.
- Alternatively host the runner anywhere (`docker run …`, see
  [`apps/perf-runner/README.md`](../apps/perf-runner/README.md)) and set
  `PERF_RUNNER_URL`.
- The option of running Lighthouse against Browser Run over CDP is disabled
  (`CDP_PROVIDER_ENABLED = false`): it has not been verified.

## Repositories without a configuration

A pull request in a repository where the App is installed but which has no
`yomorai.config.yaml` on its default branch (and none saved in the dashboard)
gets one neutral check, **Yomorai is installed but not configured for this
repository**. No review starts. The check carries a suggested configuration
built only from the repository's homepage and its newest GitHub deployments
(the environment names they carry and the URLs of the successful ones); the
environments API is not read. Statuses are read only for the production and
preview deployments the suggestion uses, and one repository's suggestion is
reused for ten minutes, so a busy repository does not read them on every event. Values it cannot know are placeholders marked `EDIT`,
and the suggestion sets `trust.autoApproveAuthors: write`. The check links to
the repository's configuration page in the dashboard, at `DASHBOARD_URL` or,
when that is empty, at the origin the webhook reached the deployment at
(GH-007).

This needs no permission beyond the [manifest's](#permissions)
(`metadata`, `deployments: read` and `checks: write`), and Yomorai never
commits the file: copy it to the default branch yourself. Every event on the
same commit updates the same check; the next commit after the configuration
lands is reviewed as usual.

## Screenshots in the comment

For each finding the comment shows in full (unintended, regressions and
undecided ones, at most ten), the comment embeds a production and a preview
crop of the affected region. The engine cuts them after classification from
the stored screenshots, with every configured mask, redaction selector and
secret-bearing element filled first; a screenshot whose sensitive regions
cannot be determined gets no crop. Crops are stored as `image_crop` evidence
that expires with the screenshot it was cut from.

The Worker serves each crop at
`<dashboard origin>/api/comment-images/<evidence id>/<expiry>/<token>`, the
dashboard origin being `DASHBOARD_URL`'s, or the deployment's own when that is
empty.
The token is an HMAC (keyed from `SESSION_SECRET`) over the id and expiry, so a
URL grants that one image until that time and no other evidence can be reached
by changing it. No sign-in is involved, because GitHub's image proxy fetches
the image anonymously. Any wrong, expired or removed image is the same `404`.
Without `DASHBOARD_URL` or `SESSION_SECRET` the comment has links only, and
`report.commentImages: false` turns images off for a repository.

## Several teams

One deployment serves every repository its GitHub App is installed on: one D1
database and one R2 bucket, with every row tagged by repository, a Durable
Object per repository for its reviews and approvals, browser slots per
repository, and a budget ledger per installation. Its operators (whoever
controls the Cloudflare account) can see every repository's reviews.

When teams must not see each other's reviews, or pay their own bills, each
team runs its own deployment:

- **Its own Cloudflare account and deployment.** `init --cloudflare --name
  <name>` names the Worker, database and bucket; nothing is shared between
  deployments: data, model keys, budgets and spend are each team's own.
- **Its own GitHub App.** A GitHub App has exactly one webhook URL, so one
  App cannot serve two deployments; `init` creates one per deployment from a
  manifest. An organisation can have many Apps; each team installs its own
  **only on its own repositories**.
- **Never two Apps on one repository.** Each deployment knows only its own
  installation and cannot see another one: a repository with two Yomorai Apps
  installed gets two reviews and two comments for every push.
- **The CLI and MCP server per checkout.** `yomorai connect --repo owner/name
  --url <deployment>` records which deployment a checkout talks to.

Each repository's configuration lives in the repository
(`.github/yomorai.yaml`), so moving a repository to another team's deployment
is: uninstall one App, install the other.

## Cost model

Every metered operation reserves its estimated maximum cost against the
review, repository and installation budgets before it starts. When it ends,
what it used is written to the **spend ledger**: one append-only,
hash-chained entry per model call (provider-reported input, cached, output
and reasoning tokens, latency, status, cache use, effort and call profile)
and per other metered operation (browser time, performance-runner time,
stored evidence). The reservation is then settled with exactly the sum of
those entries, so a review's settled total always equals its ledger.
The ledger's hash chain is verified with every spend view; a changed or
removed entry makes the totals report as unverified.

Costs are integer micro-dollars from a dated, versioned price table
(`PRICE_TABLE` in `packages/core/src/pricing.ts`, version `2026-12-04.1`;
its Workers AI rows come from the model catalogue, `packages/schemas/src/models.ts`),
rounded up to the next micro-dollar per entry. A model with no price is
never called: the review fails with `unpriced_operation`. Prices in
`budgets.prices` replace the entries they name, and the version then says so.

| Item | Price | Source (read 2026-12-01 unless noted) |
|---|---|---|
| Browser time | $0.09 per browser-hour | https://developers.cloudflare.com/browser-run/pricing/ (beyond 10 included hours a month) |
| Performance runner time | $0.25 per hour | Containers pricing for `standard-3`, rounded up |
| Evidence storage | $0.015 per GB-month | https://developers.cloudflare.com/r2/pricing/ |
| `@cf/google/gemma-4-26b-a4b-it` | $0.10 / $0.30 per million input / output tokens | https://developers.cloudflare.com/workers-ai/platform/pricing/ |
| `@cf/qwen/qwen3.8-27b` | $0.45 / $3.20 (cached input $0.05) | same |
| `@cf/zai-org/glm-5.3` | $1.40 / $4.40 (cached input $0.26) | same |
| `@cf/deepseek-ai/deepseek-v4.1-flash-1017` | $0.30 / $1.20 (cached input $0.006) | same |
| `@cf/mistralai/mistral-small-3.1-24b-instruct` | $0.351 / $0.555 | same, and https://developers.cloudflare.com/workers-ai/models/mistral-small-3.1-24b-instruct/ (read 2026-12-04) |
| `deepseek-flash` | $0.30 / $1.20 | https://api-docs.deepseek.com/quick_start/pricing |
| `deepseek-v4-pro` | $1.32 / $3.96 | same |
| any other model | no price: refused (`unpriced_operation`) | add it under `budgets.prices` |

**Browser time is metered as Browser Run bills it**: per session, from the
moment it is acquired until it closes, idle time included. Each execution
records the time it kept its browser busy (`browser_seconds`); when the
session closes, one more entry (`browser_session_idle`) records the rest of
its wall time, so a review's browser entries add up to its sessions' billed
time. A session belongs to the review that acquired it and is reused only
between that review's own batches and waves. Once every batch has run, the
review closes all of its sessions (the browser itself, not just the
connection), and `finish` closes any opened since, on success, failure,
cancellation or a budget stop alike. Sessions are acquired with a 60 s
keep-alive, so one that a crashed step leaves open closes within a minute of
its last use. Before this, sessions were only disconnected and kept warm
for 10 minutes; on the measured deployment about 80 to 85% of the billed
browser time was that idle keep-alive. Each new session reserves 4 minutes
of browser time ($0.006 at the default price) before it is acquired; a
budget that cannot cover it stops the review with `budget_exhausted`. The
cost of closing sessions is a cold start: about 1.3 s more before a
review's first execution starts, measured against reviews that could reuse
a previous review's session.

Free allowances (Workers AI's 10,000 neurons a day, Browser Run's included
hours) are noted in the table but never subtracted. Workers AI responses
report tokens, not neurons, so models are priced by token at the dollar
rates the pricing page gives for them. What the table does **not** model:
Browser Run's concurrency charge, the Workers Paid base fee, Workflows,
Durable Object, D1 and R2 operation charges, and DeepSeek's off-peak
discount. **Every amount is an estimate at the dated price table; the
provider's billing is authoritative.** Spend is shown per review (by
category, model and stage, with every model call), per repository and per
installation by day and month: in the API (`/api/reviews/<id>/spend`,
`/api/repos/<owner>/<repo>/spend`), the dashboard (Spend page, cost panel
on a review), the CLI (`yomorai review` prints a summary; `yomorai spend`),
MCP (`get_review_status`), on traces, and in the pull-request comment when
`report.costFooter` is on (off by default). Each view names the price table
version its entries were priced with and that version's own date; a period
whose entries were priced by several versions is shown as mixed versions,
each with its date.

## Default models per plan

[Choosing models](models.md) explains these defaults, how to change them per
repository and how to choose others.

A repository that configures no models uses the defaults of the account's
plan, set with the Worker variable `YOMORAI_PLAN` (`free` or `paid`; unset:
no default models, deterministic analysis only). They are to be confirmed or
replaced by the model bake-off (`verification/evals/bakeoff.ts`); no bake-off
report has confirmed them yet, because it needs live model credentials. The
paid plan's intent, classification and linker defaults have answered in
reviews of a live pull request on a Workers Paid deployment
([Status](status.md#verified-on-cloudflare)); the vision default, Mistral
Small 3.1, has so far been called over Workers AI's REST API only, not in a
deployed review. The dashboard sets a
repository's own models, not these defaults.

| Call site | Free plan | Paid plan |
|---|---|---|
| Vision | `@cf/mistralai/mistral-small-3.1-24b-instruct` (temperature 0.15) | `@cf/mistralai/mistral-small-3.1-24b-instruct` (temperature 0.15) |
| Intent and classification | `@cf/qwen/qwen3.8-27b` (effort `low`, temperature 0) | `@cf/zai-org/glm-5.3` (effort `low`, temperature 0) |
| Intent linker | `@cf/google/gemma-4-26b-a4b-it` (thinking off, temperature 1.0, top-p 0.95, top-k 64) | the same |
| Judge (evaluations) | `@cf/google/gemma-4-26b-a4b-it` | `@cf/deepseek-ai/deepseek-v4.1-flash-1017` (effort `none`, temperature 0) |

Vision moved from `qwen3.8-27b` (paid) and `gemma-4-26b-a4b-it` (free) to
Mistral Small 3.1 on 2026-12-04: on 10 real visual differences it answered
in 3.5 s at the median (Qwen 14.9 s) and 4.9 s at the 95th percentile (Qwen
43.6 s), every answer valid, at about a third of Qwen's cost per call, and it
is on the Workers AI free tier. Each model's sampling is its vendor's
recommendation unless a measurement on Yomorai's own calls chose otherwise;
`openspec/changes/model-defaults-sampling/design.md` has the numbers. A
repository overrides any of it per call site with
`models.profiles.<site>.temperature`, `topP` and `topK`.

Each model's capabilities (image input, structured output, reasoning
control, the sampling fields it accepts) were read from its page under
https://developers.cloudflare.com/workers-ai/models/ on 2026-12-01
(Mistral Small 3.1 on 2026-12-04, with its structured output and sampling
fields checked by live calls) and are recorded in
`packages/schemas/src/models.ts`. `glm-5.3` and
`deepseek-v4.1-flash-1017` need paid billing. `yomorai doctor` lists the
profile of every call site, refuses a setting a model does not document,
and reports a missing price.

To cache identical model requests, create an AI Gateway and set
`models.gateway.id`; requests then carry `cf-aig-cache-ttl` (default one
hour), requests under retention `none` carry `cf-aig-skip-cache`, and a
cached answer is recorded as cached. This has not been checked against a
live gateway yet.

## Production-baseline pre-capture (off by default)

A maintainer can turn on pre-capture for a repository in the dashboard
(Settings › Production pre-capture) or with
`PUT /api/repos/<owner>/<repo>/settings/precapture`. Every change, and every
refused attempt by someone who is not a maintainer, is audited.

**Pre-capture executes against production before and independently of
pull-request approval.** When a successful `deployment_status` arrives for a
deployment of the default branch, the configured production scenarios run at
the deployed commit, under the production guard and within the budget, and
their captures enter the production-baseline cache. It never opens a preview
and never runs pull-request code; it does generate production traffic and
browser cost without a maintainer approving a specific pull request. A later
review reuses those captures only under the cache's rules: same production
commit (re-read from `readiness.buildIdPath`), identical scenario steps,
viewport, browser version, authentication profile and analysis
configuration, within `cache.productionTtlMinutes`, with every evidence
hash verified. Signed-in scenarios are not pre-captured.

## Nightly evaluations

The nightly workflow's `evaluations` job runs `verification/evals/nightly.ts`:
the adversarial and replay sets with recorded replies and, when
`CLOUDFLARE_ACCOUNT_ID` and the `EVAL_CLOUDFLARE_API_TOKEN` secret are set,
with live Workers AI models, plus the model bake-off. Without credentials the
live parts are reported as skipped. Scores go to Langfuse when its keys are
set.
