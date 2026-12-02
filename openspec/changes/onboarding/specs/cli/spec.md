# Spec Delta

## ADDED Requirements

### Requirement: init detects the project
ID CLI-008. `yomorai init` SHALL detect a Cloudflare Pages project in the repository and write `cloudflare-pages` discovery, the preview origin `https://*.<project>.pages.dev`, the production origin when Wrangler can list the custom domain, and a `trust` block with `autoApproveAuthors: write`. It SHALL leave undetected values as marked placeholders and say what it detected.

#### Scenario: A Pages site
- **WHEN** `package.json` deploys with `wrangler pages deploy dist --project-name shop`
- **THEN** the configuration has `cloudflare-pages` discovery for `shop` and the origin `https://*.shop.pages.dev`

### Requirement: init --cloudflare generates the secrets
ID CLI-009. `yomorai init --cloudflare --run` SHALL generate `SETUP_TOKEN`, `SESSION_SECRET` and `YOMORAI_CREDENTIALS_KEY` from a cryptographic source and store each with `wrangler secret put`, without printing a value. It SHALL save the setup token and the credentials key to files readable only by the user, and print the setup URL and the command that copies the token.

#### Scenario: Provisioning
- **WHEN** `init --cloudflare --run` completes
- **THEN** the three secrets exist on the Worker, no value appears in the output, and the two files are mode 0600

### Requirement: Local reviews are named after the repository
ID CLI-010. A local review SHALL record the repository from the git remote (`owner/name`), the branch, the head commit's author and subject, so the dashboard and reports show them instead of `local/review`, `#0` and `unknown`. Without a git remote, the directory name SHALL be used.

#### Scenario: A clone of a GitHub repository
- **WHEN** `yomorai review` runs in a clone of `acme/shop` on branch `hero-note`
- **THEN** the review is listed under `acme/shop`, titled with the branch and the head commit's subject, by the commit's author
