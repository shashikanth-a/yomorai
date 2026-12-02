## Yomorai review

Commit `961b18a` compared with production (base `c1b843d`)

**⚠️ Worth a look:** 10 changes the pull request doesn't describe (not serious enough to fail the check). The 5 changes it describes look as intended.

### Needs your attention

**▲ Unintended change · Medium** · visual — [/checkout › Form › text "Free delivery on orders over £40."](http://127.0.0.1:54970/checkout#:~:text=Free%20delivery%20on%20orders%20over%20%C2%A340.) · [production](http://127.0.0.1:54969/checkout#:~:text=Free%20delivery%20on%20orders%20over%20%C2%A340.)

**Observed:** P "Free delivery on orders over £40." \(position absolute\) overlaps 1 control\(s\) in preview that it does not overlap in production; also layout shift, size change. Seen on desktop and mobile.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

| Production | Preview |
| --- | --- |
| ![Production, desktop](/evidence/crop-F-002-production.png) | ![Preview, desktop](/evidence/crop-F-002-preview.png) |

<details>
<summary>Technical details</summary>

Findings `F-002`, `F-007` · confidence 80% · Selector: `body/div[1]/main[1]/div[1]/div[2]/section[1]/form[1]/p[1]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › region "Order summary"](http://127.0.0.1:54970/checkout#:~:text=Order%20summary) · [production](http://127.0.0.1:54969/checkout#:~:text=Order%20summary)

**Observed:** Region "Order summary" moved 40 px down; also spacing change. Seen on desktop.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

| Production | Preview |
| --- | --- |
| ![Production, desktop](/evidence/crop-F-001-production.png) | ![Preview, desktop](/evidence/crop-F-001-preview.png) |

<details>
<summary>Technical details</summary>

Finding `F-001` · confidence 80% · Selector: `body/div[1]/main[1]/div[1]/div[2]/section[2]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › region "Delivery details"](http://127.0.0.1:54970/checkout#:~:text=Delivery%20details) · [production](http://127.0.0.1:54969/checkout#:~:text=Delivery%20details)

**Observed:** Pixels differ at 774,643 \(32×11\) with no structural difference accounting for it. Seen on desktop and mobile.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

| Production | Preview |
| --- | --- |
| ![Production, desktop](/evidence/crop-F-003-production.png) | ![Preview, desktop](/evidence/crop-F-003-preview.png) |

<details>
<summary>Technical details</summary>

Findings `F-003`, `F-009` · confidence 80%

</details>

**▲ Unintended change · Low** · visual — [/checkout › Footer › element](http://127.0.0.1:54970/checkout#root) · [production](http://127.0.0.1:54969/checkout#root)

**Observed:** Div element moved 8 px up; also layout shift. Seen on desktop.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

<details>
<summary>Technical details</summary>

Finding `F-005` · confidence 80% · Selector: `body/div[1]/footer[1]/div[1]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Form › image](http://127.0.0.1:54970/checkout#root) · [production](http://127.0.0.1:54969/checkout#root)

**Observed:** Svg element moved about 67 px up and 80 px right. Seen on mobile.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

<details>
<summary>Technical details</summary>

Finding `F-008` · confidence 80% · Selector: `body/div[1]/main[1]/div[1]/div[2]/section[1]/form[1]/p[1]/svg[1]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › region "Order summary"](http://127.0.0.1:54970/checkout#:~:text=Order%20summary) · [production](http://127.0.0.1:54969/checkout#:~:text=Order%20summary)

**Observed:** Region "Order summary" moved about 16 px up; also spacing change. Seen on mobile.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

<details>
<summary>Technical details</summary>

Finding `F-010` · confidence 80% · Selector: `body/div[1]/main[1]/div[1]/div[2]/section[2]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Footer › element](http://127.0.0.1:54970/checkout#root) · [production](http://127.0.0.1:54969/checkout#root)

**Observed:** Div element moved about 8 px up; also layout shift. Seen on mobile.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

<details>
<summary>Technical details</summary>

Finding `F-012` · confidence 80% · Selector: `body/div[1]/footer[1]/div[1]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › region "Delivery details"](http://127.0.0.1:54970/checkout#:~:text=Delivery%20details) · [production](http://127.0.0.1:54969/checkout#:~:text=Delivery%20details)

**Observed:** Pixels differ at 774,643 \(32×11\) with no structural difference accounting for it. Seen on desktop.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

<details>
<summary>Technical details</summary>

Finding `F-014` · confidence 80%

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › region "Delivery details"](http://127.0.0.1:54970/checkout#:~:text=Delivery%20details) · [production](http://127.0.0.1:54969/checkout#:~:text=Delivery%20details)

**Observed:** Pixels differ at 774,643 \(32×11\) with no structural difference accounting for it. Seen on desktop and mobile.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

<details>
<summary>Technical details</summary>

Findings `F-016`, `F-018` · confidence 80%

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › region "Delivery details"](http://127.0.0.1:54970/checkout#:~:text=Delivery%20details) · [production](http://127.0.0.1:54969/checkout#:~:text=Delivery%20details)

**Observed:** Pixels differ at 349,850 \(24×12\) with no structural difference accounting for it. Seen on mobile.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

<details>
<summary>Technical details</summary>

Finding `F-020` · confidence 80%

</details>

### ● As intended

- ● [/checkout › Root \("Checkout"\) › contentinfo](http://127.0.0.1:54970/checkout#root) · [production](http://127.0.0.1:54969/checkout#root) — Footer element moved 16 px up; also size change, spacing change. Seen on desktop. Described in the PR: “footer vertical padding goes from \`\-\-space\-5\` \(24px\) to \`\-\-space\-6\` \(32px\).”.
  - **AI assessment:** The footer padding change is the stated purpose of the pull request.
- ● [/checkout › Root \("Checkout"\) › contentinfo](http://127.0.0.1:54970/checkout#root) · [production](http://127.0.0.1:54969/checkout#root) — Footer element moved about 16 px up; also size change, spacing change. Seen on mobile. Described in the PR: “footer vertical padding goes from \`\-\-space\-5\` \(24px\) to \`\-\-space\-6\` \(32px\).”.
  - **AI assessment:** The footer padding change is the stated purpose of the pull request.
- ● [/checkout › Root \("Homeware made to be used every day"\) › contentinfo](http://127.0.0.1:54970/checkout#root) · [production](http://127.0.0.1:54969/checkout) — Page size changed from 1440×1927 to 1440×1943 CSS pixels. Seen on desktop and mobile. Described in the PR: “footer vertical padding goes from \`\-\-space\-5\` \(24px\) to \`\-\-space\-6\` \(32px\).”.
  - **AI assessment:** A taller footer makes the page taller.
- ● [/checkout › Root \("Membership pricing"\) › contentinfo](http://127.0.0.1:54970/checkout#root) · [production](http://127.0.0.1:54969/checkout) — Page size changed from 1440×1636 to 1440×1652 CSS pixels. Seen on desktop and mobile. Described in the PR: “footer vertical padding goes from \`\-\-space\-5\` \(24px\) to \`\-\-space\-6\` \(32px\).”.
  - **AI assessment:** A taller footer makes the page taller.
- ● [/checkout › Root \("Products"\) › contentinfo](http://127.0.0.1:54970/checkout#root) · [production](http://127.0.0.1:54969/checkout) — Page size changed from 1440×1306 to 1440×1322 CSS pixels. Seen on desktop and mobile. Described in the PR: “footer vertical padding goes from \`\-\-space\-5\` \(24px\) to \`\-\-space\-6\` \(32px\).”.
  - **AI assessment:** A taller footer makes the page taller.

<details>
<summary>Technical details</summary>

Findings, in order: `F-004` · `F-011` · `F-022`, `F-024` · `F-026`, `F-028` · `F-030`, `F-031`

</details>

### Also in this PR, not in the description

- The appearance of the affected components is expected to change wherever rendered, following the change to stylesheets `src/styles/base.css`: "Tidy footer spacing".

<details>
<summary>Details</summary>

Counts, each viewport separately: 0 confirmed regressions · 13 unintended changes · 0 inconclusive · 8 intended changes · 10 environmental differences.

#### Other differences (10)

Environmental and informational differences; they do not affect the verdict.

- ≈ Environmental difference · Info · DOM · `F-006` · /checkout › Footer › element "13:54:32" (on desktop) — **Observed:** Text of \[data\-testid="now"\] changed from "13:54:33" to "13:54:32".
- ≈ Environmental difference · Info · DOM · `F-013` · /checkout › Footer › element "13:54:32" (on mobile) — **Observed:** Text of \[data\-testid="now"\] changed from "13:54:34" to "13:54:32".
- ≈ Environmental difference · Info · DOM · `F-015` · /checkout › Footer › element "13:54:33" (on desktop) — **Observed:** Text of \[data\-testid="now"\] changed from "13:54:38" to "13:54:33".
- ≈ Environmental difference · Info · DOM · `F-017` · /checkout › Footer › element "13:54:34" (on desktop) — **Observed:** Text of \[data\-testid="now"\] changed from "13:54:38" to "13:54:34".
- ≈ Environmental difference · Info · DOM · `F-019` · /checkout › Footer › element "13:54:34" (on mobile) — **Observed:** Text of \[data\-testid="now"\] changed from "13:54:40" to "13:54:34".
- ≈ Environmental difference · Info · DOM · `F-021` · /checkout › Footer › element "13:54:35" (on mobile) — **Observed:** Text of \[data\-testid="now"\] changed from "13:54:40" to "13:54:35".
- ≈ Environmental difference · Info · DOM · `F-023` · /checkout › Footer › element "13:54:33" (on desktop) — **Observed:** Text of \[data\-testid="now"\] changed from "13:54:37" to "13:54:33".
- ≈ Environmental difference · Info · DOM · `F-025` · /checkout › Footer › element "13:54:35" (on mobile) — **Observed:** Text of \[data\-testid="now"\] changed from "13:54:38" to "13:54:35".
- ≈ Environmental difference · Info · DOM · `F-027` · /checkout › Footer › element "13:54:34" (on desktop) — **Observed:** Text of \[data\-testid="now"\] changed from "13:54:37" to "13:54:34".
- ≈ Environmental difference · Info · DOM · `F-029` · /checkout › Footer › element "13:54:35" (on mobile) — **Observed:** Text of \[data\-testid="now"\] changed from "13:54:39" to "13:54:35".

#### Pages and scenarios

8 scenarios compared in both environments; 2 not fully compared. Viewports: desktop and mobile.

Production runs the pull request's base commit, so every difference comes from this pull request or from the environment.

- **Reduced for safety (state-changing steps were not run in production)**: Fill and submit: Place order (`/checkout`) — steps 6 activate a destructive control and are not executed in production

#### What this PR intends

The footer gets more vertical padding.

- `I-1` (intended change) Tidy footer spacing.
- `I-2` (expected visual change) The appearance of the affected components is expected to change wherever rendered, following the change to stylesheets src/styles/base.css: "Tidy footer spacing".
- `I-3` (must remain unchanged) Behaviour of / outside the described change must remain unchanged.
- `I-4` (must remain unchanged) Behaviour of /\* outside the described change must remain unchanged.
- `I-5` (must remain unchanged) Behaviour of /account outside the described change must remain unchanged.
- `I-6` (must remain unchanged) Behaviour of /account/mfa outside the described change must remain unchanged.
- `I-7` (must remain unchanged) Behaviour of /captcha\-login outside the described change must remain unchanged.
- `I-8` (must remain unchanged) Behaviour of /checkout outside the described change must remain unchanged.
- `I-9` (must remain unchanged) Behaviour of /contact outside the described change must remain unchanged.
- `I-10` (must remain unchanged) Behaviour of /login outside the described change must remain unchanged.
- `I-11` (must remain unchanged) Behaviour of /pricing outside the described change must remain unchanged.
- `I-12` (must remain unchanged) Behaviour of /products outside the described change must remain unchanged.
- `I-13` (must remain unchanged) Behaviour of /products/:id outside the described change must remain unchanged.
- `I-14` (must remain unchanged) Behaviour of /search outside the described change must remain unchanged.
- `I-15` (expected visual change) Footer vertical padding increases from 24 px to 32 px.
- `I-16` (must remain unchanged) Nothing else on the page changes.

#### Run details

- Models: fixture-reasoning-model (intent, AI assessments). Labels and verdicts are decided by deterministic rules, not by a model.
- Ignored runtime events: 0 (matched configured ignore rules)
- Masked regions: 2 (excluded from visual comparison)
- Test candidates: 0
- Cost: $0.0008
- Analyses: visual completed · DOM completed · accessibility completed · functional completed · performance skipped (no performance provider is configured) · runtime completed

</details>

Review `rev_1m8vgj4g11kh83p5r30` · generated 2026\-12\-02T13:54:44.882Z