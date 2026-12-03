# Yomorai GitHub Action

A composite action with two modes. Full documentation:
[`docs/github-action.md`](../../docs/github-action.md). An example workflow:
[`examples/workflows/yomorai.yml`](../../examples/workflows/yomorai.yml).

| Mode | What it does | Needs |
|---|---|---|
| `forward` (default) | `POST /api/repos/:owner/:repo/reviews` with `{ "prNumber": n }` to your deployment. The review runs in your Cloudflare account and waits there for a maintainer to approve the exact head commit. | `url`, and `token` from a secret |
| `local` | `yomorai review --production <url> --preview <url> --json` on the runner, against two URLs that are already deployed. | `production-url`, `preview-url` |

## How it runs, and why this way

The action is `composite`, not a JavaScript action, because a JavaScript
action must ship a bundled `dist/` and this repository has no build step for
it. Its entry point, `src/run.ts`, is executed by plain `node` 26, which strips
TypeScript types; `src/run.ts`, `io.ts`, `forward.ts` and `local.ts` import only
Node's own modules and each other, so **forward mode needs no install at
all**. When a workflow uses `OWNER/yomorai@<sha>` (the `action.yml` at the repository root, which runs this directory's scripts), GitHub
downloads this repository at that commit, so the scripts are the reviewed,
pinned Yomorai code, never the pull request's.

Local mode additionally runs `pnpm install --frozen-lockfile --ignore-scripts`
in that pinned copy of Yomorai and installs Chromium with Playwright, then runs
the CLI from it in an empty directory under `RUNNER_TEMP`.

## Safety (DEPLOYOPS-004)

- **No `pull_request_target`.** The first step fails on that event, and
  `src/run.ts` refuses it again. Use `pull_request`.
- **No pull-request code.** Nothing checks out, installs, builds or runs the
  pull request's head. Local mode checks out only the base repository's
  **default branch**, sparsely, to read the configuration file, with
  `persist-credentials: false`; it then only opens deployed URLs in a browser.
- **Fork pull requests.** GitHub gives such workflows no secrets, so `token`
  is empty. Forward mode then sends nothing, makes no network call, writes a
  notice that a maintainer can comment `/yomorai review`, and exits 0 with
  `conclusion=skipped`. There is no fallback.
- **The request authorizes nothing.** A forwarded request creates a review in
  `pending_approval`; it runs only after a maintainer approves the exact
  commit on the deployment.
- Inputs reach the scripts as environment variables, never interpolated into
  shell code. The token is masked in the log and never written to an output.

## Checking workflows

```sh
node_modules/.bin/tsx apps/github-action/src/lint-workflow.ts .github/workflows/*.yml
```

`lintWorkflow(text)` / `lintWorkflowObject(workflow)` report three patterns:

| Rule | Pattern |
|---|---|
| `pull-request-target-head-checkout` | `pull_request_target` workflow whose job checks out the pull request's head (`head.sha`, `head.ref`, `github.head_ref`, `refs/pull/…`) and references `secrets.` (or keeps the privileged token through `actions/checkout`) |
| `head-code-executed-with-secrets` | a job that checks out the head and later installs, builds or runs code, while referencing secrets |
| `yomorai-action-in-pull-request-target` | this action used with secrets in a `pull_request_target` workflow |

Exit 0: nothing found; 1: a violation; 2: unreadable file. It is a narrow
check for these patterns, not a general workflow audit.

## Status

Covered by `verification/acceptance/github-action.test.ts` (injected `fetch`,
no network) and run locally with `node src/run.ts` in both modes. The
composite `action.yml` runs in local mode on a GitHub-hosted runner in
`.github/workflows/action-selftest.yml` (pull requests, pushes to `main`,
nightly). Forward mode has not run on a hosted runner.
