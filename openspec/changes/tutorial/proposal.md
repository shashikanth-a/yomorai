# Proposal: A tutorial

## Why

The site explains what Yomorai does, and the docs explain every option. Nothing walks a newcomer from installing it to running it on every pull request. That path crosses the CLI, the dashboard, the configuration, the GitHub Action and the MCP server.

## What changes

- `docs/tutorial.md`: ten short chapters, from `npx yomorai` to self-hosting. Every command and output is copied from a real session with the published package. The screenshots come from `yomorai serve` on that session's review, through `apps/landing/scripts/tutorial-shots.ts`, which shows a neutral name in place of the local account.
- The site renders it at `/tutorial/` with Starlight. The Markdown stays in `docs/`, so it reads the same on GitHub. The tutorial uses the site's dark theme, type and colours; signal and intended keep their meanings, so neither is the accent.
- The landing page, the sitemap and `llms.txt` link to it. The sitemap is now the one Astro generates (through Starlight), named in `robots.txt`; the hand-written one is gone, so there is one. CSS is now split per page, so the landing page and the tutorial never receive each other's styles.

## Impact

`apps/landing` and `docs/`. Adds LAND-008.
