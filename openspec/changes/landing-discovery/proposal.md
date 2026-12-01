# Proposal: Landing site discovery

## Why

The landing site moved to its own domain, `yomorai.com`. A link to it shared in chat or on social media showed no preview image. Search engines had no canonical address, so `www.yomorai.com` and `yomorai.pages.dev` counted as duplicates. They also had no sitemap and no structured description of the product. Agents had `llms.txt`, but it did not say where the code, the package, the MCP Registry entry, the Action and the image live.

## What changes

- The page declares its canonical address. That address comes from the build's site URL: `yomorai.com` by default, or `PUBLIC_SITE_URL` for a fork's site.
- The page carries Open Graph and Twitter/X card tags with a 1200×630 preview image rendered from the site's own fonts, colours and stills, plus schema.org `SoftwareApplication` data.
- `robots.txt`, `sitemap.xml` and `/.well-known/security.txt` are generated from the same site URL, so a fork's build never points crawlers at another domain.
- `llms.txt` lists the site, the source, the npm package, the MCP Registry name, the Action and the Docker image.

## Impact

`apps/landing` only, plus the homepage fields of `package.json` and `server.json`. Adds LAND-007.
