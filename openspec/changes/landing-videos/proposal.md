# Proposal: Landing page videos

## Why

The page explains Yomorai in still images and scroll scenes. Two short videos say it faster: a 90-second narrated explainer and a recorded review run in the dashboard. The videos are large binary files, so they stay out of the public repository and are served from a media host. A build without that host must still produce a whole page.

Two defects showed up while the videos were being previewed. The page scrolled sideways (144 px at 1440 px wide, 39 px at 390 px): the receding floor of the “Yours” chapter is 20% wider than the chapter, and unlike the other chapters with a floor, “Yours” has no paint containment to clip it. And `astro dev` failed on the tolerance lens island with `path.scope.buildUndefinedNode is not a function`: pnpm resolved the `@babel/core` peer of `@preact/preset-vite` (which declares `7.x`) to the workspace's Babel 8, and the Babel 7 JSX development transform calls a scope method that Babel 8 removed. Production builds never run that transform, so only the dev server broke.

## What changes

- Two sections after the hero: “How it works, in 90 seconds.” (the explainer: poster, a play control, sound and captions on request) and “See a review run” (the demo: a silent loop that plays only while on screen, a poster and play control under reduced motion, and the narrated cut on request).
- A video file that cannot be played leaves the poster, a visible “Video unavailable right now” line and a link to the file; a failed narrated cut returns the demo to its loop. Reduced motion and Save-Data fetch nothing of the demo until asked, and the page picks 720p or 1080p in script.
- Every media URL derives from one build-time setting, `PUBLIC_MEDIA_BASE`. Unset or blank, the page renders neither section. The production deploy sets it to the media host.
- The floor of every chapter that has one is clipped to the chapter's width; the page never scrolls sideways.
- `apps/landing` declares `@babel/core` 7 so the Preact preset's peer resolves to the version it supports.

## Impact

`apps/landing` only (plus the lockfile and `.gitignore`, which now keeps video files out of `apps/landing`). Adds LAND-010, LAND-011 and LAND-012.
