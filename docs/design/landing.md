# Yomorai landing page — design specification

Status: **approved 2026-11-30** (see `docs/gate-approval.md`). Implements LAND-001…LAND-006.

## 1. Concept: the specimen

Every other tool shows a web page as a flat picture. Yomorai treats a page as a **specimen**: something you can lay on a table, take apart layer by layer, and compare against a second specimen under controlled conditions.

The landing page does exactly that, in real 3D, to a real page.

Two slabs float in space: **production** and the **preview** of one pull request. They look the same. As the reader scrolls, each slab comes apart into the four layers Yomorai actually inspects — pixels, DOM, accessibility tree, performance — and the places where the two specimens disagree light up between them. Then a verdict is drawn: which differences the PR meant, and which it did not.

Thesis line: **"Not identical. Equivalent — within intent."**

Three rules govern everything on the page:

1. **The 3D is the evidence.** Every box in the scene is a real DOM node from a real Yomorai capture of the sample application; every texture is a real screenshot; every number is from a real run. The scene is generated at build time from an evidence export. Nothing is modelled by hand for decoration.
2. **The page reviews itself.** A header toggle, *Evidence Mode*, overlays Yomorai's own findings from the review of the landing site's latest PR onto the landing page.
3. **Nothing is gated and nothing is hijacked.** The proposition is readable as HTML in the first second; scroll is native; every set piece has a keyboard path and a plain table view.

What we deliberately do not do: glowing orbs, gradient ribbons, purple, "begin your mission" gates, fake clocks, 60,000-pixel scrolls, text that lives only in a canvas.

## 2. Narrative and page structure

Total length target: 7–8 viewport heights on desktop. Each chapter is one stage of a single real PR run, shown in the header ticker.

| # | Chapter (ticker label) | What the reader learns | Set piece |
|---|---|---|---|
| 0 | — | What Yomorai is, in one sentence | Hero: twin specimens + run log |
| 1 | INTENT | It reads what the PR means to change | Intent / outcome split |
| 2 | CAPTURE | It runs both environments in real browsers | Exploded page (3D centrepiece) |
| 3 | COMPARE | Differences are measured, with tolerance | Tolerance Lens |
| 4 | CLASSIFY | Only unintended changes are flagged | Verdict threads + findings ledger |
| 5 | REPORT | The result lands in the PR with evidence | Real GitHub check and comment |
| 6 | YOURS | It runs in your account; nothing leaves | Account-boundary diagram (3D) |
| 7 | PROVEN | Its own critical logic is model-checked | Verification panel |
| 8 | START | Install in minutes | Quick start, FAQ, footer |

### 2.0 Header (persistent)

- Left: wordmark `yomorai` (lower case, grotesk, with a two-slab glyph).
- Centre: **run ticker** — `PR #<n> · INTENT · CAPTURE · COMPARE · CLASSIFY · REPORT` with a strip of tick marks that fills as the page scrolls. The PR number and title are those of the real sample-app run. Each label is an anchor link; the strip is `aria-hidden` and the labels form a `<nav aria-label="Chapters">` with `aria-current`.
- Right: `Docs`; `GitHub` as the GitHub mark and label in a hairline pill; **Evidence Mode** (`<button aria-pressed>`); primary CTA **Self-host it**, bone with depth (a light gradient, an inner shadow and a dark arrow chip). Signal never colours a call to action: it means "the PR did not intend this".
- Below 900px: ticker collapses to the current chapter name plus a thin progress line; nav moves into a sheet.

### 2.1 Hero — "the specimens"

First viewport, visible without scrolling at 1440×900 and 390×844 (LAND-002):

- Eyebrow (mono): `OPEN SOURCE · MIT · RUNS IN YOUR ACCOUNT`
- H1 (serif, real text): **Know what your pull request actually changed.**
- Sub (grotesk, ≤ 30 words): *Yomorai reads a PR's intent, runs production and the preview side by side in real browsers, and reports only what the PR didn't mean to change — with the evidence attached.*
- CTAs: **Self-host it** (primary) · **See a real review** (scrolls to chapter 5).
- Right (desktop) / below (mobile): the **twin specimens** — two thin slabs textured with the real production and preview screenshots, hovering a few degrees apart on a faint measurement grid, labelled `PRODUCTION · <sha7>` and `PREVIEW · <sha7>`. They drift ±3° with the pointer (damped, capped) and breathe on a 9-second idle cycle.
- Under the CTAs: the **run log**, six mono lines from the actual run, printed line by line once:

  ```
  RUN <id> · PR #<n> "<title>"
  prod  /checkout   captured  desktop-1440 · mobile-390
  prev  /checkout   captured  desktop-1440 · mobile-390
  diff  visual <x>% · dom <n> · a11y <n> new · perf LCP <±ms>
  verdict  <n> intended · <n> unintended · <n> regression
  ```

  Values are injected from the evidence export at build; the build fails if any placeholder is unresolved.

Load behaviour: the H1 is the LCP element. The specimens first appear as a pre-rendered still (AVIF, intrinsic size reserved) taken from the same scene; the WebGL scene replaces it with a 400ms cross-fade once ready. There is no loader screen.

### 2.2 INTENT — "what the PR said / what the browser saw"

Split layout. Left, on paper: the PR title and description set in the serif, as written, with the phrases Yomorai extracted as intent items underlined and numbered (`I-1`, `I-2`). Right, on night: the structured intent record in mono — intended changes, behaviours that must stay unchanged, affected routes labelled `direct` / `speculative`, and the stated uncertainty.

On scroll, hairline threads draw from each underlined phrase to its intent item. One item on the right has no thread from the left: *"must remain unchanged: checkout total"* — the first hint that Yomorai also watches what the PR did **not** mention.

### 2.3 CAPTURE — "the exploded page" (centrepiece)

A pinned 3D sequence, 300vh of scroll, scrubbed (never auto-played, never wheel-captured).

1. **Approach** (0–15%): the camera moves from the hero's three-quarter view to a level, orthographic-feeling side view; the two specimens align one behind the other like slides in a rack.
2. **Explode** (15–55%): each specimen separates along the depth axis into four plates. A caption rail on the left names the plate in focus; the camera eases to face it.
   - **Pixels** — the screenshot plane.
   - **DOM** — every element of the captured DOM snapshot as a thin box at its real position and size, raised by its tree depth (instanced geometry; typically 600–1,500 boxes). Semantic landmarks are outlined heavier.
   - **Accessibility tree** — only the nodes that exist for assistive technology, each with its role and accessible name as a small label; nodes without a name are hollow.
   - **Performance** — the request waterfall as bars along a time axis, with LCP, CLS and TBT marked as vertical rules.
3. **Disagree** (55–85%): between matching plates of production and preview, **threads** appear wherever the captures differ — a moved box, a node whose accessible name vanished, a longer bar. Threads are drawn in the signal colour; everything that matches fades to 35% so the differences are the only saturated thing on screen.
4. **Collapse** (85–100%): the plates fold back into two slabs, but the differences stay marked on the preview's surface as pins, which hand over to the Tolerance Lens.

Caption rail text (real HTML, one `h3` + two lines per plate) carries the whole explanation for anyone who does not see the canvas. A **View as table** button beside the rail replaces the scene with a four-row comparison table of the same data.

Pointer: dragging orbits the camera within ±25° yaw / ±10° pitch and springs back; hovering a difference thread shows its finding ID and one-line description. Keyboard: the caption rail's four items are buttons that jump the scrub to that plate; `Tab` then walks the differences on that plate in DOM order, each exposing its description.

### 2.4 COMPARE — "the Tolerance Lens"

The preview slab now faces the reader, flat. A circular **lens** (a glass disc with a thin engraved rim and tick marks) sits over it: inside the lens you see production, outside it preview, and in the rim's inner band a heat-map of the pixel difference.

- Drag the lens anywhere; it has slight refraction and a soft shadow, and the rim's readout updates: `x 412 · y 880 · Δ 3.1%` (the real diff ratio inside the lens area, from the precomputed diff mask).
- A **tolerance dial** beside it sets the per-pixel threshold; raising it visibly removes anti-aliasing noise from the heat-map and the counter `regions above tolerance: n` falls. This teaches, in one gesture, that Yomorai is not a pixel-perfect screenshot differ.
- A masked region (the timestamp in the footer) is hatched and labelled `masked: dynamic content`.

Controls are real inputs: the lens position is two `input[type=range]` (x, y) bound to arrow keys when the lens is focused, with `aria-valuetext` such as "lens over order summary, 3.1 percent of pixels differ"; the dial is a range input. A three-way segmented control switches Lens / Side-by-side / Swipe — the same modes as the product's evidence viewer.

### 2.5 CLASSIFY — "only what the PR didn't mean"

The pins left on the preview slab lift off and sort themselves, with a short physical settle, into three trays labelled in mono: **INTENDED**, **UNINTENDED**, **INCONCLUSIVE**. Threads from chapter 2.2's intent items reconnect to the pins in the first tray; the pins in the second tray have none and turn signal-coloured.

Beside the trays, a short statement set large in the serif: *"Seven things changed. The PR meant four of them."* (numbers from the run).

Below: the **findings ledger** — what Yomorai detects, as a ruled table, not cards:

```
01  VISUAL     layout shift · missing element · overlay · type, colour, spacing
02  DOM        removed control · changed semantics · structural change
03  A11Y       lost accessible name · missing label · new axe violation · focus order
04  FUNCTION   broken navigation · dead control · failed form · unexpected redirect
05  PERF       LCP · CLS · INP · TBT · transfer size — medians, with noise bounds
06  RUNTIME    new console error · uncaught exception · failed request
```

Each row expands to one real example from the sample-app fixtures with its evidence crop. To the right, the five classifications are defined in one line each, with the sentence: *"Deterministic checks decide. The model only describes and proposes."*

### 2.6 REPORT — "in the PR, with receipts"

A real GitHub check run and the consolidated PR comment from the sample-app review, rendered as HTML from the stored report (not a screenshot), inside a plain browser frame. Hovering a finding in the comment highlights the corresponding pin on a small specimen beside it. A link, **Open this PR on GitHub**, goes to the actual pull request (LAND-003).

Below it, three small panels show the same review in the dashboard evidence viewer, the CLI (`yomorai findings <id>`), and an MCP tool result — "one engine, four surfaces".

### 2.7 YOURS — "nothing leaves your account"

Second 3D scene, lighter than the first: an isometric **boundary box** drawn in line work, labelled `YOUR CLOUDFLARE ACCOUNT`. Inside it, small solid blocks for Worker, Workflow, per-repository Agent, Browser Run, D1, R2, Workers AI, performance runner. Scroll walks a single glowing packet — one review — along the path: webhook in → approval gate (the packet stops; a small `approve <sha7>` key turns) → browsers → storage → models → out to GitHub.

Outside the box there are exactly three things: GitHub, your model provider, and the sites being reviewed. A caption states: *"There is no Yomorai server. There is nothing to sign up for."*

Beside the diagram, a ruled list of the security model: approval bound to the exact commit; production is read-only by enforcement; credentials never reach a model or a log; every action in a hash-chained audit log; you pay your own usage and set the budget.

### 2.8 PROVEN — "we check our own work"

A quiet, dense panel on night. Left: one of the actual TLA+ invariants, set in mono, e.g. `NoPublishWhenStale == \A p \in pubLog : p[1] = p[2]`. Right: the release verification summary pulled from the generated report at build — requirements total, critical requirements verified, models checked and their state counts, critical mutations killed. A sentence below: *"Tests are evidence, not proof. The report says which is which."* Link: **Read the verification report**.

No number appears here unless the build can read it from the report file.

### 2.9 START

- Quick start as a real terminal block (three commands), copy buttons, and the expected final line `doctor: all checks passed`.
- Three doors: **Self-host on Cloudflare** · **Run it locally with the CLI** · **Give it to your coding agent (MCP)**.
- FAQ (accordion, native `<details>`): how it differs from visual regression tools; what it costs to run; which frameworks and deployment providers; what the models see; forks and secrets; what happens when evidence is missing.
- Footer: MIT licence, repository, docs, security policy, and **this page's own results**: the latest Lighthouse numbers and Yomorai verdict for the landing site, read from CI output, labelled with commit and date. No cookie banner, because there are no cookies.

### 2.10 Evidence Mode

Toggling Evidence Mode dims the page by one step and pins Yomorai's findings from the review of the landing site's most recent merged PR onto the page itself: outlined regions with a mono tag (`F-012 · intended · visual`), a side sheet listing all findings, and the header ticker switching to that PR's number. Each annotation links to its entry in the public evidence export.

If no such review exists at build time, the toggle is not rendered. It is never filled with invented findings.

## 3. Visual system

### 3.1 Colour

Two surfaces, one signal. Ratios below were computed (WCAG relative luminance) for this spec and are re-checked by a CI test.

| Token | Value | Use | Contrast |
|---|---|---|---|
| `paper` | `#ECEEEA` | light surface (instrument table) | — |
| `ink` | `#0F1412` | text on paper | 15.9:1 |
| `ink-muted` | `#56605A` | secondary text on paper | 5.6:1 |
| `rule` | `#C9CEC8` | hairlines, grids (non-text) | — |
| `night` | `#0A0C0B` | dark surface (evidence) | — |
| `bone` | `#E6E9E4` | text on night | 16.0:1 |
| `bone-muted` | `#9AA39D` | secondary text on night | 7.6:1 |
| `signal` | `#FF4A1C` | unintended / regression: threads, pins, fills; text on night only | 5.8:1 on night; 2.9:1 on paper (never text there) |
| `signal-ink` | `#B8330A` | signal-coloured text on paper | 5.1:1 |
| `intended` | `#1F6B4A` / `#5FD0A0` | intended change (paper / night) | 5.5:1 / 10.3:1 |
| `caution` | `#8A5A00` / `#F2B33D` | inconclusive (paper / night) | 5.1:1 / 10.6:1 |
| `ambient` | `#4A5A6A` / `#9DB0C2` | environmental difference | 6.1:1 / 8.8:1 |

Rules: signal colour is reserved for things the PR did not intend — it never decorates. Classification is never conveyed by colour alone; each has a glyph (● intended, ▲ unintended, ■ regression, ◌ inconclusive, ≈ environmental) and a text label. Paper and night alternate by chapter (0–1 paper, 2–4 night, 5 paper, 6 paper, 7 night, 8 paper); the change is a hard horizontal cut with a 1px rule, not a gradient.

### 3.2 Typography

Three families, all open-licensed so the repository can ship them (licences re-verified at implementation):

- **Instrument Serif** — H1, intent statements, the large verdict sentences. Regular and italic only; used large (clamp 44px → 104px), tight leading (0.95–1.02).
- **Geist** — interface and body. 400/500. Body 17–19px, line length 58–68 characters.
- **Geist Mono** — everything that is evidence: logs, IDs, SHAs, labels, ledger. 12–14px, upper-case labels tracked +6%.

The serif speaks for humans (what the PR *says*); the mono speaks for the machine (what was *observed*). That split is used consistently and is the page's main typographic idea. Numerals are tabular everywhere. Self-hosted, subset, `font-display: swap`, only the H1 weight preloaded.

### 3.3 Grid and space

12-column grid, 1280px max content width, 24px gutters (16px on mobile), 8px base unit. Hairline column guides are faintly visible on paper sections, and corner crop marks (`+`) frame set pieces. Chapters are separated by 160px (96px mobile). Chapter headings carry a mono index in the margin: `02 / CAPTURE`.

### 3.4 3D art direction

- **Material:** matte, paper-like. Slabs are 2px-thick card with a slightly lighter edge; DOM boxes are translucent ink with a 1px lighter top edge; no metal, no glass except the lens, no bloom.
- **Light:** one soft key from upper left, a faint rim, baked ambient occlusion under the slabs. Shadows are contact shadows only.
- **Space:** an infinite paper or night floor with a measurement grid that fades with distance; small mono labels sit *in* the scene, attached to plates by leader lines, and always face the camera.
- **Camera:** long lens (≈ 28° FOV) so the scene reads as a technical drawing rather than a game; moves are slow dolly and orbit, never roll.
- **Signal:** the only emissive material in the scene is a difference.

### 3.5 Motion

| Kind | Duration | Easing |
|---|---|---|
| Micro (hover, press, toggle) | 120–180ms | `cubic-bezier(.2,.8,.2,1)` |
| Reveal (text lines, ledger rows) | 420ms, 40ms stagger | same |
| Scene scrub | tied to scroll, with 0.12s smoothing | linear input, eased keyframes |
| Physical settle (pins into trays) | ≈ 700ms spring, one overshoot | critically-near damped |
| Idle (specimen drift) | 9s loop, ±1.5° | sine |

Text never scrambles, never animates per letter. Headings reveal by line with a clip mask; the DOM always contains the whole heading as plain text.

## 4. Accessibility and reduced motion

- All copy is HTML. Each canvas is `aria-hidden` with a preceding text equivalent (caption rail, table view).
- Native scroll only: no smooth-scroll library, no wheel or key interception. Pinning uses `position: sticky`; Space, PageDown, Home/End, find-in-page and anchor links all work.
- `prefers-reduced-motion: reduce` (handled in CSS and JS): no scrub, no drift, no typing. Each 3D chapter becomes a sequence of **static stills rendered from the same scene at build time** (one per plate, one for the disagreement view), laid out as an ordinary figure list with captions; the lens becomes the Side-by-side mode with the range inputs still working; pins appear already sorted.
- No WebGL, `Save-Data`, or low-memory device: same stills path.
- Focus order follows reading order; focus rings are 2px `ink`/`bone` with 2px offset; every interactive 3D affordance has a DOM control.
- Target: WCAG 2.2 AA; axe with zero serious or critical violations in both motion modes (LAND-005).

## 5. Performance budget (LAND-006)

| Budget | Target |
|---|---|
| LCP (mid-tier mobile, 4G) | ≤ 2.0s; LCP element is the H1 |
| CLS | ≤ 0.02; all media and canvases have reserved boxes |
| INP | ≤ 200ms |
| Initial JS (landing route) | ≤ 60 KB gzip, none of it 3D |
| 3D chunk | ≤ 230 KB gzip, loaded after first paint via `requestIdleCallback`, only if the hero is in view and the stills path is not selected |
| Scene data | ≤ 350 KB (geometry JSON, compressed) + textures ≤ 900 KB (KTX2/AVIF), streamed per chapter |
| Frame rate | 60fps on a 2021 laptop; ≥ 30fps on mid-tier mobile with DPR capped at 1.5 and DOM plate instance count halved |

The renderer pauses when its canvas is off-screen or the tab is hidden. One WebGL context is shared by all scenes.

## 6. Responsive behaviour

- **≥ 1100px:** as specified.
- **700–1099px:** hero stacks (copy, then specimens); exploded page keeps pinning with the caption rail above the canvas.
- **< 700px:** no pinning. The exploded page becomes four full-width cards scrolled normally, each with a live mini-scene of its plate that tilts with scroll position (or its still). The lens defaults to Swipe mode with the range input beneath; trays stack vertically; the account diagram becomes a vertical path.
- Tested at 360, 390, 768, 1280 and 1440 widths.

## 7. Technology

- Astro static site; interactive pieces as islands (Preact). No client framework on the critical path.
- three.js (tree-shaken, no helper frameworks) in one lazily loaded island that owns the single canvas; scenes are described declaratively (`specimen.json`, `boundary.json`) and built by a small scene compiler.
- GSAP + ScrollTrigger for scrubbed timelines, wrapped in `gsap.matchMedia()` for the motion and breakpoint variants. No scroll-smoothing plugin.
- **Evidence pipeline:** a build script runs `yomorai evidence export` for the designated sample-app review, converts the DOM snapshot, accessibility tree, diff regions, waterfall and screenshots into scene data, renders the reduced-motion stills with headless Chromium, and writes a provenance manifest (review ID, commit SHAs, hashes) that the page links to. The site cannot be built without a real export.
- CI: Lighthouse budget, axe in both motion modes, Playwright keyboard walkthrough of every set piece, colour-contrast test over the token table, and a check that no text placeholder (`<n>`, `<sha7>`) reaches the output.

## 8. Acceptance checklist

1. Headline, one-line explanation and primary CTA visible without scrolling at 390×844 and 1440×900.
2. Every number, SHA, PR title and screenshot on the page resolves to the provenance manifest.
3. Each of the five set pieces (specimens, exploded page, lens, trays, boundary) works by keyboard alone and has a table or stills equivalent.
4. With reduced motion, no element moves in response to scroll and all information is still present.
5. Budgets in section 5 pass in CI.
6. Evidence Mode shows only real findings, or is absent.
7. No purple, no orb, no gate, no cookie banner.

---

## Revision 2 — "forensic lab, cinematic"

Revision 1 (above) was rejected: the hero was two static screenshots on beige, the capture sequence snapped between flat plates, the DOM and accessibility layers were indistinguishable grey sheets, the payoff was a pile of planes with a few thin orange lines, and the waterfall printed labels over each other. The root cause was the restraint in §3.4 ("matte, paper-like, no bloom, long lens"). That constraint is lifted. Everything below supersedes §2.1, §2.3, §3 and §3.4–3.5 where they disagree; the engineering rules (§4, §5, LAND-003) are unchanged.

### R2.1 Stage and light

- A deep near-black stage (`--night #07090B`, never pure black), cool white key light, a pool of light falling off into haze behind the 3D scenes, film grain at low strength (a 128 px pre-rendered tile on the page, a hash in the 3D composite).
- Selective bloom only on what matters: the scan line, lit differences, threads, accessibility points. Everything else is matte.
- Two loud colours, used sparingly: **signal** `#FF4A1C` for unintended changes and regressions, **intended** `#34E39A`. Layer colours are distinct by form *and* hue: DOM = outlined boxes in a blue depth ramp; accessibility = glowing gold points joined by edges; network = solid pale bars on a time axis; pixels = the screenshot itself.
- Type: Instrument Serif / Geist / Geist Mono (self-hosted). The H1 runs at up to 116 px and dominates the first viewport.
- Brand: the Yomorai mark (a Y whose right branch appears twice: faint where production has it, signal-orange where the preview moved it) in the header, footer, favicon and apple-touch-icon (`public/brand/`, copied from `brand/`). On load the orange branch slides out of the faint one once (motion only).

### R2.2 Chapters

- **Hero — the scan.** The real production and preview captures of `/checkout`, registered in one frame. A luminous line sweeps continuously (ping-pong, 7 s), follows the pointer on hover, scrubs on touch drag, and is a real `<input type="range">` for the keyboard. Right of the line is production; left of it is the preview darkened, with the diff mask lit in the classification colour of the finding that owns each pixel. As the line passes a changed element its region outline ignites and a tag snaps on with the finding id and a one-line summary derived from the real finding (`▲ F-004 · overlay — “Free delivery on…” covers “Place order”`). Tags are laid out with collision avoidance; a tag with no free spot is not shown. The checkout review was kept as the specimen: it has the most legible unintended change in the fixture set (a promotional banner jumping onto the primary button), an intended change (the footer), and an environmental one (a clock), so all three colours appear on one page.
  - Performance: the sweep is Web Animations on the compositor (no per-frame script); a 10 Hz timer lights the tags. The scanned side is composed at build time (`scripts/derive.ts` → `evidence/derived/scan-preview.png`), cropped and resized by `createImageBitmap` off the main thread, and drawn 1:1 into canvases so the H1 stays the LCP element.
- **Capture — take it apart.** The stage is pinned (`position: sticky`) for 250 vh (190 vh on phones) and one timeline is scrubbed by ScrollTrigger (`scrub: 0.25`). Every visual quantity is a continuous function of `p` (`src/scripts/timeline.ts`, `stateAt` in `scene/capture.ts`); the camera follows a Catmull-Rom path through key poses, so nothing holds still and nothing snaps. Over the scroll: the slab turns to three-quarter; a horizontal laser sheet descends and, as it passes each element, the page peels along the depth axis into DOM, accessibility and network layers; production arrives beside the preview and every paired element is joined by a thread; matches fade, differences lift out of their layer, glow and receive legible tags; the layers fold back, leaving the differences pinned as glowing outlines. The caption rail is drawn from the same `p` (each step has a progress hairline) and its buttons scroll to that step's moment. All labels are HTML (≥ 12 px), collision-avoided each frame, with leader lines; the waterfall's labels are per-request HTML tags on the preview's bars, with production's timing in the same tag, so lanes cannot print over each other.
- **Compare.** The lens refracts (barrel magnification with chromatic fringing at the rim and a specular highlight) and shows production inside; outside, the preview is darkened with the live heat-map at the current tolerance screen-blended over it.
- **Classify.** The tray chapter opens on the capture's final frame (the preview, darkened, every difference lit and outlined); the pins fly from their regions into their trays, scrubbed by scroll.
- **Yours.** The account box is titled "Your infrastructure". Blocks are labelled by role (Webhook + API, Review runner, Per-repository state, Browsers, Database, Evidence store, Performance runner, Vision model), with one quiet line under the figure naming the Cloudflare products. GitHub, the sites being reviewed and the model provider sit outside the box; the packet crosses the boundary to reach them. The copy says the same review runs on your own machine with the CLI or self-hosted in your Cloudflare account.

### R2.3 Contrast table (on `--night`)

| Token | Hex | Ratio |
|---|---|---|
| bone | `#EAEEF1` | 17.1 |
| bone-muted | `#9AA5AF` | 7.95 |
| faint | `#7A8590` | 5.3 |
| signal | `#FF4A1C` | 5.93 |
| intended | `#34E39A` | 11.97 |
| caution | `#F2B33D` | 10.72 |
| ambient | `#8FA3B8` | 7.69 |
| dom | `#4D8DFF` | 6.24 |
| ax | `#F5D98B` | 14.42 |
| beam | `#BFF4FF` | 16.71 |

### R2.4 Depth

Depth cues are transform/opacity only and run on scroll timelines on the compositor (no scroll handlers, no layout reads): chapters rise over the one before as they enter, chapter headings drift against their content, a receding perspective floor sits under the hero, Compare, Yours and Start, and the hero headline and scan drift apart as the page leaves. The 3D scenes add a fogged floor grid, a soft contact shadow under the stack and a haze that dims the far (production) stack. All of it is off under reduced motion.

### R2.5 Stills

`scripts/render-stills.ts` renders the capture at the start, at each rail step's moment and at the end, plus the boundary, from the live scene on the real GPU. They are the first frame of the stage and the whole of the reduced-motion, no-WebGL and Save-Data path.

## Revision 3 — precise marks, one canvas per stage

Owner review of revision 2 found two problems. Everything below supersedes R2.1 and R2.2 where they disagree.

### R3.1 The shared canvas lives inside its stage

Defect: after scrolling past the capture chapter, the 3D capture stage stayed on screen and covered the next chapter (Compare). Cause: the one WebGL canvas was `position: fixed` over the whole viewport and the render loop only redrew when the timeline value `p` changed. Once `p` reached 1 at the end of the pinned range it stopped changing, so the last frame stayed on the fixed canvas at its old screen position while the stage itself scrolled away; nothing cleared it when the stage left the viewport either.

Rule now: the canvas is a child of the stage it is drawing (`position: absolute; inset: 0`, clipped by the stage's `overflow: hidden`, sized to the stage), so it pins, releases and scrolls with that stage on the compositor and cannot paint outside it. When the other stage comes on screen the canvas moves into that stage and redraws there; only one stage is ever on screen at a time. Verified with real wheel input, top to bottom and back, at 1840×1150, 1440×900 and 1280×720, and guarded by `[LAND-005] no 3D stage overlaps another chapter while scrolling`.

Related: the review comment in Report was a 640 px scroll box with `overscroll-behavior: contain`, which trapped the wheel mid-page. It is now a clipped preview with a "Show the whole comment" button.

### R3.2 Differences are marked, not lit

The neon treatment (wide bloom, blurred glow bands, the diff mask screen-blended over a darkened page, film grain) read as noisy and doubled the text inside changed regions, because the diff mask contains both captures' glyphs. Rules now:

- A difference is a crisp 1.5 px outline in its classification colour around its region, with a solid tint at about 12% inside; the page underneath stays legible. A moved element also gets a thin dashed outline where it was in production and a small arrow to where it is now. Never the changed pixels themselves.
- Labels are clean chips (solid dark fill, 1 px border, mono type). At most a very small, faint halo around lines (half-resolution, one short blur pass, strength 0.22 in the capture scene); no wide bloom, no glow trails; threads are thin and translucent.
- No film grain on the page or in the 3D composite.
- Hero: the scanned side is the preview slightly dimmed (`derive.ts` → `scan-preview.png`); region outlines are HTML, snapped to device pixels. Compare: the lens shows each 8 px cell above tolerance as a light tint and each connected region as an outline over the preview, not the raw heat pixels. Classify and Report: the preview, dimmed, with `scan-lit.png` (outline + tint) over it.
- The dark stage, floor, contact shadow and depth stay.
