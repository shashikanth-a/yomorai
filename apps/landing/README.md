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
| `pnpm --filter @yomorai/landing test` | Builds, then runs the Playwright suite in `tests/`. `tests/videos.spec.ts` builds the site twice more (with and without `PUBLIC_MEDIA_BASE`) against small clips it records in the browser. |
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
- `PUBLIC_MEDIA_BASE` (build-time env): where the two videos after the hero are hosted (LAND-010). The videos are never committed; the base is an `https://` URL (another origin, such as a public bucket) or a path from the site root (`/media/`, for a local preview with the files in the git-ignored `public/media/`). Every file comes from that one base, under these names:

  | File | Used for |
  |---|---|
  | `yomorai-explainer-1080p.mp4`, `yomorai-explainer-720p.mp4` | The explainer, with sound: 1080p on screens 1200 px wide or more, 720p below (chosen in script; without script, 720p) |
  | `yomorai-explainer-poster.webp` | The explainer's poster (the Classify frame) |
  | `yomorai-explainer.en.vtt` | The explainer's captions, switched on when it starts (not fetched before) |
  | `yomorai-demo-loop-1080p.webm` (AV1), `yomorai-demo-loop-1080p.mp4`, `yomorai-demo-loop-720p.mp4` | The demo's silent loop: AV1 where the browser decodes it on wide screens, else H.264; 720p below 1200 px |
  | `yomorai-demo-1080p.mp4`, `yomorai-demo-720p.mp4`, `yomorai-demo.en.vtt` | The demo's narrated cut (“Watch with sound”, chosen by the same width) and its captions |
  | `yomorai-demo-poster.webp` | The demo's poster |

  Unset or blank, the page has no video sections at all (never an empty player). Anything other than an `https:` URL (`http:` only for localhost) or a site path without a query, fragment, backslash or white space fails the build. Nothing but the posters loads until a reader presses play or the demo nears the screen; under reduced motion or Save-Data the demo waits for its play control. A file the host cannot serve (404, no CORS) leaves the poster and a visible “Video unavailable right now” line linking the file (LAND-012). The page loads the media with `crossorigin="anonymous"` (a browser loads a caption track from another origin only over CORS), so a media host on another origin must send `Access-Control-Allow-Origin` (`*` or the site's origin) for every file. The production deploy (`deploy:pages`) builds with `PUBLIC_MEDIA_BASE=https://media.yomorai.com/` (an R2 bucket on a custom domain, whose CORS rule allows the site's origins) unless the variable is already set; a fork sets its own. `build` and the tests never default it. The site sends no Content-Security-Policy today; if one is added, its `media-src`, `img-src` (posters) must allow the media origin.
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

Native scroll only. Pinning is `position: sticky` and the scene follows the scroll through GSAP ScrollTrigger (`scrub: 0.25`). Lighthouse runs on the real GPU on macOS (`LIGHTHOUSE_GL=swiftshader` forces software GL). There is one WebGL canvas (`#gl`) shared by all scenes; it renders only while a stage is on screen and the tab is visible. On screens under 700 px the hero scene loads after the reader's first gesture. No third-party requests (the one exception is the media host named by `PUBLIC_MEDIA_BASE`, contacted without cookies), no cookies, no analytics. Fonts (Instrument Serif, Geist, Geist Mono, SIL OFL 1.1) are self-hosted and subset, and their licences are in `public/fonts/`.

## Deploy

`wrangler.jsonc` is the Cloudflare Pages project `yomorai` (yomorai.pages.dev, served at yomorai.com): `pnpm --filter @yomorai/landing deploy:pages` builds and runs `wrangler pages deploy`.
