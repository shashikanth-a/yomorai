# Tasks

## 1. Discovery

- [x] 1.1 Canonical, Open Graph, Twitter/X card and schema.org metadata from the build's site URL (LAND-007). Verify: `[LAND-007]` landing test.
- [x] 1.2 A 1200×630 preview image rendered by `apps/landing/scripts/og-image.ts` (LAND-007).
- [x] 1.3 `robots.txt`, the sitemap (Astro's generated `sitemap-index.xml` since the `tutorial` change) and `/.well-known/security.txt` generated from the site URL; `llms.txt` lists every channel (LAND-007). Verify: `[LAND-007]` landing test and `apps/landing/src/discovery.test.ts` (another site URL).
