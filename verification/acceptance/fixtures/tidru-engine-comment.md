## Yomorai review

Commit `bbbbbbb` compared with production (base `aaaaaaa`)

**✅ Looks as intended:** the 2 changes the pull request describes appear as described, and nothing else changed on the 2 page views compared. The pull request also makes 1 change its description doesn't mention; it is listed under “Also in this PR”.

### ● As intended

- ● [Home › Section \("Map your codebase"\) › content block \(hero\-content\)](https://preview.example.com/) · [production](https://app.example.com/) · [dashboard](https://yomorai.example.workers.dev/acme/atlas/reviews/rev_1/findings/F-001) — The content block \(hero\-content\) moved up about 38 px. Seen on desktop and mobile. Described in the PR: “Adds a short note under the hero's Start mapping and How it works buttons…” It moved by exactly the height of an intended addition, so it follows from it.
  - **AI assessment:** The pull request may intend this, but the changed files reach no route.
- ● [Home › Section \("Map your codebase"\) › text "Free while in beta · No credit card"](https://preview.example.com/#:~:text=Free%20while%20in%20beta%20%C2%B7%20No%20credit%20card) · [dashboard](https://yomorai.example.workers.dev/acme/atlas/reviews/rev_1/findings/F-002) — The text “Free while in beta · No credit card” appears in preview and not in production. Seen on desktop and mobile. Described in the PR: “Adds a short note under the hero's Start mapping and How it works buttons…”
  - **AI assessment:** The pull request may intend this, but the changed files reach no route.

<details>
<summary>Evidence for each viewport</summary>

- Content block \(hero\-content\): [desktop F-001](https://yomorai.example.workers.dev/acme/atlas/reviews/rev_1/findings/F-001) · [mobile F-004](https://yomorai.example.workers.dev/acme/atlas/reviews/rev_1/findings/F-004)
- Text “Free while in beta · No…”: [desktop F-002](https://yomorai.example.workers.dev/acme/atlas/reviews/rev_1/findings/F-002) · [mobile F-005](https://yomorai.example.workers.dev/acme/atlas/reviews/rev_1/findings/F-005); DOM count: [desktop F-003](https://yomorai.example.workers.dev/acme/atlas/reviews/rev_1/findings/F-003) · [mobile F-006](https://yomorai.example.workers.dev/acme/atlas/reviews/rev_1/findings/F-006)

</details>

### Also in this PR, not in the description

- Build tooling: the build script in `package.json` changes and `tools/build-id.mjs` is added.

<details>
<summary>Details</summary>

Counts, each viewport separately: 0 confirmed regressions · 0 unintended changes · 0 inconclusive · 6 intended changes · 0 environmental differences.

#### Pages and scenarios

2 scenarios compared in both environments; 0 not fully compared. Viewports: desktop and mobile.

Production's commit is unknown, so differences in parts this pull request doesn't touch may come from production being older than the base. Add `readiness.buildIdPath` to production to tell them apart.

#### What this PR intends

Adds a short beta note under the hero buttons and smooths in\-page scrolling.

- Intended change: Say the beta is free under the hero buttons.
- From the diff: The appearance of HeroZoom is expected to change wherever rendered, following the change to stylesheets src/index.css: "Say the beta is free under the hero buttons".
- Intended change: In\-page scrolling becomes smooth.
- Expected visual change: Adds a short note under the hero's Start mapping and How it works buttons: "Free while in beta · No credit card".
- Expected visual change: The home page hero gains one small line of muted text below the buttons on desktop and mobile.

**◌ Uncertainty: medium**
- 2 reasons about Yomorai's own analysis are left out here; the full review lists them.

What Yomorai couldn't determine from the pull request, for its author to answer:

- Are the change to the build script in `package.json` and the new file `tools/build-id.mjs` meant to be part of this pull request?

#### Run details

- Models: scripted-reasoner (intent, AI assessments). Labels and verdicts are decided by deterministic rules, not by a model.
- Ignored runtime events: 0 (matched configured ignore rules)
- Masked regions: 0 (excluded from visual comparison)
- Test candidates: 0
- Cost: $0.0003
- Analyses: visual completed · DOM completed · accessibility not requested · functional not requested · performance not requested · runtime not requested

</details>

[Open the review and its evidence in the dashboard](https://yomorai.example.workers.dev/acme/atlas/reviews/rev_1) · Review `rev_1` · generated 30 Nov 2026, 10:00 UTC
