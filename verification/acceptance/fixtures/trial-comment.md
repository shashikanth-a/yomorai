## Yomorai review

Commit `3f9c2a1` compared with base `9e8d7c6` · the commit production was built from is unknown

**⚠️ Needs a look:** 1 change the pull request does not describe, below the failing threshold. The 2 changes it describes look as intended.

### Needs your attention

**▲ Unintended change · Low** · visual — [Home › Section \("How it works"\) › list "Paste a role Compare offers Decide"](https://3f9c2a1.offer-compass.pages.dev/#how-it-works) · [production](https://offercompass.app/#how-it-works)

**Observed:** Spacing of section element changed: margin\-top 48 px → about 65 px. Seen on desktop and mobile.
- **AI assessment:** The extra space probably follows from the new note above it.
- The AI thinks this matches the pull request's intent, but Yomorai could not confirm it: intent quote not found.
- **AI suggested action:** Confirm the larger gap above "How it works" is wanted; it is outside what the description covers.
- [Evidence in the dashboard](https://yomorai.example.dev/reviews/rev_trial01#finding-F-003)

| Production | Preview |
| --- | --- |
| ![Production, desktop](https://yomorai.example.dev/api/comment-images/crop-a/1767225600/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA) | ![Preview, desktop](https://yomorai.example.dev/api/comment-images/crop-b/1767225600/BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB) |

<details>
<summary>Technical details</summary>

Findings `F-003`, `F-007` · confidence 80% · Selector: `body/div[1]/main/section[3]`

</details>

### As intended

- ● Intended change: [Home › Hero \("Find the role worth moving for."\) › note "Free while in beta — every feature, no c…"](https://3f9c2a1.offer-compass.pages.dev/#:~:text=Free%20while%20in%20beta,no%20card) · [dashboard](https://yomorai.example.dev/reviews/rev_trial01#finding-F-001) — on desktop and mobile: Note "Free while in beta — every feature, no c" is visible in preview and absent in production. Matches `I-1`. (`F-001`, `F-005`)
  - **AI assessment:** The note announces the free beta, which the description asks for.
- ● Intended change: [Home › Hero \("Find the role worth moving for."\) › heading "Find the role worth moving for."](https://3f9c2a1.offer-compass.pages.dev/#:~:text=Find%20the%20role%20worth%20moving%20for.) · [production](https://offercompass.app/#:~:text=Find%20the%20role%20worth%20moving%20for.) · [dashboard](https://yomorai.example.dev/reviews/rev_trial01#finding-F-002) — on desktop and mobile: Heading "Find the role worth moving for." moved about 38 px down. Matches `I-1`. (`F-002`, `F-006`)

### Also in this PR, not in the description

- Adds `scripts/build-id.mjs`, which writes the commit SHA to /build\-id at build time.

<details>
<summary>Details</summary>

Counts, each viewport separately: 0 confirmed regressions · 2 unintended changes · 0 inconclusive · 4 intended changes · 0 environmental differences.

#### Pages and scenarios

2 scenarios compared in both environments; 6 not fully compared. Viewports: desktop and mobile.

- **Not planned (the pull request does not affect this route)**: `/about`, `/pricing`, `/jobs`, `/jobs/[id]`, `/blog`, `/contact`

#### What this PR intends

Adds a "Free while in beta" note under the hero heading.

- `I-1` (expected visual change) A note "Free while in beta — every feature, no card" appears under the hero heading.
- `I-2` (intended change) Adds scripts/build\-id.mjs, which writes the commit SHA to /build\-id at build time.

**◌ Uncertainty: medium**
- Application files changed but no route could be linked to them.
- No route is reached by the changed files.
- Open question: Is the build\-id script meant to ship with this change?

#### Run details

- Models: @​cf/zai\-org/glm\-4.7\-flash (intent); @​cf/google/gemma\-3\-12b\-it (AI assessments). Labels and verdicts are decided by deterministic rules, not by a model.
- Ignored runtime events: 0 (matched configured ignore rules)
- Masked regions: 0 (excluded from visual comparison)
- Test candidates: 0
- Cost: $0.0041
- Analyses: visual completed · DOM completed · accessibility completed · performance not requested

</details>

[Open the review and its evidence in the dashboard](https://yomorai.example.dev/reviews/rev_trial01) · Review `rev_trial01` · generated 2026\-11\-28T16:04:11.000Z
