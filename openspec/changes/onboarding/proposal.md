# Proposal: Onboarding without the manual steps

## Why

The first real self-hosted trial (a Cloudflare Pages site, a hand-deployed Worker, one maintainer) needed more manual steps than a user should take, and showed two defects:

- **Pull requests from the repository's own maintainer wait for approval.** By default an author cannot approve their own pull request, so a solo maintainer cannot run a review at all until they find `trust.allowSelfApproval`. Even with it, every commit of their own needs `/yomorai approve <sha>`. CI runs on a maintainer's push without asking; Yomorai should too.
- **Cloudflare Pages discovery cannot succeed.** Pages gives every deployment its own hostname, `https://<hash>.<project>.pages.dev`. Preview `origins` are exact (DEPLOY-006), so every discovered Pages preview is refused as `origin_not_allowed`.
  - The trial's workaround, a fixed branch alias with `static` discovery, never binds the preview to the head SHA (DEPLOY-002). A review can compare an older build.
- **An installed but unconfigured repository is silent.** A pull request in a repository without `yomorai.config.yaml` (and without a dashboard config) gets no check and no comment. Nothing tells the owner what to do next.
- **`yomorai init` detects nothing.** It writes a template with placeholder origins and `github-deployments` discovery, and no `trust` block. Every value is filled by hand.
- **A hand-deployed Worker's configuration drifts.** `wrangler.deploy.jsonc` is written by hand from `wrangler.jsonc`, and nothing compares the two. After the setup page was added, the trial's deploy configuration did not route `/setup` to the Worker, and the page could not be reached.
- **`yomorai init --cloudflare` asks for secrets the operator must generate.** Three 64-hex values, typed by hand.

## What changes

1. **Trusted authors run without a separate approval (AUTHZ-009; modifies AUTHZ-001).** With `trust.autoApproveAuthors` set to a permission (`write`, `maintain` or `admin`), a review of a pull request starts without a comment, if:
   - its author, and the event's sender (who opened the pull request or pushed the head), hold at least that permission, read live from GitHub at the head SHA;
   - its head branch is in the same repository, never a fork;
   - under `maintain` or `admin`, the event is a push (`synchronize`), whose sender is the pusher. On opened, reopened and ready for review the sender may not be who pushed the head (a collaborator's commits on a draft a maintainer marks ready), so those wait for a maintainer. Under `write` this does not matter: anyone who can push to a branch of the repository holds write.

   The run is recorded as an approval by policy: the author, the permission read and the head SHA, audited like any approval. Everyone else still needs a maintainer's approval of the exact SHA, and budgets and the production guard apply to every run.

   The schema default stays off, so existing deployments are unchanged. The configuration `init` writes, and the one the unconfigured-repository check suggests, set it to `write`.
2. **Preview origin patterns (DEPLOY-007; DEPLOY-006 unchanged for exact origins).**
   - A preview origin may be `https://*.<host>`. The `*` matches exactly one DNS label.
   - Production origins stay exact, because the guard and the navigation allowlist depend on them.
   - Discovery still binds every preview to the head SHA (DEPLOY-002), so `cloudflare-pages` discovery works with `https://*.<project>.pages.dev`.
3. **An unconfigured repository says what to do (DEPLOYOPS-011).** A pull request in an installed repository with no configuration gets one neutral check, "Yomorai is installed but not configured for this repository". The check carries a suggested `yomorai.config.yaml`, built from what the installation can read: the repository's GitHub deployments and environments, and its homepage URL. It also links to the dashboard's configuration page.
   - It needs no new App permission (checks: write, which it has).
   - Yomorai never commits to the repository.
4. **`yomorai init` detects the project (CLI-008).** It reads the repository for a Cloudflare Pages project: a `wrangler pages deploy --project-name` in `package.json` scripts, or `pages_build_output_dir` in `wrangler.toml`. For that project it writes:
   - `cloudflare-pages` discovery and the `*.<project>.pages.dev` preview origin;
   - the production origin, from the Pages custom domain when wrangler can list it.

   It also writes the `trust` block. Anything it cannot detect stays a marked placeholder, as now.
5. **`init --cloudflare` generates the secrets (CLI-009).** It generates `SETUP_TOKEN`, `SESSION_SECRET` and `YOMORAI_CREDENTIALS_KEY` and stores them with `wrangler secret put`, never printing them. It saves a copy of the credentials key and the setup token to files readable only by the user. It prints the setup URL and the command that copies the token.

   The Deploy to Cloudflare button cannot generate secrets (the platform asks for them), so its descriptions gain the exact command.
6. **The deploy configuration is generated and checked (DEPLOYOPS-012).**
   - `yomorai deploy-config` writes `wrangler.deploy.jsonc` from `wrangler.jsonc` plus a small local file of deployment values: ids, plan and model settings.
   - `yomorai doctor` reports any difference between the deployed configuration's routing, bindings and migrations and what the template requires.
   - The trial's `run_worker_first` gap would have been reported.

7. **A waiting review is visible on the pull request (GH-006).** Today the only signals are a check GitHub shows as a red ✗ (its approve button sits in the Checks tab) and the dashboard's filter. The single consolidated PR comment now says the review is waiting, names the SHA and links to the dashboard page with an **Approve** button.

8. **Intended changes are recognised (CLASS-017, CLASS-018).** In the trial, the note the pull request describes was filed as an "unintended change", and so was the hero moving up by the note's height. The changed files could not be linked to a route, so no intent was in scope.
   - **Deterministic first:** an added element's text that appears verbatim in the intent links it.
   - **Geometry:** a displacement equal to an intended element's height is that element's consequence.
   - **Models propose only:** a fast model may propose a link with a verbatim quote, and code verifies the quote before it counts.
   The linker is its own model role, `models.linker`. It defaults to `@cf/google/gemma-4-26b-a4b-it` on Workers AI ($0.10 / $0.30 per million tokens, about $0.0004 a call).
   - **When it runs:** only for differences still unlinked after the deterministic steps, at most one call per scenario.
   - **Cost tracking:** each call is recorded in the spend ledger as call site `intent_link`, reserved against `budgets.perReviewUsd` and capped by `maxOutputTokens`. A skipped call is an evidence gap, never a guess.
   - **Quality:** the refused-proposal rate is recorded per model and added to the evaluation sets.
9. **Production drift is not blamed on the pull request (CLASS-019).** With production's commit unknown, a difference on an element nothing in the pull request reaches is inconclusive, with the fix (`buildIdPath` on production), not "unintended".
10. **A preview must be verifiable (DEPLOY-008).** `static` preview discovery without `buildIdPath` waited 30 minutes and failed in the trial. It is now a configuration error, named on the check at once.
11. **The comment links to the review and shows screenshots (GH-007, GH-008).**
    - **Links:** with `DASHBOARD_URL` empty, the comment had no links. It now defaults to the deployment's own origin.
    - **Screenshots:** visual findings get production and preview crops, served by the deployment under one-image capability URLs that expire with the evidence. `report.commentImages: false` turns them off. Masks stay applied.
11a. **The comment reads like a reviewer's note (GH-009).** The trial's comment was hard to read: a symbol tally, one block per viewport, DOM paths and escaped tags, the same model named on every line, a generic suggestion under changes the description covers, six near-identical "not planned" lines.
    - One verdict sentence first, consistent with the counts and the check.
    - "Needs your attention", "As intended" and "Also in this PR, not in the description", then folded details.
    - One item per change across viewports, located as page › section › element (computed from the DOM snapshot) and linked to the element on each deployment (a text fragment, else the nearest id, else the page), within the configured origins only.
    - Each model named once; a disagreement between the AI and the decision said in words.
12. **Local reviews are named (CLI-010):** the repository from the git remote, the branch, the commit's author and subject, instead of `local/review`, `#0` and `unknown`.
13. **The setup page's token field** no longer shows an error border before anything is typed.

## Not in this change

- The GitHub App's Create and Install clicks: GitHub requires a person for both.
- Merging or approving pull requests: Yomorai reports only (no change).
- A hosted multi-tenant service.

## Impact

- **Code:**
  - `packages/schemas` (trust, origin patterns);
  - `packages/core` (coordinator: approval by policy);
  - `packages/deployments` (pattern matching);
  - `apps/worker` (webhook, unconfigured check, doctor data);
  - `apps/cli` (init detection, secrets, deploy-config, doctor);
  - `packages/reporting` (the onboarding check);
  - the docs.
- **Formal:** `formal/classification` gains the verified intent link and the consequence rule (a model proposal never decides alone). `formal/approval` gains the policy approval. An approval by policy is valid only for a same-repository head whose author's live permission meets the threshold, and it is never reused for another SHA. TLC must stay green.
- **Requirements:**
  - modified: AUTHZ-001;
  - added: AUTHZ-009 (critical), DEPLOY-007 (critical), DEPLOYOPS-011, DEPLOYOPS-012, CLI-008, CLI-009, CLI-010, GH-006, GH-007, GH-008, GH-009, DEPLOY-008, CLASS-017 (critical), CLASS-018 (critical), CLASS-019, CLASS-020 (critical).
