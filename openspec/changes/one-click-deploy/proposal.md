# Proposal: One-click deploy to Cloudflare

## Why

Installing the Cloudflare deployment takes a clone of the monorepo, a dozen `wrangler` commands, a GitHub App created by hand and six secrets copied between two browser tabs. Most people who want to try Yomorai on their own pull requests stop before the first review. Cloudflare's "Deploy to Cloudflare" button can clone a repository into the user's account, provision its D1, R2 and Durable Object bindings, prompt for secrets and deploy it, but only from a self-contained directory: our Worker is built from workspace packages and its configuration includes a Lighthouse container, which the button does not provision.

The GitHub App is the other half. Its credentials are created by GitHub after the Worker exists (the App needs the Worker's webhook URL), so they cannot be entered as secrets in the button's form. Cloudflare Secrets Store bindings are read-only from a Worker, so the Worker cannot keep them there either.

## What changes

- `scripts/build-deploy.ts` builds a self-contained deploy package from the Worker and the dashboard: the bundled Worker, the dashboard as static assets, the D1 migrations, a Wrangler configuration without the Lighthouse container, a `package.json` whose `deploy` script applies the migrations and then deploys, binding descriptions, and a `.dev.vars.example` naming the three secrets the button asks for (`SETUP_TOKEN`, `SESSION_SECRET`, `YOMORAI_CREDENTIALS_KEY`). A workflow regenerates the `deploy` branch from `main`; the README's button points at it.
- A setup page at `/setup` on the deployed Worker. It is open only while no GitHub App is configured, and only to someone who presents `SETUP_TOKEN` (exactly 64 lower-case hex characters, the output of `openssl rand -hex 32`, compared in constant time, then held in a short-lived HttpOnly, Secure, SameSite=Lax cookie; see design.md D2). It creates the GitHub App through GitHub's App manifest flow, with a `state` bound to the setup cookie, and exchanges the returned code for the App's credentials.
- The App credentials are stored in the deployment's own D1 database (new table `app_credentials`, schema version 3), encrypted with AES-256-GCM under `YOMORAI_CREDENTIALS_KEY`: a random 96-bit IV per record, the record name and key version as additional authenticated data. Credentials set as Worker secrets take precedence, field by field. Stored values are redacted by every logger and store once read.

## Out of scope

- The Lighthouse container. Containers are not provisioned by the button; performance analysis needs `PERF_RUNNER_URL` and `PERF_RUNNER_TOKEN` pointing at a runner hosted elsewhere, or a manual deployment.
- Rotating the App's private key from the setup page. Rotation is documented: delete the stored record and run the setup again, or set the credentials as Worker secrets.

## Impact

`apps/worker` (setup routes, credential resolution, `githubOf` becomes asynchronous), `packages/storage` (migration 3), `packages/schemas` (the stored credentials and GitHub's manifest conversion), `packages/github` (OAuth callback URLs in the manifest), `scripts/build-deploy.ts`, `.github/workflows/deploy-branch.yml`, README, `docs/self-hosting.md`. Adds DEPLOYOPS-007, DEPLOYOPS-008, DEPLOYOPS-009 and DEPLOYOPS-010. No approval, execution, budget, isolation, classification or cache logic changes, so no formal model changes.
