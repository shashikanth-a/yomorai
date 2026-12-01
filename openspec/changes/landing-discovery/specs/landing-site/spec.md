# Spec Delta

## ADDED Requirements

### Requirement: Discovery by search engines, link previews and agents
ID LAND-007. The page SHALL declare one canonical address, derived from the build's site URL. It SHALL carry Open Graph and Twitter/X card metadata whose URL is that canonical address and whose image is a 1200×630 preview served by the site, plus schema.org `SoftwareApplication` data naming the canonical address. The site SHALL serve `robots.txt`, a sitemap, `llms.txt` and `/.well-known/security.txt`. Every absolute address in them SHALL derive from the same site URL.

#### Scenario: A link is shared
- **WHEN** a chat or social client fetches the page to build a preview
- **THEN** it finds the title, description, canonical URL and a 1200×630 image with alternative text

#### Scenario: A fork builds its own site
- **WHEN** the site is built with `PUBLIC_SITE_URL` set to another address
- **THEN** the canonical URL, the Open Graph URL, the structured data, `robots.txt`, the sitemap and `security.txt` all name that address and none names `yomorai.com`
