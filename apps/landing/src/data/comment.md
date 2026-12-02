## Yomorai review

Commit `961b18a` compared with production (base `c1b843d`)

**⚠️ Worth a look:** 9 changes the pull request doesn't describe (not serious enough to fail the check). The 4 changes it describes look as intended.

### Needs your attention

**▲ Unintended change · Medium** · visual — [/checkout › Form › text "Free delivery on orders over £40."](http://127.0.0.1:51266/checkout#:~:text=Free%20delivery%20on%20orders%20over%20%C2%A340.) · [production](http://127.0.0.1:51265/checkout#:~:text=Free%20delivery%20on%20orders%20over%20%C2%A340.)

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

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › section "Order summary"](http://127.0.0.1:51266/checkout#:~:text=Order%20summary) · [production](http://127.0.0.1:51265/checkout#:~:text=Order%20summary)

**Observed:** The section “Order summary” moved down 40 px; also spacing change. Seen on desktop.
- **AI assessment:** the same as for text “Free delivery on orders over…” above.
- **AI suggested action:** the same as for text “Free delivery on orders over…” above.

| Production | Preview |
| --- | --- |
| ![Production, desktop](/evidence/crop-F-001-production.png) | ![Preview, desktop](/evidence/crop-F-001-preview.png) |

<details>
<summary>Technical details</summary>

Finding `F-001` · confidence 80% · Selector: `body/div[1]/main[1]/div[1]/div[2]/section[2]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › section "Delivery details"](http://127.0.0.1:51266/checkout#:~:text=Delivery%20details) · [production](http://127.0.0.1:51265/checkout#:~:text=Delivery%20details)

**Observed:** A 32 × 11 px area looks different, and no change in the page's structure explains it. Seen on desktop and mobile.
- **AI assessment:** the same as for text “Free delivery on orders over…” above.
- **AI suggested action:** the same as for text “Free delivery on orders over…” above.

| Production | Preview |
| --- | --- |
| ![Production, desktop](/evidence/crop-F-003-production.png) | ![Preview, desktop](/evidence/crop-F-003-preview.png) |

<details>
<summary>Technical details</summary>

Findings `F-003`, `F-009` · confidence 80%

</details>

**▲ Unintended change · Low** · visual — [/checkout › Footer › inner block \(site\-footer\_\_inner\)](http://127.0.0.1:51266/checkout) · [production](http://127.0.0.1:51265/checkout)

**Observed:** The inner block \(site\-footer\_\_inner\) moved up 8 px; also layout shift. Seen on desktop and mobile.
- **AI assessment:** the same as for text “Free delivery on orders over…” above.
- **AI suggested action:** the same as for text “Free delivery on orders over…” above.

<details>
<summary>Technical details</summary>

Findings `F-005`, `F-012` · confidence 80% · Selector: `body/div[1]/footer[1]/div[1]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Form › image](http://127.0.0.1:51266/checkout) · [production](http://127.0.0.1:51265/checkout)

**Observed:** The image moved up about 67 px and right 80 px. Seen on mobile.
- **AI assessment:** the same as for text “Free delivery on orders over…” above.
- **AI suggested action:** the same as for text “Free delivery on orders over…” above.

<details>
<summary>Technical details</summary>

Finding `F-008` · confidence 80% · Selector: `body/div[1]/main[1]/div[1]/div[2]/section[1]/form[1]/p[1]/svg[1]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › section "Order summary"](http://127.0.0.1:51266/checkout#:~:text=Order%20summary) · [production](http://127.0.0.1:51265/checkout#:~:text=Order%20summary)

**Observed:** The section “Order summary” moved up about 16 px; also spacing change. Seen on mobile.
- **AI assessment:** the same as for text “Free delivery on orders over…” above.
- **AI suggested action:** the same as for text “Free delivery on orders over…” above.

<details>
<summary>Technical details</summary>

Finding `F-010` · confidence 80% · Selector: `body/div[1]/main[1]/div[1]/div[2]/section[2]`

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › section "Delivery details"](http://127.0.0.1:51266/checkout#:~:text=Delivery%20details) · [production](http://127.0.0.1:51265/checkout#:~:text=Delivery%20details)

**Observed:** A 32 × 11 px area looks different, and no change in the page's structure explains it. Seen on desktop.
- **AI assessment:** the same as for text “Free delivery on orders over…” above.
- **AI suggested action:** the same as for text “Free delivery on orders over…” above.

<details>
<summary>Technical details</summary>

Finding `F-014` · confidence 80%

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › section "Delivery details"](http://127.0.0.1:51266/checkout#:~:text=Delivery%20details) · [production](http://127.0.0.1:51265/checkout#:~:text=Delivery%20details)

**Observed:** A 32 × 11 px area looks different, and no change in the page's structure explains it. Seen on desktop and mobile.
- **AI assessment:** the same as for text “Free delivery on orders over…” above.
- **AI suggested action:** the same as for text “Free delivery on orders over…” above.

<details>
<summary>Technical details</summary>

Findings `F-016`, `F-018` · confidence 80%

</details>

**▲ Unintended change · Low** · visual — [/checkout › Main content \("Checkout"\) › section "Delivery details"](http://127.0.0.1:51266/checkout#:~:text=Delivery%20details) · [production](http://127.0.0.1:51265/checkout#:~:text=Delivery%20details)

**Observed:** A 24 × 12 px area looks different, and no change in the page's structure explains it. Seen on mobile.
- **AI assessment:** the same as for text “Free delivery on orders over…” above.
- **AI suggested action:** the same as for text “Free delivery on orders over…” above.

<details>
<summary>Technical details</summary>

Finding `F-020` · confidence 80%

</details>

### ● As intended

- ● [/checkout › footer](http://127.0.0.1:51266/checkout) · [production](http://127.0.0.1:51265/checkout) — The footer moved up 16 px; also size change, spacing change. Seen on desktop and mobile. Described in the PR: “footer vertical padding goes from \-\-space\-5 \(24px\) to \-\-space\-6 \(32px\).”
  - **AI assessment:** The footer padding change is the stated purpose of the pull request.
- ● [Home](http://127.0.0.1:51266/) · [production](http://127.0.0.1:51265/) — Page size changed from 1440×1927 to 1440×1943 CSS pixels. Seen on desktop and mobile. Described in the PR: “footer vertical padding goes from \-\-space\-5 \(24px\) to \-\-space\-6 \(32px\).”
  - **AI assessment:** A taller footer makes the page taller.
- ● [/pricing](http://127.0.0.1:51266/pricing) · [production](http://127.0.0.1:51265/pricing) — Page size changed from 1440×1636 to 1440×1652 CSS pixels. Seen on desktop and mobile. Described in the PR: “footer vertical padding goes from \-\-space\-5 \(24px\) to \-\-space\-6 \(32px\).”
  - **AI assessment:** the same as for Home above.
- ● [/products](http://127.0.0.1:51266/products) · [production](http://127.0.0.1:51265/products) — Page size changed from 1440×1306 to 1440×1322 CSS pixels. Seen on desktop and mobile. Described in the PR: “footer vertical padding goes from \-\-space\-5 \(24px\) to \-\-space\-6 \(32px\).”
  - **AI assessment:** the same as for Home above.

<details>
<summary>Finding ids</summary>

- Footer: `F-004`, `F-011`
- Home: `F-022`, `F-024`
- /pricing: `F-026`, `F-028`
- /products: `F-029`, `F-030`

</details>

<details>
<summary>Details</summary>

Counts, each viewport separately: 0 confirmed regressions · 13 unintended changes · 0 inconclusive · 8 intended changes · 9 environmental differences.

#### Other differences (9)

Environmental and informational differences; they do not affect the verdict.

- ≈ Environmental difference · Info · DOM · /checkout › Footer › text "23:34:07" (on desktop) — **Observed:** The text changed from “23:34:08” to “23:34:07”. `F-006`
- ≈ Environmental difference · Info · DOM · /checkout › Footer › text "23:34:07" (on mobile) — **Observed:** The text changed from “23:34:09” to “23:34:07”. `F-013`
- ≈ Environmental difference · Info · DOM · /checkout › Footer › text "23:34:08" (on desktop) — **Observed:** The text changed from “23:34:13” to “23:34:08”. `F-015`
- ≈ Environmental difference · Info · DOM · /checkout › Footer › text "23:34:09" (on desktop) — **Observed:** The text changed from “23:34:13” to “23:34:09”. `F-017`
- ≈ Environmental difference · Info · DOM · /checkout › Footer › text "23:34:09" (on mobile) — **Observed:** The text changed from “23:34:16” to “23:34:09”. `F-019`
- ≈ Environmental difference · Info · DOM · /checkout › Footer › text "23:34:10" (on mobile) — **Observed:** The text changed from “23:34:16” to “23:34:10”. `F-021`
- ≈ Environmental difference · Info · DOM · Home › Footer › text "23:34:08" (on desktop) — **Observed:** The text changed from “23:34:11” to “23:34:08”. `F-023`
- ≈ Environmental difference · Info · DOM · Home › Footer › text "23:34:10" (on mobile) — **Observed:** The text changed from “23:34:13” to “23:34:10”. `F-025`
- ≈ Environmental difference · Info · DOM · /pricing › Footer › text "23:34:09" (on desktop) — **Observed:** The text changed from “23:34:12” to “23:34:09”. `F-027`

#### Pages and scenarios

8 scenarios compared in both environments; 2 not fully compared. Viewports: desktop and mobile.

Production runs the pull request's base commit, so every difference comes from this pull request or from the environment.

- **Reduced for safety (state-changing steps were not run in production)**: Fill and submit: Place order (`/checkout`) — step 6 would activate a destructive control, so it was not run in production

#### What this PR intends

The footer gets more vertical padding.

- Intended change: Tidy footer spacing.
- From the diff: The appearance of the affected components is expected to change wherever rendered, following the change to stylesheets src/styles/base.css: "Tidy footer spacing".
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
- Cost: $0.0009
- Analyses: visual completed · DOM completed · accessibility completed · functional completed · performance skipped (no performance provider is configured) · runtime completed

</details>

Review `rev_1m8whqd84nsnjbfzpdg` · generated 2 Dec 2026, 23:34 UTC