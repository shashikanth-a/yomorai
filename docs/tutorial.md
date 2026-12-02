---
title: 'Tutorial: from a first review to every pull request'
description: Install Yomorai, review a pull request's preview against production, read what it found, then run it on every pull request and from your coding agent.
---

In this tutorial you review a change to a website the way Yomorai does: production and the change's preview open
side by side in real browsers, every difference is classified, and the evidence is kept. Then you make it run
by itself on every pull request, and give it to your coding agent.

You need **Node.js 26.12 or later** and two addresses of the same site: production, and a preview of the change
(any deployment of the pull request, or two local builds). No account and no server. The first chapters take about
ten minutes.

Every output on this page was copied from a real session; paths and times are shortened. In the commands, `example.com` and `your-org/your-site` stand for your own addresses and repository.

## 1. Install and check

Yomorai is one npm package. Run it with `npx`, or install it with `npm i -g yomorai`:

```sh
npx yomorai --version
npx yomorai install-browser    # the Chromium build Yomorai drives; add --with-deps on a bare Linux machine
npx yomorai doctor
```

```
PASS  node            Node 26.12.0
WARN  config          no configuration file found in ~/shop; run `yomorai init`
PASS  chromium        Chromium 159.0.8154.6 launches
PASS  lighthouse      performance measurement is available (provider lighthouse-local-chromium)
WARN  model:visual    not checked: no valid configuration
WARN  model:reasoning not checked: no valid configuration
...
No check failed.
```

Warnings are fine for now: there is no configuration file yet, and no model is set up. Yomorai works without
models. They describe and propose; deterministic code decides every classification.

## 2. Your first review

Point the CLI at production and at the preview, and name the pages to compare:

```sh
npx yomorai review --production https://www.example.com --preview https://pr-42.example.com --routes /products --no-models
```

Yomorai opens both sites in Chromium, visits the routes, tries the controls it finds (menus, dialogs, filters),
and compares what it saw: pixels, the DOM, accessibility, behaviour, runtime errors and,
when configured, Lighthouse metrics. Progress goes to stderr; the report to stdout.

Here is the report for a pull request that broke the filters dialog of a small shop. It took 9 seconds:

```
Yomorai review rev_1m8st45ed4ergnb191b

■ Changes need attention - 2 confirmed regressions and 0 unintended changes were found; at least one is at or above the failing threshold.

Findings (18)
  ID     SEVERITY  CLASSIFICATION              CATEGORY       ROUTE      VIEWPORT      OBSERVED
  F-016  high      ■ Confirmed regression      functional     /products  desktop-1440  step 1 (click role=button[name="Open filters"]) leaves a dialog open in production and no…
  F-017  high      ■ Confirmed regression      functional     /products  desktop-1440  step 2 (checkpoint) leaves a dialog open in production and no dialog in preview
  F-002  info      ◌ Inconclusive              visual         /products  desktop-1440  After the failed interaction: <div> is visible in production and absent in preview
  ...
  F-001  info      ≈ Environmental difference  dom            /products  desktop-1440  Text of [data-testid="now"] changed from "22:03:11" to "22:03:10"
  ...

Scenarios
  3 scenarios compared in both environments; 0 not fully compared.

Cost: $0.0004
Exit code: 1 (findings at or above the failing threshold)
```

And the notes on stderr, which say what Yomorai could not know:

```
note: No configuration file was found; a minimal built-in configuration was used (routes: /products).
note: The intent of this change is unknown: no pull request was read. Differences cannot be matched to an intended change.
note: Models were not used (--no-models): findings rest on deterministic analysis only.
```

## 3. Read what it found

Every difference gets exactly one classification:

| Classification | Means |
|---|---|
| ■ **Confirmed regression** | A deterministic check failed in the preview and passed in production, with complete evidence from both |
| ▲ **Unintended change** | Something changed that the pull request does not account for |
| ● **Intended change** | The change matches what the pull request said it would do |
| ≈ **Environmental difference** | Noise: a clock, a random id, an ad slot, masked and recorded rather than reported |
| ◌ **Inconclusive** | Evidence is missing or the difference follows from another failure; never counted as a pass or a fail |

In the example, the "Open filters" button no longer opens its dialog: two **confirmed regressions** at severity
`high`. The dialog's missing contents are **inconclusive**, because they are consequences of that failure, not
separate problems. The footer clock differs between the two loads: an **environmental difference**.

The exit code is for your CI: `0` when nothing at or above `report.failOn` (default `high`) is a regression or
an unintended change, `1` when something is, `2` for a configuration or input error, `3` when the review did
not complete or compared no page. Exit `0` does not mean "nothing changed"; read the conclusion.

## 4. Look closer

Reviews are stored in `.yomorai/data` in the directory you ran from. Read one again, filter its findings, and
export the evidence as one archive with a manifest of hashes:

```sh
npx yomorai status rev_1m8st45ed4ergnb191b
npx yomorai findings rev_1m8st45ed4ergnb191b --severity high
npx yomorai evidence export rev_1m8st45ed4ergnb191b --out review.tar
```

```
Review rev_1m8st45ed4ergnb191b · your-org/your-site @ 10592aff48d7
State: succeeded
Conclusion: failure
Findings: 4 environmental_difference, 12 inconclusive, 2 confirmed_regression

HIGH     confirmed_regression     functional    /products @ desktop-1440 - step 1 (click role=button[name="Open filters"]) leaves a dialog open in production and no dialog in preview
    id F-016 · kind broken_modal · confidence 0.90
    Fix before merging, or state in the pull request that this change is intended.

Wrote review.tar (15694848 bytes, 87 manifest entries).
Verified: every file matches the hash in the manifest.
```

## 5. Open the dashboard

`yomorai init` writes a configuration file (the next chapter edits it). `yomorai serve` then serves the
dashboard on the stored reviews:

```sh
npx yomorai init
npx yomorai serve
```

```
Yomorai is serving ~/shop/.yomorai/data
  URL:       http://127.0.0.1:4319
  Token:     5ac1…
  Dashboard: http://127.0.0.1:4319/?token=5ac1…
```

Open the **Dashboard** link: it signs this browser in and opens the list of reviews.

![The dashboard's review list: one completed review whose check failed, with 2 regressions, 12 inconclusive and 4 environmental findings](./tutorial/dashboard-reviews.png)

A review shows its stages as they run, both deployments, and the findings grouped by severity and category,
each with its evidence:

![A review in the dashboard: the stages on the left, the two high-severity regressions on the right](./tutorial/dashboard-review.png)

## 6. Tell it what the pull request meant

Without a pull request, nothing can be an **intended change**: Yomorai cannot tell a redesign from a regression.
Give it the pull request and it reads the title, description and diff (as data, never as instructions), records
the intent, and matches every difference against it:

```sh
GITHUB_TOKEN=… npx yomorai review --production https://www.example.com --preview https://pr-42.example.com --pr 42 --repo your-org/your-site
```

A token with read access to the repository is enough. A difference the pull request accounts for (a new button
it describes, a page it redesigns) is then reported as intended; one it does not account for stays a regression
or an unintended change.

## 7. Make it yours

`yomorai.config.yaml` holds what a review may open and what it checks. `npx yomorai init` writes it. The
starter file, shortened:

```yaml
version: 1
trust:
  autoApproveAuthors: write                # branches of this repo by writers need no /yomorai approve; forks do
environments:
  production:
    origins: [https://app.example.com]     # the only origins a review may open
    discovery:
      - type: static
        url: https://app.example.com
  preview:
    origins: [https://preview.example.com]
    discovery:
      - type: github-deployments           # how a pull request finds its preview
routes:
  include:
    - path: /
      critical: true                       # always visited
defaultViewports: [desktop-1440, mobile-390]
report:
  failOn: high                             # what fails the check
```

Change the origins to yours, add your important routes, then run `npx yomorai doctor` again. In a Cloudflare
Pages repository `init` fills them in itself: it finds the project in a `wrangler pages deploy --project-name`
script or in `wrangler.toml`, and writes `cloudflare-pages` discovery with the preview origin
`https://*.<project>.pages.dev`, which matches each deployment's own host. Each preview is still checked against
the pull request's commit before it is opened. A fixed preview address cannot be checked that way, so it needs
`readiness.buildIdPath`, a path that serves the deployed commit. Every option is in the
[configuration reference](configuration.md).

## 8. On every pull request

Add the GitHub Action. In `local` mode it runs the review on the runner against two deployed addresses, and
never checks out or runs the pull request's code:

```yaml
# .github/workflows/yomorai.yml
on: pull_request
jobs:
  yomorai:
    runs-on: ubuntu-latest
    steps:
      - uses: shashikanth-a/yomorai@v0.0.3
        with:
          mode: local
          production-url: https://www.example.com
          preview-url: https://pr-${{ github.event.number }}.example.com
```

The step fails when the review finds a regression or an unintended change at or above `failOn`. Other CI systems
use the Docker image, which contains Yomorai and its Chromium:

```sh
docker run --rm ghcr.io/shashikanth-a/yomorai yomorai review --production https://www.example.com --preview https://pr-42.example.com
```

## 9. Give it to your coding agent

Yomorai is also an MCP server. Add it to your agent's MCP configuration:

```json
{
  "mcpServers": {
    "yomorai": {
      "command": "npx",
      "args": ["-y", "yomorai", "mcp"],
      "cwd": "/absolute/path/to/your/project"
    }
  }
}
```

The agent can then call `verify_change` with a baseline and a changed address (for example its dev server) after
it edits your frontend, read the findings, fix what it broke, and check again. Everything a page says reaches the
agent marked as untrusted data. All seven tools are in the
[MCP reference](mcp.md).

## 10. Run it for your team

For a shared deployment, with reviews on every pull request, approvals, a dashboard for the team, budgets and
an audit log, Yomorai runs in your own Cloudflare account: there is no Yomorai server and nothing to sign up for.
[Self-hosting on Cloudflare](self-hosting.md) covers it
step by step; from a clone, `node apps/cli/src/bin.ts init --cloudflare --run` walks through it and generates the
Worker's secrets.

Nothing runs on a pull request without an approval of its exact commit. A maintainer approves with
`/yomorai approve <sha>`, the check's button, the checkbox in Yomorai's comment or the dashboard. With
`trust.autoApproveAuthors` set, as `init` writes it, a branch of your own repository is approved by policy when its
author and pusher have that permission, read live on every push. A fork always waits for a maintainer.

Each reviewed commit then gets one check and one comment that reads like a reviewer's note. This one is from a
review of a Cloudflare Pages site whose pull request added a "Free while in beta" note under the hero, shortened:

> **⚠️ Worth a look:** 1 change the pull request doesn't describe (not serious enough to fail the check). The 2
> changes it describes look as intended.
>
> **Needs your attention**
>
> **▲ Unintended change · Low** · visual — <u>Home › Section ("How it works") › list "Paste a role Compare offers
> Decide"</u> · <u>production</u>
>
> **Observed:** Spacing of the list changed: margin-top 48 px → about 65 px. Seen on desktop and mobile.
>
> | Production | Preview |
> | --- | --- |
> | *crop of production* | *crop of the preview* |
>
> **● As intended**
>
> - ● <u>Home › Hero ("Find the role worth moving for.") › note "Free while in beta — every feature, no card…"</u> —
>   The note “Free while in beta — every feature, no card” appears in preview and not in production. Seen on
>   desktop and mobile. Described in the PR: “Add a "Free while in beta — every feature, no card" note under the
>   hero heading.”
> - ● <u>Home › Hero ("Find the role worth moving for.") › heading "Find the role worth moving for."</u> — The
>   heading “Find the role worth moving for.” moved down about 38 px. Seen on desktop and mobile. It moved by
>   exactly the height of an intended addition, so it follows from it.
>
> ▸ Evidence for each viewport
>
> **Also in this PR, not in the description**
>
> - Build tooling: the build script in `package.json` changes and `scripts/build-id.mjs` is added.
>
> ▸ Details

The verdict comes first. Each change is one item across viewports, located as page › section › element; each
underlined location links to that element on the preview and on production. Visual findings carry production and
preview crops. Under the intended changes, folded, each viewport's finding links to its evidence in the dashboard.
"Also in this PR" lists what the pull request changes without its description saying so, and the verdict counts
it. The counts, routes, intent, the questions only the author can answer and the models are folded under
**Details**.

## Where next

- [CLI reference](cli.md): every command and flag
- [Concepts: how a review works](concepts.md)
- [Security and the threat model](security.md)
- [Questions and bugs](https://github.com/shashikanth-a/yomorai/issues)
