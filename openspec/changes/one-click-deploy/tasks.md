# Tasks

## 1. Deploy package

- [x] 1.1 `scripts/build-deploy.ts` (`pnpm build:deploy`) writes `dist/deploy`: the Worker bundled by `wrangler deploy --dry-run`, the dashboard in `public/`, the D1 migrations, a Wrangler configuration without the container and the `PERF_RUNNER` binding, `package.json` with the `deploy` script and `cloudflare.bindings`, `.dev.vars.example`, a README (DEPLOYOPS-007). Verify: `[DEPLOYOPS-007]` tests in `scripts/build-deploy.test.ts` and `verification/conformance/deploy-package.integration.test.ts`; `wrangler deploy --dry-run` inside the built package.
- [x] 1.2 `.github/workflows/deploy-branch.yml` rebuilds the package on every push to `main`, dry-runs it on its own and force-pushes it to the `deploy` branch when it changed (DEPLOYOPS-007).
- [x] 1.3 The README's "Deploy to Cloudflare" button points at `tree/deploy`; `docs/self-hosting.md` gains "One-click deploy" (what is provisioned, the setup page, what is not included, rotation) (DEPLOYOPS-007).

## 2. Setup page

- [x] 2.1 `apps/worker/src/setup.ts`: `/setup`, `/setup/app` and `/setup/github/callback`, closed (404) once an App is configured, gated by `SETUP_TOKEN` (constant-time comparison, a 60-minute HttpOnly, Secure, SameSite=Lax cookie that holds a MAC, not the token) (DEPLOYOPS-008). Verify: `[DEPLOYOPS-008]` tests in `verification/conformance/one-click-setup.integration.test.ts`.
- [x] 2.2 The manifest flow: the default manifest (GH-004) with the webhook URL, `redirect_url` and the sign-in `callback_urls`; a `state` that is a MAC of the cookie's nonce; the conversion validated with `ManifestConversion` before anything is stored; an audit record (DEPLOYOPS-009). Verify: `[DEPLOYOPS-009]` tests.
- [x] 2.3 Route `/setup` and `/setup/*` to the Worker before the static assets (`run_worker_first`).

## 3. Stored credentials

- [x] 3.1 Schema version 3: table `app_credentials`, generated into `apps/worker/migrations/0003_app_credentials.sql` (DEPLOYOPS-010, DEPLOYOPS-005).
- [x] 3.2 `apps/worker/src/app-credentials.ts`: AES-256-GCM under `YOMORAI_CREDENTIALS_KEY`, random IV per record, AAD of the record name and the fixed key version `v1`, written once; the five App values from one source (secrets, else the record); a record that does not decrypt is `invalid_config` (DEPLOYOPS-010). Verify: `[DEPLOYOPS-010]` tests.
- [x] 3.3 `appEnvOf` fills the stored credentials in under the secrets' names for the API, the Workflow and the batch runner; `githubOf` becomes asynchronous. `SETUP_TOKEN` and `YOMORAI_CREDENTIALS_KEY` join `SECRET_NAMES`, and the stored values are redacted through the names they fill (DEPLOYOPS-010). Verify: the redaction test.
- [x] 3.4 Regenerate `verification/traceability/requirements.yaml` (VERIFY-001). Verify: `pnpm traceability`.

## 4. Hardening (from reviews)

- [x] 4.1 The setup cookie is SameSite=Lax, so GitHub's redirect to the callback carries it; form posts are refused by `Origin` and `Sec-Fetch-Site`; the cookie follows the session cookie rules (`__Host-` and Secure on HTTPS) (DEPLOYOPS-008, design D2). Verify: the `[DEPLOYOPS-008, DEPLOYOPS-009]` redirect and cross-site tests.
- [x] 4.2 Storing the converted credentials is retried; another tab's record, a storage failure, a record that cannot be read back, a failed audit write, a 2xx answer that is not a conversion and an unreachable GitHub each get their own page, and no page shows a credential (DEPLOYOPS-009, designs D3, D10). Verify: the `[DEPLOYOPS-009]` tests.
- [x] 4.3 Stored secret values are redacted by every logger and store of the isolate once read, by a version counter of the values (DEPLOYOPS-010, design D5). Verify: the redaction and late-credentials tests.
- [x] 4.4 One resolver (`storedAppResolver`, production's `appEnvOf`, also used by the setup page): one derived environment per stored record, "no App" cached for 15 seconds, a found App served through a failed re-read for up to 15 minutes, a failed read a retryable `provider_unavailable`; the five App values from one source (DEPLOYOPS-010, designs D4, D6, D8). Verify: the resolver tests.
- [x] 4.5 `SETUP_TOKEN` must be exactly 64 lower-case hex characters; a wrong token is logged and refused, nothing is written; no unauthenticated answer names `/setup` (DEPLOYOPS-008, design D7). Verify: the token-format and source tests.
- [x] 4.6 Schemas for the setup forms, the callback query and the stored row (DEPLOYOPS-008, DEPLOYOPS-010). Verify: the malformed-row test.
- [x] 4.7 The deploy-branch workflow runs for `main` only, in two jobs: build without a write token and install from the committed lockfile with `npm ci`; publish from the artifact, refusing git metadata, stray dot-files and links without pipes, with git hooks and the file-system monitor off, and the token on the push line only (DEPLOYOPS-007, design D9). Verify: the `[DEPLOYOPS-007]` workflow, lockfile and package-check tests.
- [x] 4.8 Resolve the App's credentials inside each review step (DEPLOYOPS-010, design D8; superseded in detail by 6.1). Verify: the `[DEPLOYOPS-010]` review-run tests.

## 5. Review of the minimal branch

- [x] 5.1 No `YOMORAI_CREDENTIALS_KEY_VERSION`: the key version is fixed (`v1`); rotation is a new record. Storing retries database failures only (DEPLOYOPS-010). Verify: the `[DEPLOYOPS-009]` storage tests.
- [x] 5.2 Superseded by 6.1: the lazy client of this round surfaced database blips mid-stage and left stored values out of the ports' redaction list.
- [x] 5.3 A callback without a session or with another state tells the owner GitHub probably created the App and how to delete it; the setup cookie lives 60 minutes (DEPLOYOPS-009). Verify: the `[DEPLOYOPS-009]` callback tests.
- [x] 5.4 The five App values from one source; `/setup` refuses to open while some App secrets are set (DEPLOYOPS-008, DEPLOYOPS-010, design D4). Verify: the conflict-page and no-mixing tests.
- [x] 5.5 The D1 binding and migrations follow the deploy-button documentation, quoted in `scripts/build-deploy.ts` and design D1 (DEPLOYOPS-007).
- [x] 5.6 `SETUP_TOKEN` described the same way everywhere (DEPLOYOPS-008). Verify: the `[DEPLOYOPS-008]` documentation test.
- [x] 5.7 The resolver backs off re-reads during an outage while it serves the stale entry; the redaction note says exactly what is covered (DEPLOYOPS-010, design D5). Verify: the resolver test.
- [x] 5.8 One self-test token check; one row parser.

## 6. Second review of the minimal branch

- [x] 6.1 One resolver of the GitHub client (`githubClient`) maps every failure through `configurationFailure`: an unreadable database is a retryable `provider_unavailable`, a record that does not decrypt a permanent `invalid_config`. Each step resolves it eagerly, once; `withEnginePorts` and the `BatchRunner` before building the ports (DEPLOYOPS-010, design D8). Verify: the `[DEPLOYOPS-010]` resolver, stage-runner and `secretValues` tests.
- [x] 6.2 `prepare` answers a permanent credential problem with `invalid_config` as for missing credentials, so `fail` and `finish` run, and retries a transient one; `precapture` gives main's answer for a permanent problem and retries a transient one; the probe treats a transient problem as "not ready yet" (the durable wait polls again) and probes without a client for a permanent one; the final check, in its own step `finish:check`, is retried there for a transient problem and given up, logged, for a permanent one or after its retries (DEPLOYOPS-010, as amended by 9.1, 10.1 and 10.2). Verify: the `[DEPLOYOPS-010]` step tests.
- [x] 6.3 `/setup` checks for a configured App before the stray-secrets page, and a database that cannot be read for that check answers 503 with `retry-after` (DEPLOYOPS-008, design D4). Verify: the `[DEPLOYOPS-008]` ordering and 503 tests.
- [x] 6.4 The setup cookie is issued again for a fresh hour at `POST /setup/app`; the recovery page states the attempts actually made (DEPLOYOPS-008, DEPLOYOPS-009, design D2). Verify: the renewal and recovery tests.
- [x] 6.5 No stale `SETUP_TOKEN` wording anywhere: the documentation test scans every tracked file (DEPLOYOPS-008). Verify: the `[DEPLOYOPS-008]` documentation test.

## 7. Third review of the minimal branch

- [x] 7.1 Every database read of `/setup` (the schema check, the check for a stored App) maps a failure to a 503 with `retry-after`; storing and reading back already retry and answer with their own pages (DEPLOYOPS-008). Verify: the `[DEPLOYOPS-008]` failing-read test, with a driver that throws.
- [x] 7.2 The credential handling of `prepare`, `precapture`, the probe and `finish` lives in `prepareStep`, `precaptureStep`, `probeStep` and `finishStep`; the precapture resolves once (the probe and `finish` as amended by 9.1 and 9.2) (DEPLOYOPS-010, design D8). Verify: the `[DEPLOYOPS-010]` step tests.
- [x] 7.3 The known gap of a permanent credential failure after `prepare` is stated in design D8 and as a DEPLOYOPS-010 scenario.
- [x] 7.4 The recovery page says "1 attempt", and for a record that fails validation says so instead of blaming the database (DEPLOYOPS-009). Verify: the recovery tests.
- [x] 7.5 The setup cookie carries when the token was entered, under its MAC; renewal never takes it past two hours from then (DEPLOYOPS-008, design D2). Verify: the `[DEPLOYOPS-008]` renewal-cap test.

## 8. Fourth review of the minimal branch

- [x] 8.1 With less than an hour left under the two-hour limit, `POST /setup/app` asks for the token again instead of renewing into a short session; otherwise it renews for a full hour and says so (DEPLOYOPS-008, design D2). Verify: the `[DEPLOYOPS-008]` renewal test.
- [x] 8.2 Superseded by 9.1 and 9.2: probing without a client on a transient problem ended the durable wait early, and the in-step retry of `finish` covered only seconds of an outage.
- [x] 8.3 `/setup` checks for a configured App (cached) before the schema, so a configured deployment answers without a database query within the cache's lifetime (DEPLOYOPS-008). Verify: the `[DEPLOYOPS-008]` no-query test.
- [x] 8.4 `githubClient` is applied once, inside `stepGithub` and `withResolvedGithub`; one constant for "credentials not set"; no `openSetupCookie` shim.

## 9. Final check of the minimal branch

- [x] 9.1 The probe treats a transient credential problem as "not ready yet", with the probe's interval and the readiness deadline, so the durable wait polls again and the next poll resolves afresh; only a permanent problem or missing credentials probe without a client (DEPLOYOPS-010, design D8). Verify: the `[DEPLOYOPS-010]` probe test.
- [x] 9.2 Superseded by 10.2: the final check now has its own step.
- [x] 9.3 A renewal is always a full hour: fixed text and `Max-Age` (DEPLOYOPS-008).
- [x] 9.4 The step tests pass raw resolvers, as production does, so the wrapping inside the helpers is what they exercise.

## 10. Fixed deadline and the final check

- [x] 10.1 The readiness deadline is computed once, by the first probe inside its step, and recorded with its answer; every later probe, on every replay of `run()`, is given it, and only the first probe reads the review input for it (LIFE-013, DEPLOYOPS-010, design D8). Verify: the replaying-runtime tests, a database outage and a preview that never appears.
- [x] 10.2 `finish` cleans up (idempotent) and `finish:check` publishes the final check with its own retries; a `finish:check` that still fails is logged (`check_not_published`) and the Workflow ends with its outcome (DEPLOYOPS-010, design D8). Verify: the `[DEPLOYOPS-010]` final-check test.
- [x] 10.3 Design D8 states that resolver errors that are not a `YomoraiError` count as transient, bounded by the fixed deadline in the probe.

## 11. Before the pull request

- [x] 11.1 `finish` and `finish:check` are independent: each is caught on its own (`release_failed`, `check_not_published`), and the check runs even when the cleanup failed (DEPLOYOPS-010, design D8). Verify: the `[DEPLOYOPS-010]` independence test.
- [x] 11.2 The error code crosses the Workflows step boundary in a `[yomorai:<code>]` message prefix; the test runtime keeps only an error's name and message, as the real one does. Verify: the `[DEPLOYOPS-010]` final-check tests.
- [x] 11.3 Publishing the check again is safe: `publishReviewCheck` upserts by the review's external id (`GitHubPort.upsertCheckRun`).
- [x] 11.4 The readiness deadline is anchored at the first probe, recorded once, and taken in one form (`readinessDeadlineOf`) by the probe and the deployment check.
