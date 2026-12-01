# @yomorai/landing

The public landing site: a static Astro page whose every review number, SHA, screenshot, DOM box, accessibility node, waterfall bar and finding comes from a real review produced by this repository's engine (LAND-003). The design is specified in [`docs/design/landing.md`](../../docs/design/landing.md).

## Commands

Run from the repository root.

| Command | What it does |
|---|---|
| `pnpm --filter @yomorai/landing dev` | Astro dev server. |
| `pnpm --filter @yomorai/landing build` | Static build into `dist/`. Fails if the evidence export, the stills or any placeholder is missing. |
| `pnpm --filter @yomorai/landing preview` | Serves `dist/`. |
| `pnpm --filter @yomorai/landing evidence` | Re-runs the reviews and regenerates all data and stills (about 3 minutes, needs Playwright's Chromium). |
| `pnpm --filter @yomorai/landing stills` | Re-renders the stills only, from the current data. |
| `pnpm --filter @yomorai/landing test` | Builds, then runs the Playwright suite in `tests/`. |
| `pnpm --filter @yomorai/landing lighthouse` | Lighthouse mobile run against `dist/`. Writes `src/data/lighthouse.json`, which the footer shows after the next build. |

Development aids: `tsx scripts/shoot.ts <outDir> '<json>'` takes screenshots of the build, and `tsx scripts/fps.ts [gpu|swiftshader] [w] [h]` measures frame pacing of the scrubbed sequence.

## Evidence pipeline

`scripts/build-evidence.ts` uses `verification/e2e/review.ts` to serve the sample storefront baseline as production and the `visual-regression` variant (PR #102 “Tidy footer spacing”) as the preview. It then runs the full local engine with real Chromium, restricted to `/checkout`, at `desktop-1440` and `mobile-390`. From the engine's store and blob store it exports:

- `public/evidence/`: both screenshots, both DOM snapshots, both accessibility trees, both resource timings, the diff mask, evidence crops, and `delta.png` (per-pixel colour distance between the two stored screenshots, used by the tolerance dial).
- `src/data/specimen.json`: the scene data. Plates as boxes in CSS px with depth, node pairs from `matchNodes`, moved elements attributed to findings, and differences with finding ids.
- `src/data/review.json`: PR, intent record, scenarios, findings, tallies, cost.
- `src/data/comment.md`, `check.json`, `cli.txt`: the PR comment, check run and terminal output, rendered by `@yomorai/reporting` (`renderComment`, `renderCheck`, `renderText`) from the stored report. The page converts the comment's Markdown with a strict renderer (`src/lib/markdown.ts`) that escapes everything except the fixed `<details>`/`<summary>` wrapper.
- `src/data/examples.json`: one example per category for the findings ledger, from reviews of `a11y-regression`, `functional-regression` and `runtime-error`.
- `src/data/provenance.json` (also published at `/evidence/provenance.json`): review ids, both SHAs, and every exported evidence id with its SHA-256.

Model proposals come from the repository's authored evaluation fixtures (`fixtures/variants/*/model.json`), not from a live model. The deterministic gate makes every decision. The page says so next to the report.

`scripts/derive.ts` makes the display derivatives under `public/evidence/derived/` (the diff mask coloured by finding classification, its glow, and the hero's scanned side) and `src/data/scan.json` (the finding tags), and records each in the provenance manifest.

`scripts/render-stills.ts` renders the stills (`public/stills/`, AVIF plus JPEG) from the live scenes with headless Chromium. They are the first paint of each 3D stage and the whole of the reduced-motion, no-WebGL and Save-Data path.

### Optional inputs

- `PUBLIC_REPO_URL` (build-time env) replaces the repository the GitHub and documentation links point to (default `https://github.com/shashikanth-a/yomorai`). `PUBLIC_EXAMPLE_PR_URL`: “Open this PR on GitHub” renders only when set.
- `src/data/self-review.json`. Evidence Mode (a review of this site, overlaid on the page) is rendered only when this file exists. It is absent by default and is never filled with invented findings.
- `src/data/lighthouse.json`. The footer's “this page's own results” is shown only when present.
- `verification/reports/verification.json` and `tlc.json`. The PROVEN chapter shows only what these files contain. Regenerate them with `bash formal/run-tlc.sh` and `tsx verification/traceability/report.ts`.

## Budgets (LAND-006, design §5)

| Budget | Target | How it is checked |
|---|---|---|
| LCP (mobile, slow 4G) | ≤ 2.0 s, the H1 is the LCP element | `tests/landing.spec.ts` and `scripts/lighthouse.ts` |
| CLS | ≤ 0.02 | same |
| TBT | ≤ 200 ms | same |
| Initial JS | ≤ 60 KB gzip, none of it 3D | build output |
| 3D chunk | ≤ 260 KB gzip, loaded after first paint, only on the live path | build output |
| Frame rate | 60 fps on a laptop GPU | `tests/landing.spec.ts` (judged only on a real GPU), `scripts/fps.ts` |

## Runtime rules

Native scroll only. Pinning is `position: sticky` and the scene follows the scroll through GSAP ScrollTrigger (`scrub: 0.25`). Lighthouse runs on the real GPU on macOS (`LIGHTHOUSE_GL=swiftshader` forces software GL). There is one WebGL canvas (`#gl`) shared by all scenes; it renders only while a stage is on screen and the tab is visible. On screens under 700 px the hero scene loads after the reader's first gesture. No third-party requests, no cookies, no analytics. Fonts (Instrument Serif, Geist, Geist Mono, SIL OFL 1.1) are self-hosted and subset, and their licences are in `public/fonts/`.

## Deploy

`wrangler.jsonc` is the Cloudflare Pages project `yomorai` (yomorai.pages.dev, served at yomorai.com): `pnpm --filter @yomorai/landing deploy:pages` builds and runs `wrangler pages deploy`.
