# Design: One-click deploy to Cloudflare

## D1. A generated `deploy` branch, not a directory of sources

Cloudflare's button deploys one self-contained directory. The Worker is built from workspace packages, so no directory of this repository qualifies. `scripts/build-deploy.ts` builds the package from build output: the bundle `wrangler deploy --dry-run` produces, the dashboard, the migrations. A workflow publishes it as the `deploy` branch, a single commit. The generated files hold nothing that changes between identical builds, the commit id included, so the workflow can skip unchanged packages. The commit id is in the branch commit's message instead.

**The D1 database and its migrations.** The package keeps the Worker's default `database_id` (all zeros) and applies the migrations by binding name in its `deploy` script, as Cloudflare's deploy-button documentation describes: "To ensure successful deployment, please make sure your source repository includes default values for resource names, resource IDs and any other properties for each binding"; "During deployment, Cloudflare will provision any necessary resources and update the Wrangler configuration where applicable" (for "newly created resources (e.g. database IDs and namespace IDs)"); and "The migration command should reference the binding name rather than the database name to ensure migrations are successful". Nothing beyond what these sentences state is assumed. That the button's provisioning has run before the `deploy` script applies the migrations has not been tried with an account.

## D2. The setup cookie is SameSite=Lax

GitHub ends the manifest flow with a redirect to `/setup/github/callback`. That is a top-level cross-site navigation, and browsers do not send a Strict cookie with it, so a Strict cookie would fail every setup after the App already exists on GitHub. The cookie is Lax, like the dashboard's OAuth state cookie (`session.ts`). With Lax:

- the callback's CSRF defence is the `state` parameter, an HMAC under `SETUP_TOKEN` of the nonce in this browser's cookie. A forged callback cannot produce it, and a callback for another browser's session does not match.
- browsers do not send a Lax cookie with a cross-site POST, and the two form posts are also refused by their headers: an `Origin` other than the Worker's, or a `Sec-Fetch-Site` other than `same-origin` or `none`.

The cookie lives an hour and is issued again, for a fresh hour with the same nonce (so the same `state`), when the owner continues to GitHub (`POST /setup/app`). The owner then has an hour from creating the App on GitHub, which covers the code GitHub issues (valid for an hour). Renewal is capped: the cookie carries, under its MAC, when the token was entered, and never lives past two hours from then. A renewal is a full hour or none: with less than an hour left under that limit, the App form asks for the token again, which starts a fresh session, instead of renewing into a short one.

## D3. The recovery page shows no credential

After GitHub converts the one-time code, the private key exists only in the Worker's memory. Storing it is retried three times. If a setup in another tab stored first, the page names both Apps and changes nothing; the new App is unused and can be deleted. If storing still fails, the page could show the private key, webhook secret and client secret once so the owner could copy them into Worker secrets.

It does not. Each of the three can be generated again on the App's settings page (a new private key, a new webhook secret, a new client secret), so nothing is lost for good. Showing them would put the private key into a browser page, the browser's memory and possibly screenshots or history, for a failure the owner can recover from without it. The page shows only what is not secret (the App id, slug and client id), names the five Worker secrets to set, and links the App. Risk accepted: recovery takes a few more steps on GitHub.

A failed audit write after the record is stored is logged (`setup_audit_failed`) and does not fail the setup: the credentials are already stored, and an error page would invite the owner to start again and create a second App.

## D4. One source for the App's values

The five App values (id, private key, webhook secret, client id, client secret) come from one source, never a mix of two Apps. When `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` are Worker secrets, all five come from the secrets and nothing stored is read. Otherwise all five come from the stored record, and a stray secret of another App is ignored. An earlier design filled only the unset names from the record, which could pair one App's key with another App's webhook secret. While some but not all App secrets are set and no App is stored, the setup page refuses to open and says why, so an App created there cannot be mixed with them. A configured App is checked first: with an App stored, a stray secret beside it does not turn the closed page (404) into that explanation. When the database cannot be read for that check, the page answers 503 with `retry-after` and asks to reload, never a bare 500.

## D5. Where stored values are redacted

The derived environment carries the stored values under the secrets' names, so redactors built from it remove them. Each isolate also keeps the secret values of the credentials it has read (the private key, its base64 body and lines, the webhook and client secrets), and `redactedValues` adds them whichever environment a logger or store was built from. Loggers read them when they redact (`liveRedaction`, rebuilt when a version counter moves), and a store asks for them at each audit append.

Exactly what that covers is the logs and audit records of an isolate from the moment that isolate holds the values: after it has read the stored record through the resolver, or, on the setup page, received the credentials from GitHub. An isolate that never reads the record holds no stored value. The repository agent, which only coordinates, is one. A value that reaches such an isolate inside data from another isolate, an error message for instance, is not redacted there. The failure messages that main's review run records on a review (`review.failure`) carry an error's own text, as on main; that gap is recorded (GH-006) in the parked `review-failure-semantics` change.

## D6. One derived environment per stored record

`appEnvOf` returns the same derived object while the stored record (key version, IV, ciphertext) is unchanged. The API host and the GitHub clients, with their installation tokens, are cached by that object, so they are not rebuilt. The record is read again after a minute, and a replaced or deleted record takes effect then.

## D7. The setup token

The page is public until an App exists, so the token is what keeps it closed. `SETUP_TOKEN` must be exactly 64 lower-case hex characters, which is what the documented `openssl rand -hex 32` prints; anything else keeps the page closed with a message that says so. That is a format rule, not a measure of randomness: a value of the right form chosen by hand would pass. Its strength comes from generating it with the documented command (256 random bits), which the deploy button's prompt and the documentation ask for.

A wrong token is answered 403 and logged (`setup_token_rejected`); nothing is written for it. An earlier design throttled wrong tokens per client in `host_state`. It never blocked a guess, because the right token is always accepted (so nobody can lock the owner out), but it wrote to D1 on every unauthenticated request, so it was removed.

No unauthenticated answer of the Worker (`/healthz`, the API's 503) names `/setup`; the documentation says where it is.

## D8. Credentials in a review run

The credentials may now come from D1, and a read there can fail, so a review run has one resolver of the GitHub client (`githubClient` in `review-run.ts`). It maps every failure to a `YomoraiError` with the mapping the API already uses (`configurationFailure`): a database that cannot be read is `provider_unavailable`, retryable; a record that does not decrypt is `invalid_config`, permanent; a schema behind the release keeps `schema_out_of_date`. Missing credentials are no client, as on main. Every step resolves the client eagerly, once, at its start, as main did:

- engine steps and batches (`withEnginePorts`, the `BatchRunner`) resolve it before the ports are built, so the ports' `secretValues` include stored values read by that resolution, in an isolate that had read nothing before. A retryable failure is thrown and the step is retried; a permanent one is main's permanent failure of the step.
- `prepare` (`prepareStep`): a permanent credential problem answers `{ ok: false, code: 'invalid_config' }`, exactly as main answers missing credentials, so `fail` and `finish` run; a transient one is thrown and retried.
- `precapture` (`precaptureStep`): a permanent problem fails it with its reason, as main does for missing credentials; a transient one is retried. It resolves the client once and hands it to its ports.
- the deployment probe (`probeStep`) and `finish` (`finishStep`) read no database on main, so a D1 outage must not end a review there, nor end the wait for deployments early. The probe treats a database that cannot be read as "not ready yet": it answers `{ ready: false }` with the probe's interval and the readiness deadline, so the durable wait polls again and the next poll resolves the client afresh (`probe_credentials_unavailable`). Probing without a client would answer ready and end the wait, so only missing credentials or a permanent problem do that, as main probes without credentials (`probe_without_client`).
- the readiness deadline is fixed once. `run()` is replayed after every durable sleep, so a deadline computed from `Date.now()` in `run()` (as main computed its start time) moved forward on every poll, and a wait could never end. The first probe now computes the deadline inside its step and records it with its answer; every later probe, on every replay, is given that recorded deadline (`runReviewSteps`), and only the first probe reads the review input for it. A deployment that never appears and a database outage both end the wait there.
- any error from the resolver that is not a `YomoraiError` counts as transient (`configurationFailure` maps it to `provider_unavailable`): a driver error cannot be told from a bug. In the probe that is bounded by the fixed deadline; in the other steps, by the step's retries.
- `finish` is two steps (`finishReview` in `review-steps.ts`). `finish` cleans up: closing the review in the ledger and deleting its input, both idempotent, so a retried step is safe. `finish:check` publishes the final check: a transient credential or publishing error is thrown, so its own retries (4, exponential) apply; a permanent credential problem gives the check up (`check_not_published`) without an error. When `finish:check` still fails after its retries, `run()` catches it and logs `check_not_published`: the Workflow ends with its outcome either way.

Each of these is a small function in `review-run.ts` that `workflow.ts` calls without credential branching of its own, and the tests exercise those functions.

**Known gap, accepted.** A permanent credential failure in a stage after `prepare` (the record stops decrypting mid-review, say) fails that step as `NonRetryableError`, which ends the Workflow without `fail` or `finish`: the review is not marked failed and no final check is published. This is what main does today for any permanent error in a stage; this change does not alter it. The parked `review-failure-semantics` change, on its own branch, addresses it for every permanent stage error.

An earlier version of this branch resolved the client lazily, on its first call; that let a database blip surface mid-stage as an internal error and left the ports' redaction list without the stored values, so it was dropped. Main's handling of other errors has known gaps of its own, described in the parked `review-failure-semantics` change on its own branch. A self-test review never reads the credentials.

A found App is read again every minute. If that read fails (D1 unreachable), the isolate keeps using what it read for up to 15 minutes after its last successful read, so webhooks, which GitHub does not deliver again, keep verifying. A record that no longer decrypts is not bridged: it means the record changed. "No App" is trusted for 15 seconds; the setup page drops it in its own isolate when it stores an App. The setup page asks the same resolver as the rest of the deployment (`appEnvOf`); there is no second one.

## D9. The deploy package's dependencies

The package's only dependency is Wrangler, pinned to the version this repository installs, and `scripts/deploy-package-lock.json` (generated by `pnpm build:deploy --lock` from the public registry) pins everything Wrangler installs, each with an integrity hash. The builder refuses a stale lockfile. CI installs it with `npm ci`, so identical builds are byte-identical. The workflow runs for `main` only, in two jobs. `build` installs and runs the repository's dependencies with a read-only token that is not kept in the checkout, and uploads the package as an artifact. `publish` holds the write token and runs no dependency code: no checkout of the repository, no package manager. The artifact is produced by dependency code, so `publish` treats it as data: the build uploads it without any `.git`, and `publish` refuses it if it contains git metadata, a dot-file other than `.dev.vars.example` and `.gitignore`, or a symbolic link. Git runs on a repository outside the package (`--git-dir` and `--work-tree`), with hooks and the file-system monitor off on every command (`core.hooksPath=/dev/null`, `core.fsmonitor=false`), so nothing in the package can configure it. The comparison with the current branch fetches the public repository without a credential; the token is on the push command line only, never in a step's environment or a git config.

## D10. An unconfirmed outcome

When the insert reports an existing record, the setup reads it back (with retries). A record with this App's id means an earlier attempt landed: success. Another App's id means another setup finished first: that page asks the owner to delete the unused App. If the record cannot be read back, nothing is known, so the page says the outcome is unconfirmed, how to check it, and not to delete any App.
