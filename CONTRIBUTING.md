# Contributing to Yomorai

Thank you for helping. Yomorai is a verification tool, so the bar for a change is evidence that it does what it says.

## Before you start

- Requirements live in `openspec/`. Behaviour changes start as an OpenSpec change (`openspec/changes/<name>/`) with a proposal and spec deltas; code follows.
- Every requirement has a stable ID (for example `LIFE-004`). Tests that verify a requirement carry its ID in the test title: `it('[LIFE-004] ignores a duplicate delivery', ...)`.
- Critical protocols are modelled in `formal/`. If you change approval, execution, budget, isolation or classification logic, change the model in the same pull request and keep `pnpm tlc` green.

## Setup

```
nvm use            # Node 26 LTS
corepack enable    # or install pnpm 10
pnpm install
pnpm typecheck && pnpm lint && pnpm test
pnpm tlc           # needs Java 11+
pnpm verify        # everything CI checks, in parallel, then the release gate
```

`pnpm verify` runs every check the release gate needs (typecheck, lint,
boundaries, traceability, every test project, the Playwright suites, TLC and the
named mutations) at the same time within a budget of cores, prints a line as
each stage starts and ends, keeps each stage's full output in
`verification/reports/logs/`, and ends with the release report, the gate and a
timing table. It fails if any stage fails or if any browser it started is still
running at the end. See [docs/verification.md](docs/verification.md#running-everything-pnpm-verify).

## Rules of the codebase

1. **The engine is portable.** Nothing under `packages/` except `adapters-cloudflare` may import Cloudflare modules. `pnpm lint` enforces this.
2. **Deterministic first.** Models describe and propose; deterministic code decides. Do not move a decision into a prompt.
3. **No invented evidence.** If something was not observed, the code says so. Missing data is an evidence gap, never a pass or a fail.
4. **Secrets never reach logs, evidence, reports or prompts.** New data paths to a model go through the allowlisted projection and the redactor.
5. **Typed boundaries.** Data crossing a package or network boundary is validated with a schema from `packages/schemas`.

## Pull requests

- Keep them focused; one concern per pull request.
- Include tests. A requirement is not verified because code for it exists.
- Fill in the pull request template, including the AI assistance line.

### AI assistance

Using AI tools is fine. **Say so in the pull request description** — whether you used them and for what (for example "AI assistance: yes — drafted the tests, I reviewed and edited every line"). You are responsible for everything you submit, however it was written, and reviewers may ask you to explain any part of it.

Do not add tool attribution to commit messages: no `Co-Authored-By` trailers for tools, no "generated with" footers. Disclosure belongs in the pull request description, where reviewers read it.

## Commit messages

Imperative mood, a short subject line, and a body that explains why when the diff does not. Reference requirement IDs where useful.

## Releases (maintainers)

1. Bump `version` in `package.json` and `server.json` (a test keeps them equal) and add a `CHANGELOG.md` entry.
2. Push a tag `v<version>` on `main`. The release workflow runs every gate again, then stages the npm package
   through trusted publishing (no npm token exists).
3. Approve the staged version on npmjs.com with your second factor. Nothing reaches npm without this.
4. The workflow then lists the version in the MCP Registry, pushes the Docker image to GHCR and publishes the
   GitHub release with the verification report. To list the Action on GitHub Marketplace, edit that release and
   tick "Publish this Action to the GitHub Marketplace".

## Security issues

Do not open a public issue. See `SECURITY.md`.

## Licence

By contributing you agree that your contribution is licensed under the MIT licence.
