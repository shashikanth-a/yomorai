# Changelog

All notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/) (before 1.0, minor versions may change behaviour).

## [Unreleased]

## [0.0.6]

- A page counts as settled only when its layout held across frames it actually painted. On a busy machine the 50 ms
  fallback timer could fire twice before the next frame, so a moving element was taken as settled and captured mid-move.
  A page that paints no frames at all (in the background) is still sampled by the timer (BROWSER-010).
- The classification gate accepts a model's intent reference only for a difference the cited item covers: the element
  is within the components the author or the diff gave the item (any element for a design-token or global-style item;
  aliases such as `btn` and `nav`, BEM blocks and CSS-modules names count, Tailwind utilities do not), and for a colour,
  spacing, border-radius, typography or accessibility difference the author's own words state that property class,
  from a fixed, broad vocabulary ("darker", "brand teal", "roomier", "pill", "restyle") with negation read within its
  clause. When a grounded, in-scope item's coverage cannot be verified, the difference is `inconclusive` with a
  question to the author naming the property or element to describe, never `intended_change` and never
  `unintended_change`. A classification benchmark of the replay set had found every model calling the a11y-regression
  variant's undescribed muted-text colour change on `/products` ("token touch-up") intended, and the gate accepting it
  (CLASS-023). The pull request's commit messages (one page, at most 50) are now fetched beside its files and read as the
  author's words for this check only; linked issues are not read. The replay labels tell the footer's described shift
  from the order summary's undescribed one on `/checkout` (`summaryIncludes`), and every expected entry must label a
  captured observation (VERIFY-011).
- On Cloudflare, a review's Workflow instance and batch runners, and any repository agent or installation ledger
  created from now on, are created with a location hint: `YOMORAI_LOCATION_HINT`, or else the region D1 reports
  serving from. A live review's steps took 230 to 270 ms per D1, R2 and Durable Object call against 0.1 ms of SQL,
  because nothing placed them near the data; Smart Placement moves only the fetch handler. Existing agents and ledgers
  keep their location and their state (DEPLOYOPS-014). `GET /healthz/placement`, behind `SELFTEST_TOKEN`, reports where
  the Worker, a Workflow step and each Durable Object class run and their round trips to D1 and R2 (DEPLOYOPS-013).
  The deployment gains a one-step Workflow, `yomorai-placement-probe`.
- Free plan intent no longer fails on about half of its calls. Its reasoning model, `@cf/qwen/qwen3.8-27b`, writes
  longer replies than the paid plan's `glm-5.3`, on which the intent limit (1,216 tokens) was measured: measured live,
  16 of its 32 intent replies were longer, so they were cut off, and those whose reasoning alone used the limit came
  back with no content, which the Workers AI binding adapter reported as an answer without text instead of a cut-off
  reply, so it was never repaired. Output limits are now per model where a model's measurements differ: qwen gets
  intent 3,520 (p95 2,335) and classification, repair and fallback 5,696 (p95 3,758); every other model keeps the call
  site's limit. A reply whose reasoning used the whole limit is now reported as cut off with empty text and repaired
  once with double the limit (MODEL-014, MODEL-009).
- Spend views name the price table version each period's entries were priced with and that version's own date. They
  showed the entries' version beside the current table's date; a period priced by several versions now says "mixed
  versions" and dates each one (BUDGET-008).

- Workers AI's gemma (`@cf/google/gemma-4-26b-a4b-it`, the Free plan's visual model and the default intent linker)
  answers `json_schema` requests again. It refused every reply schema with error 8007: its grammar engine (xgrammar)
  cannot combine a pattern with a length limit, which every id had, nor compile zod's `starts_with` format. The schema
  sent to a model is now a projection without the combinations xgrammar refuses, an id's length folded into its
  pattern; replies are still validated against the full schema, so nothing is accepted that was not before. The
  linker's 8007 refusals, hidden by the fallback to the reasoning model, were this (MODEL-018). The same unknown format
  made qwen (`@cf/qwen/qwen3.8-27b`, the Free plan's reasoning model) refuse every intent call.
- Workers AI's per-minute rate limit (code 3021, HTTP 429) is waited out with the bounded backoff, like running out
  of capacity, instead of failing the call at once. Over REST (the CLI, the MCP server, the Action, DeepSeek and any
  OpenAI-compatible endpoint) an HTTP 429 is waited out the same way, for as long as `Retry-After` asks up to 30 s
  (MODEL-016).
- Browser Run sessions are closed when a review's browser work ends, instead of being disconnected and left to idle.
  A session belongs to the review that acquired it and is reused only between that review's own batches and waves;
  once every batch has run the review closes all of them, and `finish` closes any opened since (test-candidate
  self-checks), on success, failure, cancellation or a budget stop. The keep-alive drops from 10 minutes to 60 s, a
  safety net for a crashed step. Before, sessions idled for their 10-minute keep-alive: on the measured deployment
  about 80 to 85% of the billed browser time. Each review now starts its browsers cold, about 1.3 s later than one
  that reused a previous review's session. A review cancelled, superseded or revoked has its sessions closed by the
  repository's agent at once, even when its Workflow never reaches its own closing steps; a dropped session (lost
  connection) is closed too, since Browser Run may keep it open; and session records of a terminated Workflow are
  closed and metered by a sweep instead of being deleted after a day.
- Browser time in the spend ledger matches what Browser Run bills: session wall time from acquisition to close, idle
  included. Each closed session adds a `browser_session_idle` entry beside its executions' `browser_seconds`; a new
  session reserves 4 minutes of browser time before it is acquired, and a budget that cannot cover it stops the
  review (`budget_exhausted`). The reservation is kept by the repository's agent until the session registers, and a
  session's entry is appended once in one ledger transaction, however many closers run at once. Costs per review shown
  before this change left out the idle time.
- **Faster visual descriptions: new default describer on both plans.** Visual differences are now described by
  `@cf/mistralai/mistral-small-3.1-24b-instruct` (Workers AI, free tier) instead of `@cf/qwen/qwen3.8-27b` (paid) and
  `@cf/google/gemma-4-26b-a4b-it` (free). On 10 real visual differences it answered in 3.5 s at the median and 4.9 s at
  the 95th percentile (Qwen: 14.9 s and 43.6 s), every answer valid, at $0.00084 a call (Qwen: $0.0027). Its output
  limit is 320 tokens, measured from its replies; a configured describer that reasons (such as `qwen3.8-27b`) keeps
  the 3,776-token limit measured on one. A repository that configured its own vision model keeps it.
- **Sampling per model.** `models.profiles.<site>` accepts `topP` and `topK` besides `temperature`. A call site
  without them now uses the model's recommended sampling from Yomorai's model catalogue, else temperature 0 as before:
  Mistral Small 3.1 temperature 0.15 (its model card), Gemma 4 (the intent linker) temperature 1.0, top-p 0.95, top-k
  64 (Google's guidance); GLM-5.3 and Qwen 3.8 stay at temperature 0, because their vendors' sampling was no better
  on Yomorai's own calls (and GLM-5.3's was slower). `top_k` is sent only to models that accept it; setting it for
  any other model is a configuration error. Sampling changes what a model proposes or describes, never how a
  difference is classified: the rules still decide that. Each model call records the sampling it used.
- The built-in price table (version `2026-12-04.1`) adds Mistral Small 3.1 at $0.351 / $0.555 per million input /
  output tokens; its Workers AI prices now come from the model catalogue, so a model's shown and charged prices
  cannot differ.

## [0.0.5]

- A review that reused another review's production capture (production-baseline cache) lists that capture with its
  own evidence, in the dashboard, the API and the export. Its findings were shown unsupported, and the evidence viewer
  reported an integrity failure, although every stored blob matched its hash. The reused evidence is still checked
  against its hash; a mismatching or missing blob is still reported as such. The local MCP server's
  `get_finding_evidence` does the same, and no longer answers `supported: true` on the preview evidence alone; a
  finding that cites evidence that is not stored (any review's) is now unsupported there too, as in the API.
- A masked element (a clock, a timestamp) no longer causes a spurious one-pixel finding at its edge. On Linux
  Chromium a clock's last digit can paint its anti-aliased edge one pixel past the element's box, outside the mask.
  A mask now covers its element's box plus one device pixel on every side; a change confined to that one pixel is
  not compared, and anything further out is.
- While a review is writing, the spend ledger and the audit log are reported as "still being written" instead of
  "Totals cannot be verified" or a broken chain. Nothing was wrong: the check raced the writer. A record planted
  outside the chain is still reported as a break. **Behaviour change for scripts:** in that case
  `yomorai audit verify` and `yomorai spend` now exit 3 (incomplete) instead of 1; a real break still exits 1.

## [0.0.4]

- Re-run: **Run again** on a finished review's check, **Run review** on the check of a commit no trigger reviewed,
  GitHub's **Re-run** of a check or of all checks, and **Re-run** in the dashboard ask for a new review of the same
  commit. Existing GitHub Apps must tick **Check suite** under *Permissions & events → Subscribe to events* for the
  "Re-run all checks" button to reach Yomorai.
- `/yomorai review`, the check buttons and GitHub's Re-run start a review only for someone who may approve it (the
  approver minimum, self-approval and fork rules); the request is their approval of that commit. Anyone else is
  refused with one reply per person and commit, and nothing is created. In the dashboard their request waits for a
  maintainer. An API token approves by asking only with the `approve` scope.
- Refused approvals and requests from people below `write` are no longer audited (anyone can comment on a public
  repository); they are logged, at most 20 lines a minute, then one per hundred, plus a summary. A collaborator's
  refusal is audited once per person and commit.
- Trace limits: `LANGFUSE_SAMPLE_RATE` (0 to 1, default 1) exports that share of reviews, each review all or nothing.
  `YOMORAI_TRACE_CONTENT` is `full` (default), `metadata` (timings, models, usage, cost and identifiers; no prompt,
  reply, page or pull-request text) or `none` (nothing exported). `doctor` shows both.
- Audit hardening: deliveries whose signature does not verify are answered 401 and no longer audited (they are
  logged and counted), also while a migration is pending. Audited changes are written in the same transaction as
  their record. `GET /api/audit/verify` needs maintainer permission on a served repository, or an API token with the
  `approve` scope: `yomorai audit verify --remote` with a `read` or `review` token now gets 403. One walk of the log
  is reused for ten minutes.
- Reviews stored before titles were kept get theirs from GitHub once (at most ten pull requests per list request) and
  keep it.
- Evidence retention writes its audit records before it deletes anything. Records of not-reviewed checks are removed
  after thirty days.
- The dashboard's review lists and repository overview load without reading every stored report or asking GitHub
  for each row. Schema version 4 stores a summary with each report (`0004_report_summaries.sql`; the deploy command
  applies it), and a review keeps its pull request's title. API responses carry a `Server-Timing` header with the
  number and duration of the store, coordinator and GitHub calls they made.
- Schema version 5 (`0005_query_indexes.sql`): apply the D1 migrations before deploying; until then the Worker
  answers 503 `schema_out_of_date`.
- Evidence listings ask R2 for each object's metadata instead of downloading and hashing it; uploads now carry their
  SHA-256, which R2 verifies and keeps. Content and exports are still read and verified. Objects stored before this
  release are still read for their status until they expire.
- The nightly retention run deletes in batches and stays well under the Worker's subrequest limit; a large backlog
  is cleared over several nights instead of failing every night. Stale baseline-cache rows are removed.
- Spend totals are summed by the database over every entry; repositories and installations with more than 10,000
  entries were undercounted.
- The review comment reads as prose. Author and model text lose their Markdown, character references are decoded
  once, elements, roles, times and places are named in words, and finding ids are links to the dashboard. The
  verdict is never contradicted by what follows, and each thing is said once. "Also in this PR" lists what the
  pull request changes without describing it. Model text is rewritten only as whole clauses, approximations are
  said once, and notes or questions that only repeat "Also in this PR" are dropped. Questions about Yomorai's own
  page mapping go to the dashboard, never to the author.
- The check run's summary is the verdict, why a review is partial, and the dashboard link. The comment ends with
  "How this was decided": every model that answered (the intent linker included), ignore rules and masked regions
  when any, and analyses that did not complete. Cost and test candidates are in the CLI, HTML and dashboard reports.
- A page inside the change's scope is visited, never reported as untouched; for a stylesheet-only change its links
  and controls are listed as not run. A difference is recorded on the page shown when it was captured (a scenario
  that clicked to another page), and the same difference seen by several scenarios is reported once.
- A Workers AI refusal no longer fails a review. Documented transient codes are retried; when the provider still
  cannot answer, the review finishes with the rules' decision and an evidence gap naming the error code. The plan's
  intent linker falls back to the reasoning model. A missing AI answer makes a review partial only when it concerns
  a difference that affects the verdict.
- Reviews are faster: a page's interaction scenarios run in its own browser batch, production's second pass
  overlaps its first, evidence is written and read concurrently, the Workflow takes fewer steps, and test
  candidates are generated after the verdict is published. A review of a four-page site went from about 3.5
  minutes to about 70 seconds.
- `CONTEXTS_PER_BROWSER` (default 4, at most 8) now also bounds test-candidate self-checks.

## [0.0.3]

- A production page that sends Cloudflare Web Analytics (`POST /cdn-cgi/rum`) is compared again. The production guard
  still blocks the request (nothing is sent) but no longer stops the visit for it; before, every route of such a site
  was "not compared". Your own telemetry can be listed in the new `ignoredRequests` (same fields as `safeRequests`).
  Navigations and form submissions are never treated as telemetry; beacons are not by default.
- A page that was not compared says why, naming the blocked request by method and path; the terminal report prints
  the reasons in full.
- `review` exits with the code its report states: 3 only when nothing was compared (or the review did not finish). A
  partial review that compared some pages, such as one adding a page production does not have yet, exits by its
  findings. The Action's `fail-on: incomplete` follows this.
- The production-baseline cache key includes production's origins, `safeRequests` and `ignoredRequests`; entries
  cached by 0.0.2 are not reused.
- "Deploy to Cloudflare": a button in the README deploys the Worker and the dashboard from the `deploy` branch, a
  self-contained package that `scripts/build-deploy.ts` builds from `main` (without the Lighthouse container). A setup
  page at `/setup`, behind `SETUP_TOKEN` (64 hex characters), creates the GitHub App with GitHub's manifest flow and
  stores its credentials in the deployment's D1 database, encrypted with AES-256-GCM under `YOMORAI_CREDENTIALS_KEY`.
  Schema version 3 adds the `app_credentials` table; the deploy command applies it.

## [0.0.2]

- The GitHub Action is at the repository root (`shashikanth-a/yomorai@v0.0.2`), so GitHub Marketplace can list it; `apps/github-action@v0.0.1` still works at that tag.
- The MCP server is listed in the MCP Registry as `io.github.shashikanth-a/yomorai` (the npm package carries `mcpName`).
- A Docker image with the CLI and Chromium, `ghcr.io/shashikanth-a/yomorai`, for CI systems other than GitHub Actions.

## [0.0.1]

First public release.

- Review engine: production and the pull request's preview compared in real browsers (pixels, DOM, accessibility tree, behaviour, runtime errors, Lighthouse), every finding classified by a deterministic gate, evidence stored content-addressed and write-once.
- Maintainer approval bound to the exact commit before anything runs; production is read-only by enforcement.
- `npx yomorai`: the CLI, local reviews with local Chromium and SQLite; `npx yomorai mcp`: the MCP server for coding agents.
- GitHub Action, and self-hosting on Cloudflare (Workers, Workflows, Durable Objects, Browser Run, D1, R2) with a dashboard.
- Model profiles per call, a spend ledger with a dated price table, evaluation sets.
- TLA+ models of the critical protocols, checked with TLC; requirements traced to tests; a release gate.

Known limitations: [docs/status.md](docs/status.md).

[Unreleased]: https://github.com/shashikanth-a/yomorai/compare/v0.0.6...HEAD
[0.0.6]: https://github.com/shashikanth-a/yomorai/compare/v0.0.5...v0.0.6
[0.0.5]: https://github.com/shashikanth-a/yomorai/compare/v0.0.4...v0.0.5
[0.0.4]: https://github.com/shashikanth-a/yomorai/compare/v0.0.3...v0.0.4
[0.0.3]: https://github.com/shashikanth-a/yomorai/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/shashikanth-a/yomorai/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/shashikanth-a/yomorai/releases/tag/v0.0.1
