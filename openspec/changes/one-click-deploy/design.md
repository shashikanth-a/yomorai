# Design: One-click deploy to Cloudflare

## D1. A generated `deploy` branch, not a directory of sources

Cloudflare's button deploys one self-contained directory. The Worker is built from workspace packages, so no directory of this repository qualifies. `scripts/build-deploy.ts` builds the package from build output: the bundle `wrangler deploy --dry-run` produces, the dashboard, the migrations. A workflow publishes it as the `deploy` branch, a single commit. The generated files hold nothing that changes between identical builds, the commit id included, so the workflow can skip unchanged packages. The commit id is in the branch commit's message instead.

## D2. The setup cookie is SameSite=Lax

GitHub ends the manifest flow with a redirect to `/setup/github/callback`. That is a top-level cross-site navigation, and browsers do not send a Strict cookie with it, so a Strict cookie would fail every setup after the App already exists on GitHub. The cookie is Lax, like the dashboard's OAuth state cookie (`session.ts`). With Lax:

- the callback's CSRF defence is the `state` parameter, an HMAC under `SETUP_TOKEN` of the nonce in this browser's cookie. A forged callback cannot produce it, and a callback for another browser's session does not match.
- browsers do not send a Lax cookie with a cross-site POST, and the two form posts are also refused by their headers: an `Origin` other than the Worker's, or a `Sec-Fetch-Site` other than `same-origin` or `none`.

## D3. The recovery page shows no credential

After GitHub converts the one-time code, the private key exists only in the Worker's memory. Storing it is retried three times. If a setup in another tab stored first, the page names both Apps and changes nothing; the new App is unused and can be deleted. If storing still fails, the page could show the private key, webhook secret and client secret once so the owner could copy them into Worker secrets.

It does not. Each of the three can be generated again on the App's settings page (a new private key, a new webhook secret, a new client secret), so nothing is lost for good. Showing them would put the private key into a browser page, the browser's memory and possibly screenshots or history, for a failure the owner can recover from without it. The page shows only what is not secret (the App id, slug and client id), names the five Worker secrets to set, and links the App. Risk accepted: recovery takes a few more steps on GitHub.

A failed audit write after the record is stored is logged (`setup_audit_failed`) and does not fail the setup: the credentials are already stored, and an error page would invite the owner to start again and create a second App.

## D4. Secrets win field by field

When `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` are Worker secrets, nothing stored is read. Otherwise the stored credentials fill only the names the operator left unset or empty. An operator who sets one secret, for example a new `GITHUB_WEBHOOK_SECRET` after resetting it on GitHub, keeps that value. The alternative, refusing any mixed configuration, would block exactly that rotation.

## D5. Redaction of stored values everywhere

The derived environment carries the stored values under the secrets' names, so redactors built from it remove them. Some components hold the base environment instead: the repository agent and the cron trigger, as the runtime hands them over. Each isolate therefore keeps the secret values of the credentials it has read (the private key, its base64 body and lines, the webhook and client secrets). `redactedValues` adds them for every environment. Loggers and stores read the isolate's stored values when they redact, not when they are built: a logger's redactor is rebuilt when a version counter of the stored values has moved (`liveRedaction`), and a store asks for the values at each audit append. A logger built before the record was read therefore redacts it from then on. The repository agent does not read the record when it wakes: a value can only reach its logs after something in its isolate has read it, and from then on its logger covers it. The setup page remembers the values it receives from GitHub before logging anything. Not covered: the failure messages main's review run records on a review (`review.failure`) carry an error's own text, as on main; that gap is recorded (GH-006) in the parked `review-failure-semantics` change.

## D6. One derived environment per stored record

`appEnvOf` returns the same derived object while the stored record (key version, IV, ciphertext) is unchanged. The API host and the GitHub clients, with their installation tokens, are cached by that object, so they are not rebuilt. The record is read again after a minute, and a replaced or deleted record takes effect then.

## D7. The setup token

The page is public until an App exists, so the token is what keeps it closed. `SETUP_TOKEN` must be exactly 64 lower-case hex characters, which is what the documented `openssl rand -hex 32` prints; anything else keeps the page closed with a message that says so. That is a format rule, not a measure of randomness: a value of the right form chosen by hand would pass. Its strength comes from generating it with the documented command (256 random bits), which the deploy button's prompt and the documentation ask for.

A wrong token is answered 403 and logged (`setup_token_rejected`); nothing is written for it. An earlier design throttled wrong tokens per client in `host_state`. It never blocked a guess, because the right token is always accepted (so nobody can lock the owner out), but it wrote to D1 on every unauthenticated request, so it was removed.

No unauthenticated answer of the Worker (`/healthz`, the API's 503) names `/setup`; the documentation says where it is.

## D8. Credentials in a review run

A review run resolves the App's credentials inside the steps that use GitHub (`lazyGithub` in `review-run.ts`), instead of at the top of the Workflow's `run`, because they may now come from D1 and a read there can fail. That is the only change to the review Workflow and the batch runner: a credential error inside a step follows main's existing behaviour for errors in that step. Main's handling has known gaps of its own, described in the parked `review-failure-semantics` change on its own branch. Missing credentials still answer `prepare` with `invalid_config`, as before. A self-test review never reads them.

A found App is read again every minute. If that read fails (D1 unreachable), the isolate keeps using what it read for up to 15 minutes after its last successful read, so webhooks, which GitHub does not deliver again, keep verifying. A record that no longer decrypts is not bridged: it means the record changed. "No App" is trusted for 15 seconds; the setup page drops it in its own isolate when it stores an App. The setup page asks the same resolver as the rest of the deployment (`appEnvOf`); there is no second one.

## D9. The deploy package's dependencies

The package's only dependency is Wrangler, pinned to the version this repository installs, and `scripts/deploy-package-lock.json` (generated by `pnpm build:deploy --lock` from the public registry) pins everything Wrangler installs, each with an integrity hash. The builder refuses a stale lockfile. CI installs it with `npm ci`, so identical builds are byte-identical. The workflow runs for `main` only, in two jobs. `build` installs and runs the repository's dependencies with a read-only token that is not kept in the checkout, and uploads the package as an artifact. `publish` holds the write token and runs no dependency code: no checkout of the repository, no package manager. The artifact is produced by dependency code, so `publish` treats it as data: the build uploads it without any `.git`, and `publish` refuses it if it contains git metadata, a dot-file other than `.dev.vars.example` and `.gitignore`, or a symbolic link. Git runs on a repository outside the package (`--git-dir` and `--work-tree`), with hooks and the file-system monitor off on every command (`core.hooksPath=/dev/null`, `core.fsmonitor=false`), so nothing in the package can configure it. The comparison with the current branch fetches the public repository without a credential; the token is on the push command line only, never in a step's environment or a git config.

## D10. An unconfirmed outcome

When the insert reports an existing record, the setup reads it back (with retries). A record with this App's id means an earlier attempt landed: success. Another App's id means another setup finished first: that page asks the owner to delete the unused App. If the record cannot be read back, nothing is known, so the page says the outcome is unconfirmed, how to check it, and not to delete any App.
