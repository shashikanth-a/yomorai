# Spec Delta

## ADDED Requirements

### Requirement: One-click deploy package
ID DEPLOYOPS-007. The build SHALL produce a self-contained deploy package: the bundled Worker, the dashboard as static assets, every D1 migration, and a Wrangler configuration with every binding of the Worker except the container. Its `deploy` script SHALL apply the D1 migrations before deploying. It SHALL describe every binding, name exactly the secrets the setup needs, and contain no secret value, account identifier or commit identifier.

#### Scenario: Building the package
- **WHEN** `scripts/build-deploy.ts` runs on a commit of `main`
- **THEN** its output has no `containers` entry, contains every file of `apps/worker/migrations`, its `deploy` script is `wrangler d1 migrations apply DB --remote && wrangler deploy`, and its `.dev.vars.example` names `SETUP_TOKEN`, `SESSION_SECRET` and `YOMORAI_CREDENTIALS_KEY` with empty values

#### Scenario: Nothing changed
- **WHEN** the package is built twice from the same sources
- **THEN** the generated files are identical, including a committed lockfile that pins Wrangler and everything it installs, so the deploy branch is not pushed again

#### Scenario: Publishing
- **WHEN** the deploy-branch workflow runs for any ref other than `main`
- **THEN** it publishes nothing; on `main` its token is used only by the push and never stored in the checkout

### Requirement: Setup page access
ID DEPLOYOPS-008 (critical). The setup page SHALL be served only while no GitHub App is configured. It SHALL refuse a `SETUP_TOKEN` that is not exactly 64 lower-case hex characters, compare tokens in constant time, and log a wrong token without writing anything. The proof SHALL be an HttpOnly, SameSite=Lax cookie, Secure on HTTPS, expiring within 60 minutes. Cross-site form posts SHALL be refused, and no unauthenticated answer SHALL name the page.

#### Scenario: Wrong token
- **WHEN** a visitor submits a token that differs from `SETUP_TOKEN`
- **THEN** the page answers 403 and sets no cookie

#### Scenario: Already configured
- **WHEN** the App credentials are stored or set as secrets
- **THEN** `/setup` and its callback answer 404

#### Scenario: Return from GitHub
- **WHEN** GitHub redirects the browser back to the callback, a top-level cross-site navigation
- **THEN** the setup cookie comes with it (SameSite=Lax) and the callback proceeds to check the `state`

#### Scenario: Token of the wrong form
- **WHEN** `SETUP_TOKEN` is anything but 64 lower-case hex characters
- **THEN** the page stays closed and says that the token must be the output of `openssl rand -hex 32`

#### Scenario: Database unreadable
- **WHEN** the check for a configured App cannot read the database
- **THEN** the page answers 503 with `retry-after` and asks to reload, and sets no cookie

#### Scenario: Session renewed on the way to GitHub
- **WHEN** the owner continues to GitHub from the App form
- **THEN** the setup cookie is issued again for 60 minutes with the same `state`; when less than 60 minutes remain under the session's two-hour limit, the page asks for the token again instead

#### Scenario: Secrets configure the App
- **WHEN** `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` are Worker secrets
- **THEN** every setup route answers 404 without reading the database

#### Scenario: Cross-site form post
- **WHEN** a form on another site posts to `/setup` or `/setup/app`
- **THEN** the page answers 403, judged by `Origin` and `Sec-Fetch-Site`

### Requirement: App created from a manifest
ID DEPLOYOPS-009 (critical). The setup page SHALL create the App through GitHub's manifest flow with the default manifest (GH-004), the Worker's webhook URL and the sign-in callback. The flow SHALL carry a `state` bound to the setup cookie, checked before GitHub is contacted, and validate the conversion with a schema. Storing SHALL be retried; when it fails, or another setup stored first, the page SHALL say so and how to recover, and never show a credential.

#### Scenario: Forged callback
- **WHEN** the callback arrives with a `state` that is not the one issued to this browser
- **THEN** it answers 403, makes no request to GitHub and stores nothing

#### Scenario: Successful conversion
- **WHEN** GitHub redirects back with a code and the matching state
- **THEN** the code is exchanged at `POST /app-manifests/{code}/conversions`, the App id, private key, webhook secret and OAuth client credentials are stored encrypted, and the page links to the App's installation page

#### Scenario: Storage keeps failing
- **WHEN** every attempt at storing the converted credentials fails
- **THEN** a no-store page names the App's id, slug and client id and explains how to set the credentials as Worker secrets after regenerating the private key and secrets on GitHub

#### Scenario: Outcome cannot be confirmed
- **WHEN** storing reports an existing record that cannot be read back
- **THEN** the page says the outcome is unconfirmed and how to check, and asks the owner not to delete any App; only a record read back with another App's id is reported as another setup finishing first

#### Scenario: Audit write fails
- **WHEN** the credentials are stored but the audit record cannot be written
- **THEN** the failure is logged and the setup completes

### Requirement: Encrypted App credentials
ID DEPLOYOPS-010 (critical). Stored App credentials SHALL be encrypted with AES-256-GCM under `YOMORAI_CREDENTIALS_KEY`, with a random 96-bit IV per record and the record name as additional authenticated data. A record that fails to decrypt SHALL be a configuration error, never absent. The five App values SHALL come from one source, the secrets when they hold the App's id and key, else the record. An isolate SHALL redact stored values once it holds them.

#### Scenario: Tampered record
- **WHEN** one byte of a stored ciphertext is changed
- **THEN** loading the credentials fails with `invalid_config` and the setup page stays closed

#### Scenario: Secrets set as well
- **WHEN** `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` are set as Worker secrets and other credentials are stored
- **THEN** the Worker uses the secrets

#### Scenario: Some secrets set
- **WHEN** only `GITHUB_WEBHOOK_SECRET` is set as a Worker secret and the App is stored
- **THEN** the Worker uses all five values of the stored App and ignores that secret

#### Scenario: Some secrets set, no App stored
- **WHEN** some but not all App secrets are set and no App is stored
- **THEN** the setup page says so and does not open

#### Scenario: Database unavailable
- **WHEN** the stored credentials cannot be read because a database read failed
- **THEN** an App read in the last 15 minutes is still used; otherwise the API answers 503 `provider_unavailable`, retryable, and a schema that is behind still answers `schema_out_of_date`

#### Scenario: A review needs the credentials
- **WHEN** a step of a review's Workflow or batch needs the App's credentials and reading them fails
- **THEN** the step resolves them at its start; a database that cannot be read is a retryable `provider_unavailable` and the step is retried; a record that does not decrypt is a permanent `invalid_config`, answered by `prepare` as missing credentials are (`invalid_config`, then `fail` and `finish` run); the deployment probe treats a database that cannot be read as "not ready yet", so the durable wait polls again until the readiness deadline, anchored at the first probe and recorded once, and probes without a client, logged, for missing credentials or a permanent problem; the final check is its own step, `finish:check`, independent of the cleanup step `finish`: a transient problem is retried by that step, a permanent one gives up the check, and either step still failing after its retries is logged while the Workflow ends with its outcome; a self-test review never reads them

#### Scenario: Permanent credential failure after prepare (known gap)
- **WHEN** the stored record stops decrypting while a stage after `prepare` runs
- **THEN** that step fails permanently and the Workflow ends without `fail` or `finish`, as any permanent stage error does today (accepted, design D8; addressed by the parked `review-failure-semantics` change)

#### Scenario: Malformed record
- **WHEN** the stored row's IV, ciphertext or key version is not of the expected form
- **THEN** it is rejected by its schema as `invalid_config` before any decryption
