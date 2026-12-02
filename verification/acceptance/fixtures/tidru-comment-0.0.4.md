## Yomorai review

Commit `3b4218b` compared with production (base `49b6659`)

**✅ Looks as intended:** 2 changes that the pull request describes (Home › Section \("Find the role worth moving for."\) › element; Home › Section \("Find the role worth moving for."\) › text "Free while in beta · No credit card"), and nothing else changed visibly. Minor differences are listed under Details.

### ● As intended

- ● [Home › Section \("Find the role worth moving for."\) › element](https://preview.tidru-landing.pages.dev/#main) · [production](https://gotidru.com/#main) · [dashboard](https://yomorai.example.workers.dev/maker/tidru-landing/reviews/rev_1m8w99201y6zpw06ad2/findings/F-001) — Div element moved about 38 px up. Seen on desktop and mobile. Described in the PR: “Adds a short note under the hero's \*\*Start mapping\*\* and \*\*How it works\*\*…”. It moved by exactly the height of an intended addition, so it follows from it.
  - **AI assessment:** The hero content container shifted up and grew by the height of the new note, consistent with adding the beta note below the hero buttons. This matches the expected visual change on the home page hero.
- ● [Home › Section \("Find the role worth moving for."\) › text "Free while in beta · No credit card"](https://preview.tidru-landing.pages.dev/#:~:text=Free%20while%20in%20beta%20%C2%B7%20No%20credit%20card) · [dashboard](https://yomorai.example.workers.dev/maker/tidru-landing/reviews/rev_1m8w99201y6zpw06ad2/findings/F-002) — P "Free while in beta · No credit card" is visible in preview and absent in production. Seen on desktop and mobile. Described in the PR: “Adds a short note under the hero's \*\*Start mapping\*\* and \*\*How it works\*\*…”.
  - **AI assessment:** The added paragraph 'Free while in beta · No credit card' under the hero buttons is exactly the note the PR intends to add on the home page.

<details>
<summary>Technical details</summary>

Findings, in order: `F-001`, `F-004` · `F-002`, `F-005`

</details>

### Also in this PR, not in the description

- The appearance of HeroZoom is expected to change wherever rendered, following the change to stylesheets `src/index.css`: "Say the beta is free under the hero buttons".

<details>
<summary>Details</summary>

Counts, each viewport separately: 0 confirmed regressions · 2 unintended changes · 0 inconclusive · 4 intended changes · 0 environmental differences.

#### Other differences (1)

Environmental and informational differences; they do not affect the verdict.

- ▲ Unintended change · Info · DOM · `F-003`, `F-006` · Home (on desktop and mobile) — **Observed:** 0 non\-semantic element\(s\) removed and 1 added in preview. **AI assessment:** Exactly one non\-semantic node \(the new paragraph\) was added, matching the intended DOM addition of the note.

#### Pages and scenarios

2 scenarios compared in both environments; 6 not fully compared. Viewports: desktop and mobile.

Production's commit is unknown, so differences in parts this pull request doesn't touch may come from production being older than the base. Add `readiness.buildIdPath` to production to tell them apart.

- **Not planned (the pull request does not affect this route)**: `/privacy`, `/terms`, `/support` — the pull request does not affect this route and it is not configured as critical

#### What this PR intends

This PR adds a small muted note reading "Free while in beta · No credit card" below the hero's Start mapping and How it works buttons on the home page, plus a build\-id tooling change not described in the title or description.

- `I-1` (intended change) Say the beta is free under the hero buttons.
- `I-2` (expected visual change) The appearance of HeroZoom is expected to change wherever rendered, following the change to stylesheets src/index.css: "Say the beta is free under the hero buttons".
- `I-3` (intended change) Adds a short note under the hero's Start mapping and How it works buttons.
- `I-4` (expected visual change) The home page hero gains one small line of muted text below the buttons on desktop and mobile.
- `I-5` (must remain unchanged) Nothing else on the page should change.

**◌ Uncertainty: medium**
- Application files changed but no route could be linked to them.
- The diff also modifies package.json's build script and adds tools/build\-id.mjs, which the title and description do not mention.
- Routes reached by the changed files is empty, so the route list for the hero change is inferred from the description's reference to the home page hero.
- Open question: Which routes render the changed modules?
- Open question: Is the build script change \("tsc \-b &amp;&amp; vite build &amp;&amp; node tools/build\-id.mjs"\) and the new tools/build\-id.mjs file intended as part of this PR, or leftover tooling that should be reviewed separately?

#### Run details

- Models: @​cf/zai\-org/glm\-5.3 (intent, AI assessments, AI visual descriptions). Labels and verdicts are decided by deterministic rules, not by a model.
- Ignored runtime events: 0 (matched configured ignore rules)
- Masked regions: 0 (excluded from visual comparison)
- Test candidates: 0
- Cost: $0.0336
- Analyses: visual completed · DOM completed · accessibility completed · functional completed · performance skipped (no routes are configured for performance measurement) · runtime completed

</details>

[Open the review and its evidence in the dashboard](https://yomorai.example.workers.dev/maker/tidru-landing/reviews/rev_1m8w99201y6zpw06ad2) · Review `rev_1m8w99201y6zpw06ad2` · generated 2026\-12\-02T21:08:48.229Z

<!-- yomorai:review -->
