## Yomorai review

Commit `3f9c2a1` compared with production (base `9e8d7c6`)

**⚠️ Worth a look:** 1 change the pull request doesn't describe (not serious enough to fail the check). The 2 changes it describes look as intended.

### Needs your attention

**▲ Unintended change · Low** · visual — [Home › Section \("How it works"\) › list "Paste a role Compare offers Decide"](https://3f9c2a1.offer-compass.pages.dev/#how-it-works) · [production](https://offercompass.app/#how-it-works)

**Observed:** Spacing of the list “Paste a role Compare offers Decide” changed: margin\-top 48 px → about 65 px. Seen on desktop and mobile.
- **AI assessment:** The extra space probably follows from the new note above it.
- The AI thinks this matches the pull request's intent, but Yomorai couldn't confirm it: the description doesn't mention it.
- **AI suggested action:** Confirm the larger gap above "How it works" is wanted; it is outside what the description covers.
- Evidence in the dashboard: [desktop F-003](https://yomorai.example.dev/maker/offer-compass/reviews/rev_trial01/findings/F-003) · [mobile F-007](https://yomorai.example.dev/maker/offer-compass/reviews/rev_trial01/findings/F-007)

| Production | Preview |
| --- | --- |
| ![Production, desktop](https://yomorai.example.dev/api/comment-images/crop-a/1767225600/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA) | ![Preview, desktop](https://yomorai.example.dev/api/comment-images/crop-b/1767225600/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB) |

<details>
<summary>Technical details</summary>

Confidence 80% · rules `intent_ref_quote_not_found` · Selector: `body/div[1]/main/section[3]`

</details>

### ● As intended

- ● [Home › Hero \("Find the role worth moving for."\) › note "Free while in beta — every feature, no card…"](https://3f9c2a1.offer-compass.pages.dev/#:~:text=Free%20while%20in%20beta,no%20card) · [dashboard](https://yomorai.example.dev/maker/offer-compass/reviews/rev_trial01/findings/F-001) — The note “Free while in beta — every feature, no card…” appears in preview and not in production. Seen on desktop and mobile. Described in the PR: “Add a "Free while in beta — every feature, no card" note under the hero heading”.
- ● [Home › Hero \("Find the role worth moving for."\) › heading "Find the role worth moving for."](https://3f9c2a1.offer-compass.pages.dev/#:~:text=Find%20the%20role%20worth%20moving%20for.) · [production](https://offercompass.app/#:~:text=Find%20the%20role%20worth%20moving%20for.) · [dashboard](https://yomorai.example.dev/maker/offer-compass/reviews/rev_trial01/findings/F-002) — The heading “Find the role worth moving for.” moved down about 38 px. Seen on desktop and mobile. Described in the PR: “Add a "Free while in beta — every feature, no card" note under the hero heading”.

<details>
<summary>Evidence for each viewport</summary>

- Note “Free while in beta — every…”: [desktop F-001](https://yomorai.example.dev/maker/offer-compass/reviews/rev_trial01/findings/F-001) · [mobile F-005](https://yomorai.example.dev/maker/offer-compass/reviews/rev_trial01/findings/F-005)
- Heading “Find the role worth moving…”: [desktop F-002](https://yomorai.example.dev/maker/offer-compass/reviews/rev_trial01/findings/F-002) · [mobile F-006](https://yomorai.example.dev/maker/offer-compass/reviews/rev_trial01/findings/F-006)

</details>

### Also in this PR, not in the description

- Adds `scripts/build-id.mjs`, which writes the commit SHA to /build\-id at build time.

<details>
<summary>Details</summary>

Counts, each viewport separately: 0 confirmed regressions · 2 unintended changes · 0 inconclusive · 4 intended changes · 0 environmental differences.

#### Pages and scenarios

2 scenarios compared in both environments; 6 not fully compared. Viewports: desktop and mobile.

Production's commit is unknown, so differences in parts this pull request doesn't touch may come from production being older than the base. Add `readiness.buildIdPath` to production to tell them apart.

- **Not checked, because this pull request doesn't touch them**: `/about`, `/pricing`, `/jobs`, `/jobs/[id]`, `/blog`, `/contact`

#### What this PR intends

Adds a "Free while in beta" note under the hero heading.

- Expected visual change: A note "Free while in beta — every feature, no card" appears under the hero heading.
- Intended change: Adds scripts/build\-id.mjs, which writes the commit SHA to /build\-id at build time.

**◌ Uncertainty: medium**
- Application files changed but no route could be linked to them.
- No route is reached by the changed files.

What Yomorai couldn't determine from the pull request:

- Is the build\-id script meant to ship with this change?

#### Run details

- Models: @​cf/zai\-org/glm\-4.7\-flash (intent); @​cf/google/gemma\-3\-12b\-it (AI assessments). Labels and verdicts are decided by deterministic rules, not by a model.
- Ignored runtime events: 0 (matched configured ignore rules)
- Masked regions: 0 (excluded from visual comparison)
- Test candidates: 0
- Cost: $0.0041
- Analyses: visual completed · DOM completed · accessibility completed · performance not requested

</details>

[Open the review and its evidence in the dashboard](https://yomorai.example.dev/maker/offer-compass/reviews/rev_trial01) · Review `rev_trial01` · generated 28 Nov 2026, 16:04 UTC
