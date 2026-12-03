# Tasks

## 1. Videos

- [x] 1.1 `src/lib/media.ts`: the media file names and `PUBLIC_MEDIA_BASE` (an http(s) URL or a site path; anything else fails the build) (LAND-010). Verify: `[LAND-010]` tests in `apps/landing/src/lib/media.test.ts`.
- [x] 1.2 `src/components/Videos.astro`: the explainer and the demo sections, rendered only when the base is set; 720p below 1200 px; captions on by default for the explainer; the loop plays muted only while in view and not under reduced motion (LAND-010). Verify: `[LAND-010]` tests in `apps/landing/tests/videos.spec.ts`.
- [x] 1.3 `deploy:pages` builds with the production media base unless one is set; the README documents the base, the file names and the CORS the host must send (LAND-010).

## 2. Defects

- [x] 2.1 Clip each chapter floor to its chapter (LAND-011). Verify: `[LAND-011]` tests in `apps/landing/tests/landing.spec.ts` and `apps/landing/tests/videos.spec.ts`.
- [x] 2.2 `astro dev` serves the page: `@babel/core` 7 for `@preact/preset-vite`. Verify: start `astro dev`, fetch `/` and `/src/islands/Lens.tsx` (200).
