## Yomorai review

Commit `961b18a` compared with production (base `c1b843d`)

**⚠️ Worth a look:** 10 changes the pull request doesn't describe (not serious enough to fail the check). The 5 changes it describes look as intended.

### Needs your attention

**▲ Unintended change · Medium** · visual — [/checkout › Form › text "Free delivery on orders over £40."](http://127.0.0.1:58443/checkout#:~:text=Free%20delivery%20on%20orders%20over%20%C2%A340.) · [production](http://127.0.0.1:58442/checkout#:~:text=Free%20delivery%20on%20orders%20over%20%C2%A340.)

**Observed:** The text “Free delivery on orders over £40.” \(absolute position\) overlaps 1 control in preview but not in production; also layout shift, size change. Seen on desktop and mobile.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

| Production | Preview |
| --- | --- |
| ![Production, desktop](/evidence/crop-F-002-production.png) | ![Preview, desktop](/evidence/crop-F-002-preview.png) |

<details>
<summary>Technical details</summary>

Findings `F-002`, `F-007` · confidence 80% · Selector: `body/div[1]/main[1]/div[1]/div[2]/section[1]/form[1]/p[1]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › region "Order summary"](http://127.0.0.1:58443/checkout#:~:text=Order%20summary) · [production](http://127.0.0.1:58442/checkout#:~:text=Order%20summary)

**Observed:** The section “Order summary” moved down 40 px; also spacing change. Seen on desktop.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

| Production | Preview |
| --- | --- |
| ![Production, desktop](/evidence/crop-F-001-production.png) | ![Preview, desktop](/evidence/crop-F-001-preview.png) |

<details>
<summary>Technical details</summary>

Finding `F-001` · confidence 80% · Selector: `body/div[1]/main[1]/div[1]/div[2]/section[2]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › region "Delivery details"](http://127.0.0.1:58443/checkout#:~:text=Delivery%20details) · [production](http://127.0.0.1:58442/checkout#:~:text=Delivery%20details)

**Observed:** A 32 × 11 px area at 774, 643 looks different, and no change in the page's structure explains it. Seen on desktop and mobile.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

| Production | Preview |
| --- | --- |
| ![Production, desktop](/evidence/crop-F-003-production.png) | ![Preview, desktop](/evidence/crop-F-003-preview.png) |

<details>
<summary>Technical details</summary>

Findings `F-003`, `F-009` · confidence 80%

</details>

**▲ Unintended change · Low** · visual — [/checkout › Footer › inner block \(site\-footer\_\_inner\)](http://127.0.0.1:58443/checkout#root) · [production](http://127.0.0.1:58442/checkout#root)

**Observed:** The inner block \(site\-footer\_\_inner\) moved up 8 px; also layout shift. Seen on desktop.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

<details>
<summary>Technical details</summary>

Finding `F-005` · confidence 80% · Selector: `body/div[1]/footer[1]/div[1]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Form › image](http://127.0.0.1:58443/checkout#root) · [production](http://127.0.0.1:58442/checkout#root)

**Observed:** The image moved up about 67 px and right 80 px. Seen on mobile.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

<details>
<summary>Technical details</summary>

Finding `F-008` · confidence 80% · Selector: `body/div[1]/main[1]/div[1]/div[2]/section[1]/form[1]/p[1]/svg[1]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › region "Order summary"](http://127.0.0.1:58443/checkout#:~:text=Order%20summary) · [production](http://127.0.0.1:58442/checkout#:~:text=Order%20summary)

**Observed:** The section “Order summary” moved up about 16 px; also spacing change. Seen on mobile.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

<details>
<summary>Technical details</summary>

Finding `F-010` · confidence 80% · Selector: `body/div[1]/main[1]/div[1]/div[2]/section[2]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Footer › inner block \(site\-footer\_\_inner\)](http://127.0.0.1:58443/checkout#root) · [production](http://127.0.0.1:58442/checkout#root)

**Observed:** The inner block \(site\-footer\_\_inner\) moved up about 8 px; also layout shift. Seen on mobile.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

<details>
<summary>Technical details</summary>

Finding `F-012` · confidence 80% · Selector: `body/div[1]/footer[1]/div[1]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › region "Delivery details"](http://127.0.0.1:58443/checkout#:~:text=Delivery%20details) · [production](http://127.0.0.1:58442/checkout#:~:text=Delivery%20details)

**Observed:** A 32 × 11 px area at 774, 643 looks different, and no change in the page's structure explains it. Seen on desktop.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

<details>
<summary>Technical details</summary>

Finding `F-014` · confidence 80%

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › region "Delivery details"](http://127.0.0.1:58443/checkout#:~:text=Delivery%20details) · [production](http://127.0.0.1:58442/checkout#:~:text=Delivery%20details)

**Observed:** A 32 × 11 px area at 774, 643 looks different, and no change in the page's structure explains it. Seen on desktop and mobile.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

<details>
<summary>Technical details</summary>

Findings `F-016`, `F-018` · confidence 80%

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › region "Delivery details"](http://127.0.0.1:58443/checkout#:~:text=Delivery%20details) · [production](http://127.0.0.1:58442/checkout#:~:text=Delivery%20details)

**Observed:** A 24 × 12 px area at 349, 850 looks different, and no change in the page's structure explains it. Seen on mobile.
- **AI assessment:** The pull request says only the footer padding changes; this difference is elsewhere.
- **AI suggested action:** Check whether this change was meant; if so, describe it in the pull request.

<details>
<summary>Technical details</summary>

Finding `F-020` · confidence 80%

</details>

### ● As intended

- ● [/checkout › Root \("Checkout"\) › contentinfo](http://127.0.0.1:58443/checkout#root) · [production](http://127.0.0.1:58442/checkout#root) — The contentinfo moved up 16 px; also size change, spacing change. Seen on desktop. Described in the PR: “footer vertical padding goes from \-\-space\-5 \(24px\) to \-\-space\-6 \(32px\).”
  - **AI assessment:** The footer padding change is the stated purpose of the pull request.
- ● [/checkout › Root \("Checkout"\) › contentinfo](http://127.0.0.1:58443/checkout#root) · [production](http://127.0.0.1:58442/checkout#root) — The contentinfo moved up about 16 px; also size change, spacing change. Seen on mobile. Described in the PR: “footer vertical padding goes from \-\-space\-5 \(24px\) to \-\-space\-6 \(32px\).”
  - **AI assessment:** The footer padding change is the stated purpose of the pull request.
- ● [/checkout › Root \("Homeware made to be used every day"\) › contentinfo](http://127.0.0.1:58443/checkout#root) · [production](http://127.0.0.1:58442/checkout) — Page size changed from 1440×1927 to 1440×1943 CSS pixels. Seen on desktop and mobile. Described in the PR: “footer vertical padding goes from \-\-space\-5 \(24px\) to \-\-space\-6 \(32px\).”
  - **AI assessment:** A taller footer makes the page taller.
- ● [/checkout › Root \("Membership pricing"\) › contentinfo](http://127.0.0.1:58443/checkout#root) · [production](http://127.0.0.1:58442/checkout) — Page size changed from 1440×1636 to 1440×1652 CSS pixels. Seen on desktop and mobile. Described in the PR: “footer vertical padding goes from \-\-space\-5 \(24px\) to \-\-space\-6 \(32px\).”
  - **AI assessment:** A taller footer makes the page taller.
- ● [/checkout › Root \("Products"\) › contentinfo](http://127.0.0.1:58443/checkout#root) · [production](http://127.0.0.1:58442/checkout) — Page size changed from 1440×1306 to 1440×1322 CSS pixels. Seen on desktop and mobile. Described in the PR: “footer vertical padding goes from \-\-space\-5 \(24px\) to \-\-space\-6 \(32px\).”
  - **AI assessment:** A taller footer makes the page taller.

<details>
<summary>Finding ids</summary>

- Contentinfo: `F-004`
- Contentinfo: `F-011`
- Contentinfo: `F-021`, `F-023`
- Contentinfo: `F-025`, `F-027`
- Contentinfo: `F-028`, `F-029`

</details>

### Also in this PR, not in the description

- The appearance of the affected components is expected to change wherever rendered, following the change to stylesheets `src/styles/base.css`: "Tidy footer spacing".

<details>
<summary>Details</summary>

Counts, each viewport separately: 0 confirmed regressions · 13 unintended changes · 0 inconclusive · 8 intended changes · 9 environmental differences.

#### Other differences (9)

Environmental and informational differences; they do not affect the verdict.

- ≈ Environmental difference · Info · DOM · /checkout › Footer › text "22:47:25" (on desktop) — **Observed:** The text changed from “22:47:26” to “22:47:25”. `F-006`
- ≈ Environmental difference · Info · DOM · /checkout › Footer › text "22:47:25" (on mobile) — **Observed:** The text changed from “22:47:27” to “22:47:25”. `F-013`
- ≈ Environmental difference · Info · DOM · /checkout › Footer › text "22:47:26" (on desktop) — **Observed:** The text changed from “22:47:30” to “22:47:26”. `F-015`
- ≈ Environmental difference · Info · DOM · /checkout › Footer › text "22:47:27" (on desktop) — **Observed:** The text changed from “22:47:31” to “22:47:27”. `F-017`
- ≈ Environmental difference · Info · DOM · /checkout › Footer › text "22:47:27" (on mobile) — **Observed:** The text changed from “22:47:32” to “22:47:27”. `F-019`
- ≈ Environmental difference · Info · DOM · /checkout › Footer › text "22:47:26" (on desktop) — **Observed:** The text changed from “22:47:29” to “22:47:26”. `F-022`
- ≈ Environmental difference · Info · DOM · /checkout › Footer › text "22:47:28" (on mobile) — **Observed:** The text changed from “22:47:31” to “22:47:28”. `F-024`
- ≈ Environmental difference · Info · DOM · /checkout › Footer › text "22:47:27" (on desktop) — **Observed:** The text changed from “22:47:30” to “22:47:27”. `F-026`
- ≈ Environmental difference · Info · DOM · /checkout › Footer › text "22:47:28" (on mobile) — **Observed:** The text changed from “22:47:32” to “22:47:28”. `F-030`

#### Pages and scenarios

8 scenarios compared in both environments; 2 not fully compared. Viewports: desktop and mobile.

Production runs the pull request's base commit, so every difference comes from this pull request or from the environment.

- **Reduced for safety (state-changing steps were not run in production)**: Fill and submit: Place order (`/checkout`) — steps 6 activate a destructive control and are not executed in production

#### What this PR intends

The footer gets more vertical padding.

- Intended change: Tidy footer spacing.
- Expected visual change: The appearance of the affected components is expected to change wherever rendered, following the change to stylesheets src/styles/base.css: "Tidy footer spacing".
- Must remain unchanged: Behaviour of / outside the described change must remain unchanged.
- Must remain unchanged: Behaviour of /\* outside the described change must remain unchanged.
- Must remain unchanged: Behaviour of /account outside the described change must remain unchanged.
- Must remain unchanged: Behaviour of /account/mfa outside the described change must remain unchanged.
- Must remain unchanged: Behaviour of /captcha\-login outside the described change must remain unchanged.
- Must remain unchanged: Behaviour of /checkout outside the described change must remain unchanged.
- Must remain unchanged: Behaviour of /contact outside the described change must remain unchanged.
- Must remain unchanged: Behaviour of /login outside the described change must remain unchanged.
- Must remain unchanged: Behaviour of /pricing outside the described change must remain unchanged.
- Must remain unchanged: Behaviour of /products outside the described change must remain unchanged.
- Must remain unchanged: Behaviour of /products/:id outside the described change must remain unchanged.
- Must remain unchanged: Behaviour of /search outside the described change must remain unchanged.
- Expected visual change: Footer vertical padding increases from 24 px to 32 px.
- Must remain unchanged: Nothing else on the page changes.

#### Run details

- Models: fixture-reasoning-model (intent, AI assessments). Labels and verdicts are decided by deterministic rules, not by a model.
- Ignored runtime events: 0 (matched configured ignore rules)
- Masked regions: 2 (excluded from visual comparison)
- Test candidates: 0
- Cost: $0.0008
- Analyses: visual completed · DOM completed · accessibility completed · functional completed · performance skipped (no performance provider is configured) · runtime completed

</details>

Review `rev_1m8wf1wsvnm1dvs4vep` · generated 2 Dec 2026, 22:47 UTC