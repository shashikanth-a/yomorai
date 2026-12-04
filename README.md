# Yomorai

[![npm](https://img.shields.io/npm/v/yomorai?color=0098FF)](https://www.npmjs.com/package/yomorai)
[![CI](https://github.com/shashikanth-a/yomorai/actions/workflows/ci.yml/badge.svg)](https://github.com/shashikanth-a/yomorai/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-24bfa5)](LICENSE)

Yomorai reviews frontend pull requests by opening the production site and the
pull request's preview deployment side by side in a real browser, comparing
what it sees (pixels, DOM, accessibility tree, behaviour, runtime errors,
Lighthouse metrics), and reporting only differences backed by stored evidence.
It works out what the pull request meant to change, so each finding is
classified as an intended change, a confirmed regression, an unintended
change, an environmental difference or inconclusive — and a deterministic gate,
not a model, has the final word on that classification. It is open source
(MIT) and self-hosted: it runs on your machine or in your own Cloudflare
account, and there is no Yomorai-operated service.

> **Status: 0.0.6, pre-1.0.** The local engine, the CLI and the MCP server are
> covered by tests. The Cloudflare deployment has reviewed a live pull request
> of a real repository end to end on a Workers Paid account, GitHub side
> included (webhooks, approval, check runs and their buttons, the comment,
> Re-run), in about 70 s for a four-page site. Read
> [Status and known limitations](docs/status.md) before relying on it.

## How a review works

1. A pull request event arrives (or you run the CLI). The review is bound to
   the exact head commit.
2. Nothing runs without an approval of that exact commit. A maintainer
   approves it (`/yomorai approve <sha>`, the check-run button, the checkbox
   in Yomorai's comment, the dashboard or the CLI), or starts it by asking:
   `/yomorai review`, the check's **Run review** or **Run again** button,
   GitHub's **Re-run**, or **Re-run** in the dashboard is the maintainer's
   approval of the head, and a finished review is run again as a new review
   of the same commit. Or, if the repository opts
   in with `trust.autoApproveAuthors`, policy does, for a branch of the
   repository itself whose author and pusher hold that permission, read live
   on every push. A fork always needs a maintainer. A new push invalidates the
   approval. *(A local CLI review goes through the same approval step, with
   you recorded as the approver of the commit.)*
3. The production and preview deployments are discovered and checked.
4. The pull request's intent and affected routes are inferred from its diff,
   description and the route map (with a model, if you configure one).
5. Scenarios are planned and run in preview, then twice in production — which
   is read-only: requests that could change data are blocked.
6. Evidence is compared deterministically; a model may describe and propose,
   a fixed gate decides each classification ([choosing models](docs/models.md)).
7. One check run and one comment are published for that commit, never for a
   stale one. Evidence is stored content-addressed and write-once.

## Install

Requires Node 26.12 or newer.

```sh
npx yomorai install-browser         # once: the Chromium build its Playwright expects
npx yomorai review --production https://www.example.com --preview https://preview.example.com --routes /,/pricing
echo $?   # 0 clean, 1 regressions found, 2 configuration or input error, 3 incomplete
```

Local servers work too (`http://localhost:4173`). With `GITHUB_TOKEN` set,
`--pr 42 --repo owner/name` reads the pull request so intended changes can be
told from regressions. `npx yomorai init` writes a starter configuration
(for a Cloudflare Pages project, with Pages discovery and the
`https://*.<project>.pages.dev` preview origin already filled in);
[`docs/quick-start.md`](docs/quick-start.md) walks through it and the output,
and [`docs/cli.md`](docs/cli.md) lists every command.

### For coding agents (MCP)

[![Install in VS Code](https://img.shields.io/badge/VS_Code-VS_Code?style=flat-square&label=Install%20Server&color=0098FF)](https://insiders.vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522yomorai%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522yomorai%2522%252C%2522mcp%2522%255D%257D)
[![Install in VS Code Insiders](https://img.shields.io/badge/VS_Code_Insiders-VS_Code_Insiders?style=flat-square&label=Install%20Server&color=24bfa5)](https://insiders.vscode.dev/redirect?url=vscode-insiders%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522yomorai%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522yomorai%2522%252C%2522mcp%2522%255D%257D)
[![Add to Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/en/install-mcp?name=yomorai&config=eyJjb21tYW5kIjoibnB4IC15IHlvbW9yYWkgbWNwIn0%3D)

Or add it to any MCP client's configuration:

```json
{
  "mcpServers": {
    "yomorai": { "command": "npx", "args": ["-y", "yomorai", "mcp"] }
  }
}
```

The agent serves a baseline and a changed build and calls `verify_change` to
see what its change did to the page, then fixes and calls it again. Tools and
safety: [`docs/mcp.md`](docs/mcp.md). Agents working *on* this repository:
[`AGENTS.md`](AGENTS.md).

### On every pull request

**GitHub Action**, reviewing two deployed URLs on the runner
([all inputs](docs/github-action.md)):

```yaml
on: pull_request
jobs:
  yomorai:
    runs-on: ubuntu-latest
    steps:
      - uses: shashikanth-a/yomorai@v0.0.6
        with:
          mode: local
          production-url: https://www.example.com
          preview-url: https://pr-${{ github.event.number }}.example.com
```

**Any other CI** (GitLab, Jenkins, Buildkite): the Docker image has the CLI
and Chromium ready:

```sh
docker run --rm ghcr.io/shashikanth-a/yomorai yomorai review --production https://www.example.com --preview https://pr-42.example.com
```

In GitLab CI, for example:

```yaml
yomorai:
  image: ghcr.io/shashikanth-a/yomorai:0.0.6
  script:
    - yomorai review --production https://www.example.com --preview "https://mr-$CI_MERGE_REQUEST_IID.example.com"
```

**Self-hosted on Cloudflare**: a GitHub App, reviews on Workers, Durable
Objects and Browser Run, a dashboard.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/shashikanth-a/yomorai/tree/deploy)

The button deploys the Worker and the dashboard into your Cloudflare account
(D1, R2, Durable Objects, the review Workflow); then open `/setup` on it to
create your GitHub App, whose credentials stay encrypted in your own database.
Performance analysis (the Lighthouse container) is not part of it
([One-click deploy](docs/self-hosting.md#one-click-deploy)). Or deploy from a
clone of this repository: `node apps/cli/src/bin.ts init --cloudflare --run` walks
through the installation and generates the Worker's secrets, and
`yomorai deploy-config` and `yomorai doctor` keep a hand deploy's Wrangler
configuration in step with each release
([`docs/self-hosting.md`](docs/self-hosting.md)). Several teams,
each with their own Cloudflare account, each run their own deployment
([Several teams](docs/self-hosting.md#several-teams)).

### From a clone (contributors)

Requires Node 26 and pnpm 10.

```sh
git clone https://github.com/shashikanth-a/yomorai && cd yomorai
pnpm install
pnpm exec playwright install chromium
pnpm tsx scripts/review-variant.ts functional-regression   # a full review of a bundled sample variant, about 15 s
pnpm verify                                                # everything CI checks, about 7 minutes
```

[`CONTRIBUTING.md`](CONTRIBUTING.md) covers the rest.

## What runs where

| Where | What |
|---|---|
| Your machine or CI runner | The CLI (`yomorai review`), the MCP server and the GitHub Action's local mode: the same engine with local Chromium, SQLite and an evidence folder. |
| Your Cloudflare account | The optional deployment: one Worker (webhooks, API, dashboard), a Workflow per review, a Durable Object per repository and per installation, Browser Run, D1, R2, Workers AI, and a container for Lighthouse. |
| Third parties you choose | GitHub (your GitHub App), model providers you configure (none by default), a trace destination you configure (none by default). |

No Yomorai-operated service exists, and nothing is sent anywhere you did not
configure.

## Documentation

[`docs/README.md`](docs/README.md) is the index: quick start, concepts,
configuration reference, [choosing models](docs/models.md), CLI, MCP server,
GitHub Action, self-hosting, architecture, security model, providers,
observability, verification, troubleshooting and status.

## Status and limitations in brief

- Implemented and tested locally: the engine, the CLI, the MCP server, the
  coordinator and budget protocols (also checked against TLA+ models), the
  production guard, the classification gate, storage and audit chain.
- Run on Cloudflare against a live pull request: the Worker, Workflows,
  Durable Objects, Browser Run, D1, R2 and Workers AI, with the GitHub App,
  webhooks, approval, check runs, the comment and Re-run.
- Live models: Workers AI (`glm-5.3`, `qwen3.8-27b`, `gemma-4-26b-a4b-it`)
  through the deployment. DeepSeek and other OpenAI-compatible providers are
  tested against recorded response shapes only.
- Not yet verified on the deployment: the Lighthouse container, pre-capture
  and authenticated scenarios. Human-assisted sign-in is unavailable there;
  an authenticated scenario without a `counterpart` runs in only one
  environment. The full list is in [docs/status.md](docs/status.md).

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).
The threat model is in [docs/security/threat-model.md](docs/security/threat-model.md).

## Licence

MIT — see [LICENSE](LICENSE).
