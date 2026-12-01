# Design: Yomorai v0.0.1

## Context

Greenfield repository (OpenSpec scaffolding only). Motivation and scope: see `proposal.md`. Requirements: see `specs/*/spec.md`; every requirement carries a stable ID (e.g. `LIFE-004`) that the traceability registry, tests and formal models reference.

Provider facts verified on 2026-11-30 (details, prices and open items in `docs/research/providers.md`; re-verified in task 2.3):

| Fact | Source | Consequence |
|---|---|---|
| Cloudflare Browser Rendering is now **Browser Run**; Playwright support GA; Workers Paid default ≈120–200 concurrent browsers, 1–3 new instances/s; Free plan 10 browser-min/day | developers.cloudflare.com/browser-run/limits, changelog 2025-09-25, 2026-08-20 | Primary scenario browser; per-account concurrency limiter required; free plan only viable for demos |
| Browser Run exposes a **CDP endpoint** usable from any environment (2026-04-10) | changelog 2026-04-10-browser-rendering-cdp-endpoint | Lighthouse-over-CDP is *possible* but undocumented → gated behind a conformance spike, not default |
| Workers AI hosts `@cf/google/gemma-4-26b-a4b-it` (vision, function calling, 256K ctx) | developers.cloudflare.com/ai/models/@cf/google/gemma-4-26b-a4b-it | Default `visual` model; image payload format must be verified (task 8.1) |
| DeepSeek API is OpenAI-compatible, supports JSON mode (`response_format: json_object`) and tool calls; model names have changed over time | api-docs.deepseek.com | Model ID is configuration only; `doctor` lists `/models`; no hardcoded default beyond documented example |
| Agents SDK integrates with **Workflows** for durable step execution; Agents = real-time state, Workflows = durable steps | developers.cloudflare.com/agents/concepts/workflows | Workflow per review; Agent (Durable Object) per repository |
| Browser Run price: $0.09 per browser-hour beyond 10 included; $2.00 per concurrent browser beyond 10 (monthly average of daily peaks) | developers.cloudflare.com/browser-run/pricing | Concurrency is the binding cost; price table is dated configuration (BUDGET-001) |
| Lighthouse requires Node + Chrome; cannot run inside a Worker isolate | Lighthouse architecture | Separate Node performance runner (PERF-005) |

## Goals / Non-Goals

**Goals:**
- One portable engine, three hosts (Cloudflare Worker, CLI/Node, GitHub Action) with identical findings for identical evidence (CLI-005).
- Deterministic pipeline with AI confined to three bounded tasks: intent inference, visual description, classification proposal — each followed by deterministic validation.
- Critical protocols (approval, execution, budget, isolation, classification) modelled in TLA+ and conformance-tested against the implementation.

**Non-Goals (design-level boundaries, not capability cuts):**
- Browsers other than Chromium in v0.0.1 (Firefox/WebKit visual parity is a different product problem).
- Deployment providers beyond those in DEPLOY-001; adapters are the extension point.
- Multi-tenant SaaS operation; one deployment serves one customer (one GitHub App installation set).
- Exhaustive device emulation (three documented profiles + custom).

## Decisions

### D1. Hexagonal engine with ports; Cloudflare only in adapters
`packages/core` defines ports: `BrowserProvider`, `PerformanceProvider`, `ModelProvider`, `MetadataStore`, `BlobStore`, `SecretStore`, `GitHubClient`, `DeploymentProvider`, `Clock`, `Ledger`. Analysis packages are pure functions over evidence. Adapters: `adapters-cloudflare` (Browser Run, D1, R2, Workers AI, secrets), `adapters-node` (local Playwright, SQLite, filesystem, env secrets). ESLint `no-restricted-imports` and `scripts/check-boundaries.mjs` enforce DEPLOYOPS-003.
*Alternative:* Cloudflare-first code with Node shims — rejected; breaks CLI parity and makes testing depend on Miniflare for pure logic.

### D2. Orchestration: Workflow per review, Agent per repository
- **`RepoAgent`** (Agents SDK, Durable Object keyed by `owner/repo`) is the **single writer** for review state, approvals, delivery-ID dedupe and the budget ledger. Serializing these in one DO gives linearizable transitions (LIFE-002/004, BUDGET-005, AUTHZ-007) without distributed locks, and its WebSocket pushes live progress to the dashboard (DASH-003).
- **`ReviewWorkflow`** (Cloudflare Workflows) runs the 27-step pipeline as 12 durable stages (grouping trivially-coupled steps), each idempotent and keyed `(reviewId, stage, attempt)`. Completed steps never re-execute (LIFE-008). Human-assisted auth uses `waitForEvent` with timeout (AUTH-002).
- Every stage begins with `RepoAgent.checkpoint(reviewId)` which returns `continue | cancel`; cancellation is thus observed at stage boundaries plus via an abort signal propagated into browser sessions (LIFE-006).
- Publication is a dedicated final stage executed by the orchestrator only, which atomically checks `headSha == currentHead && state ∉ {cancelled, superseded}` inside the DO before calling GitHub (LIFE-007, GH-003).
*Alternative:* an autonomous agent loop — rejected per product principle "explicit deterministic workflows"; Queues-only — rejected (no step memoization, manual state).

State machine (implemented once in `packages/core/lifecycle`, transcribed in `formal/execution`):
```
pending_approval ─approve(sha==head)→ queued ─start→ running ─done→ succeeded
     ↑   ↑ revoke/new-commit-check          │  ├─fail→ failed
     │   └──────────── queued ──────────────┘  ├─needAuth→ awaiting_human_auth ─resume→ running
  (any non-terminal) ─cancel→ cancelled        │                    └─timeout→ failed
  (any non-terminal) ─newHead→ superseded      └─budgetDenied→ budget_exhausted
```

### D3. Browser execution
Scenario execution uses the Playwright API in both hosts: `@cloudflare/playwright` with the Browser Run binding inside Workflow steps; `playwright` Chromium locally. A thin adapter normalizes launch and records `browser.version()`. Per execution: new `BrowserContext` with `serviceWorkers: 'block'` (route interception does not see SW-handled requests), `bypassCSP: false`, fixed locale/timezone, reduced motion, injected animation-disabling stylesheet (BROWSER-003, BROWSER-006).
Production guard (SCEN-003): `context.route('**/*')` aborts non-GET/HEAD/OPTIONS requests to production origins unless allowlisted; `context.routeWebSocket` blocks production WebSockets unless allowlisted; top-level navigation outside allowlist aborted (BROWSER-007). A step whose action would issue a guarded request is not executed in production at all: the planner marks it from a preview dry-run of the same scenario (preview always runs first), production stops before it, and the remainder is reported `preview_only` (SCEN-008). Guard is installed **before** the first navigation and verified by an in-page probe request whose block must be observed, otherwise the execution aborts (fail-closed).
Concurrency: a per-account semaphore in a global `BrowserLimiter` DO respects Browser Run limits; launches use retry with jitter on 429 (LIFE-005).
Screenshots: full-page capped at 10,000px height (cap recorded as an evidence note); stored PNG. Each production checkpoint is captured twice so that same-environment variance can be subtracted (CLASS-010); this doubles production browser time and is included in budget estimates.

### D4. Performance runner is a separate provider
`apps/perf-runner`: Node service running Lighthouse (pinned version) with chrome-launcher and bundled Chromium, deployed as a **Cloudflare Container** invoked by the Workflow, and run in-process by the CLI. Runs are interleaved (prod, preview, prod, …) N=5 by default, mobile and desktop presets with identical throttling (PERF-001/003). INP: Lighthouse **timespan** mode around one scripted interaction for routes declaring `interactionForInp`; otherwise `not_measured` (PERF-002).
Option B, `cdp-browser-run` provider (Lighthouse connected to the Browser Run CDP endpoint), ships behind a flag and becomes selectable only if its conformance test (task 9.4) passes; the report names the provider either way.
*Alternative:* approximating Web Vitals from Playwright traces inside Workers — rejected as the primary path (not Lighthouse, not comparable to industry numbers), but resource-timing bytes/counts are still captured by the scenario browser as supplementary runtime evidence.

### D5. Model adapters and privacy
Two roles (MODEL-001): `visual` → Workers AI `@cf/google/gemma-4-26b-a4b-it` by default (also an OpenAI-compatible adapter for self-hosted Gemma); `reasoning` → DeepSeek via OpenAI-compatible chat completions with JSON mode. Every call: prompt built from an **allowlisted evidence projection** (never raw network headers, cookies, storage state), passed through the redactor (known secret regexes + exact configured secret values; block on hit) (MODEL-004), output parsed with zod schemas versioned `v1` (MODEL-003). Untrusted text is wrapped in delimited data blocks with a fixed system instruction; policy decisions are never read from model output (INTENT-004). The same framing applies to everything taken from reviewed pages — DOM text, console and network data, screenshots (MODEL-006) — and reasoning-model explanations are accepted only if every evidence ID they cite resolves (CLASS-008).
The reasoning model *proposes* classifications; `packages/core/classification/gate.ts` *decides* using the rules in CLASS-003/004/005. The visual model's schema has no verdict field (VISUAL-004).

### D6. Deterministic analysis libraries
- Visual: `pixelmatch` + `pngjs` (pure JS; runs in Workers within paid CPU limits; tiles of 1440×2000 to bound memory). Element-level geometry diff from DOM snapshots carrying bounding boxes and computed style subsets (VISUAL-003). Dynamic masks: configured selectors + detectors (time-like text regex, `<video>`, iframes from ad domains list, elements with changing `aria-live`).
- DOM/a11y: CDP `DOMSnapshot.captureSnapshot` + `Accessibility.getFullAXTree` (both available via Playwright CDP session in both hosts); matching by `data-testid` → id → role+name → structural path. Focus order by scripted Tab traversal (capped at 100 stops). `axe-core` injected per checkpoint (DOM-003).
- Runtime: Playwright `console`, `pageerror`, `requestfailed`, `response` events; normalizer strips hashes/UUIDs/numbers in URLs and messages (RUNTIME-002).

### D7. Storage
Kysely query layer with dialects for D1 and better-sqlite3 so one migration set serves both (STORE-001). R2/filesystem keys: `evidence/sha256/<hash>`; metadata row holds provenance (BROWSER-005). Write-once enforced by `If-None-Match: *` on R2 put and unique hash key (STORE-003). Retention via Cron Trigger (STORE-004). Audit log: table with `prev_hash`, `hash = sha256(prev_hash || canonical_json(record))` (AUDIT-003).

Core tables: `installations, repositories, repo_config_versions, environments, auth_profiles(encrypted_blob), reviews, review_stages, approvals, deliveries, deployments, scenarios, executions, evidence, findings, finding_evidence, intent_records, test_candidates, usage_events, budget_reservations, budgets, audit_log, api_tokens, schema_version`.

### D8. Approval protocol
Channels (AUTHZ-006): comment `/yomorai approve <sha7+>`, check-run requested action "Approve <sha7>", dashboard, CLI. All call `RepoAgent.approve(actor, sha)` which: fetches live permission via `GET /repos/{o}/{r}/collaborators/{u}/permission`, rejects self-approval per policy (off by default), applies the minimum permission (default `maintain` on organization repositories, `admin` on user-owned ones, never below `write`), resolves the prefix against the **current** head only (prefix must be ≥7 chars and unambiguous), records the full SHA. `synchronize` events invalidate approvals atomically with supersession (AUTHZ-003). The Workflow re-checks via `checkpoint` before execution and before publication (AUTHZ-007). There is no code path or setting that queues a review without an approval record (AUTHZ-001); the brief's rule is implemented without exceptions, including for maintainers' own PRs.

### D9. Secrets and authentication profiles
GitHub App private key, webhook secret, model API keys, and the profile encryption key are Worker secrets. Auth profiles (credentials / storage state) are AES-256-GCM encrypted with that key, AAD = `repo|environment|profileId`, stored in D1; decrypted only inside the execution step, applied via `context.addCookies` filtered to declared origins and `storageState` (AUTH-004/006). Storage state captured after login is re-encrypted and kept only for that execution. Human-assisted mode: Browser Run live-view session URL (or local headed browser for CLI) sent to maintainers via check-run text and dashboard (AUTH-002). CAPTCHA/MFA detector: known iframe origins (recaptcha, hcaptcha, turnstile) and configured selectors → stop (AUTH-003).

### D10. Surfaces
- **Worker app** (`apps/worker`): Hono router — `/webhooks/github` (HMAC-verified before parsing, LIFE-009; trigger rules applied next, LIFE-010), `/api/*` (dashboard + CLI remote + MCP remote), static assets for the dashboard; RepoAgent, BrowserLimiter, ReviewWorkflow exports.
- **Dashboard** (`apps/web`): React + Vite, TanStack Router/Query, typed API client generated from shared zod schemas; GitHub user-to-server OAuth, session cookie (HttpOnly, SameSite=Lax), permission checks server-side on every call (DASH-001). Screens, states and the flagship review-detail and evidence-viewer layouts are specified in `docs/design/dashboard.md` (DASH-009).
- **Landing** (`apps/landing`): Astro static site with islands; visual design per `docs/design/landing.md` (pre-implementation gate, task 1.9). Its two real-time 3D scenes use three.js in one lazily loaded island with GSAP ScrollTrigger on native scroll; scene geometry is generated at build time from a real evidence export of the sample application, with build-time stills as the reduced-motion and no-WebGL path (LAND-003, LAND-005, LAND-006).
- **CLI** (`apps/cli`): Node, `commander`, uses `adapters-node`; remote mode via API tokens (CLI-003).
- **MCP** (`apps/mcp`): `@modelcontextprotocol/sdk`, stdio transport (local engine or remote API) (MCP-001..004).
- **GitHub Action** (`apps/github-action`): `pull_request` trigger only (never `pull_request_target` with checkout), forwards an event notification to the deployment or runs CLI local mode against deployed URLs; never builds PR code (DEPLOYOPS-004).

### D11. Repository layout (revised from the product brief)
Kept the brief's shape but merged packages whose boundary would be artificial:
```
apps/      worker, web, landing, cli, mcp, github-action, perf-runner, sample-app
packages/  schemas, core (lifecycle, approval, budget, classification gate, pipeline),
           github, deployments, intent (route-analyzer + impact), scenarios, browser,
           analysis-visual, analysis-dom (dom + accessibility), analysis-perf,
           analysis-runtime, ai, auth-profiles, testgen, reporting, storage, security,
           telemetry, adapters-cloudflare, adapters-node
formal/    approval, execution, budget, isolation, classification (each: .tla, MC.cfg, README)
verification/ traceability, acceptance, contracts, model-based, adversarial, mutations, conformance
openspec/ docs/ examples/ fixtures/
```
Changes vs brief: `preview-discovery`→`deployments`; `route-analyzer`+intent→`intent`; `dom-diff`+`accessibility`→`analysis-dom`; added `adapters-*`, `perf-runner`, `sample-app` (under apps so it deploys like a customer app).

### D12. Toolchain
Node 26 LTS "Lithium" (confirmed Active LTS on 2026-11-30 from nodejs.org/dist/index.json), pnpm 10 workspaces, Turborepo, TypeScript 6 strict (TypeScript 7 is not yet supported by typescript-eslint), source-first packages (`exports` point at `src/index.ts`; applications bundle), ESLint `no-restricted-imports` plus `scripts/check-boundaries.mjs`, Vitest, Playwright Test, fast-check, StrykerJS (vitest runner), TLA+ tools (`tla2tools.jar`, pinned checksum) on Java 21 in CI, zod → JSON Schema export for public schemas.

### D13. Formal verification plan
The initial models exist and pass TLC (pre-implementation gate, task 1.5). They are plain TLA+; PlusCal was considered for `execution` and was not needed. Each also ships a `MC_bug.cfg` that removes its safeguard and must yield a counterexample. Full documentation and results: `formal/README.md`.

| Model | Safety invariants and action properties | Liveness | Bounds | States |
|---|---|---|---|---|
| `approval` | `ExecImpliesApprovedSha`, `ApprovalsOnlyForHead`, `ApproverHadPermission`, `NoExecOnStaleApproval` | `ApprovedEventuallyStarts` | 3 SHAs, 3 users | 65 |
| `execution` | `AtMostOneExecPerTarget`, `CompletedStageNotReRun`, `NoPublishWhenStale`, `AtMostOneLive`, `TerminalIsFinal`, `NoStageAfterCancel` | `RunningEventuallyTerminal` | 3 SHAs, 2 deliveries each, 2 stages, 1 retry | 160,041 |
| `budget` | `WithinBudget`, `NoOpWithoutReservation`, `IdleHoldsNothing` | `ReservationsEventuallySettle` | limit 5, 3 reviews, cost 1–3 | 3,320 |
| `isolation` | `ContextSingleOwner`, `NoSecretAcrossRepoEnv`, `NoCookieOutsideOrigin`, `ContextDestroyedOnEnd` | `RunningEventuallyEnds` | 2 repos × 2 envs × 2 PRs, 2 contexts | 18,688 |
| `classification` | `ConfirmedNeedsCompleteEvidence`, `IntendedNeedsIntentRef`, `MissingEvidenceNotNegative`, `EnvironmentalNeedsCause`, `IncomparableNoPerfVerdict`, `LabelIsFinal` | — | all evidence-fact combinations × all proposals | 1,056 |

`formal/README.md` documents, per model, assumptions (e.g. GitHub delivers each event at least once; DO calls are linearizable), abstraction limits (no real time; SHAs abstract), and any counterexamples found during development with the fix. Conformance: `verification/model-based/<model>/next.ts` transcribes `Next` as a pure function; fast-check `commands` generate event sequences run against both the real implementation (with in-memory adapters, then Miniflare DO for `execution`/`budget`) and the transcription, asserting equal abstract state and invariants after each step (VERIFY-004).

### D14. Traceability and mutation
- Registry: `verification/traceability/requirements.yaml` — exists (task 1.6), generated from spec `ID` lines by `bootstrap_registry.py` (ported to TypeScript in task 3.1) with planned `methods`/`artifacts` per requirement; `status` never stored, always computed by `verify-report` from JUnit XML, TLC output, and Stryker JSON (VERIFY-002).
- Test tagging: test titles contain `[REQ-ID]`; the checker fails on tests tagged with unknown IDs.
- Mutations: Stryker for generic mutation score on `core`, `security`, `classification`, `budget`; plus a **named critical mutation catalogue** (`verification/mutations/*.patch`, ≥8 per VERIFY-005) applied one at a time by a script that expects the suite to fail. Semantic mutants guarantee the brief's examples are covered regardless of Stryker's operator set.

### D15. Threat model (summary; full document: `docs/security/threat-model.md`)
Assets: GitHub App key, model keys, test credentials/storage state, evidence, audit log, budget. Trust boundaries: GitHub → webhook endpoint; orchestrator (trusted) ↔ browser executor (handles untrusted content); engine ↔ model providers; dashboard users ↔ API.
| Threat | Mitigation (requirement) |
|---|---|
| Fork PR triggers execution with secrets | SHA-bound approval, fork policy, no `pull_request_target` (AUTHZ-001..005, DEPLOYOPS-004) |
| Webhook forgery/replay | HMAC signature check, delivery-ID dedupe (LIFE-004) |
| TOCTOU: approve then push | approval keyed to full SHA, invalidation on synchronize, recheck before exec/publish (AUTHZ-003/007) |
| Page script exfiltrates credentials | origin-bound cookies, no credential API in page, isolated contexts (AUTH-006, BROWSER-006) |
| Destructive action in production | method guard fail-closed, denylist (SCEN-003/004, AUTH-005) |
| Prompt injection via PR/page content | data delimiting, deterministic gate, no policy from model (INTENT-004, CLASS-003) |
| Secret leakage to models/logs | allowlisted projection + redaction + secret-scan tests (MODEL-004, AUTH-004) |
| Markdown/mention injection in published comments | escaping (GH-003) |
| Evidence tampering | content hashes, write-once, audit chain (STORE-002/003, AUDIT-003) |
| Cost exhaustion attack via many PRs | approval gate + reservations + limits (BUDGET-002..005) |
| SSRF via deployment URLs | origin allowlist, no model-made URLs (DEPLOY-003/006) |

### D16. Review of the product brief: contradictions and assumptions resolved
1. *"Browser Run primary" vs "CLI outside Cloudflare"* → two providers behind one interface (BROWSER-001).
2. *Lighthouse on Browser Run* → not supported inside Workers; separate Node runner; CDP option gated (PERF-005, D4).
3. *Production ≠ PR base* → production SHA recorded; mismatches cap affected findings at `inconclusive` unless explained (DEPLOY-004).
4. *Production vs preview data differ* → content differences masked/normalized; unexplained data differences classified `environmental_difference` by the gate when the DOM structure matches and only text payload differs.
5. *INP needs interaction* → timespan mode or `not_measured` (PERF-002).
6. *"Production identities read-only"* is a customer property Yomorai cannot verify → enforced additionally by the request guard and required declaration (AUTH-005, SCEN-003).
7. *GitHub permissions minimal* vs *test export PRs* → contents write only in optional manifest variant (GH-004).
8. *Approval re-check* requires a `queued → pending_approval` transition → included in the state machine.
9. *"Do not hardcode model availability"* → model IDs are config; `doctor` verifies (MODEL-002).
10. *"Landing visuals realistic"* vs *"no fake data"* → visuals and 3D scene data captured from real sample-app reviews (LAND-003).
11. *"Maintainer approval is required"* → no auto-authorization exists for any author; an earlier draft's trust-policy exception was removed (AUTHZ-001).
12. *"Form submission failures"* vs *"never perform destructive operations against production"* → state-changing steps stop before the request in production and continue in preview only (SCEN-008).
13. *"Treat browser content as untrusted"* covers model input too, not only credentials → MODEL-006, BROWSER-008.
14. *§22 ordering* → threat model, initial TLA+ models, registry, milestones and design specifications are produced before any product code (task group 1, VERIFY-008).
15. *"Maintainer"* has no `maintain` role on user-owned repositories → explicit defaults per repository type (AUTHZ-004).

### D19. Observability and tracing
Structured logs and metrics are always on and stay inside the deployment (LIFE-011). Trace export is opt-in (LIFE-012): `packages/telemetry` builds one trace per review and exports spans as OTLP/HTTP JSON using plain `fetch`, so the same code runs in Workers and Node with no SDK. Attribute names follow the Langfuse mapping (`langfuse.observation.type`, `…input`, `…output`, `…usage_details`, `langfuse.session.id`), so a Langfuse project renders a review as an agent trace: root `agent` observation → `stage:<name>` spans → `tool` observations for browser executions and Lighthouse runs, `guardrail` observations for gate decisions, `generation` observations for model calls with model, token usage and cost. The session is `owner/repo#pr`, grouping every review of one pull request. Because stages run in separate durable invocations, the root span ID is derived from the trace ID, so each stage attaches to the same root without shared memory. Configuration is by secrets: `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL`, or a generic `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` with headers. Everything exported is redacted first and prompt/response bodies are included only when the model I/O retention policy is `full`. This is a customer-configured destination and therefore consistent with DEPLOYOPS-001; it is listed among allowed egress.

### D20. The engine package and the local host
The pipeline lives in `packages/engine`, not in `packages/core`: `core` holds the protocols (coordinator, ledger, stage runner, classification gate, ports) and may depend only on `schemas`, `security` and `telemetry`, while the pipeline has to call every analysis, the browser layer and the model adapters. `engine.runReview(deps, input)` is the single entry point for every host. `packages/adapters-node` provides `createLocalEngine`, a complete host in one process (SQLite, local evidence folder, local Chromium, in-process coordinator and ledger) used by the CLI, by the MCP server in local mode and by the end-to-end tests; the Worker builds the same `EngineDeps` from Cloudflare bindings. Stage results are small JSON values; observations, findings and evidence are stored through the ports. Repeated observations are collapsed before classification (the same element seen from several scenarios; many elements with one identical change) so that one change yields one finding.

### D17. Data model
Identifiers are ULIDs unless stated. All tables carry `created_at`; mutable tables carry `updated_at`. One migration set serves D1 and SQLite (D7).

| Table | Key columns | Notes |
|---|---|---|
| `installations` | `id`, `github_installation_id` (unique), `account_login` | one per GitHub App installation |
| `repositories` | `id`, `installation_id`, `owner`, `name` (unique pair), `is_org`, `active_config_version` | |
| `repo_config_versions` | `id`, `repo_id`, `version`, `config_json`, `author` | immutable; a review records the version it used (reproducibility) |
| `environments` | `id`, `repo_id`, `kind` (production\|preview), `origin_allowlist_json`, `seed_sets_json` | |
| `auth_profiles` | `id`, `repo_id`, `environment_id`, `mode`, `origins_json`, `read_only`, `encrypted_blob`, `key_version` | blob is AES-256-GCM, AAD = repo\|env\|profile |
| `deliveries` | `delivery_id` (PK), `repo_id`, `event`, `received_at`, `outcome` | dedupe (LIFE-004) |
| `reviews` | `id`, `repo_id`, `pr_number`, `base_sha`, `head_sha`, `state`, `trigger`, `config_version`, `trace_id`, `superseded_by` | unique (`repo_id`,`pr_number`,`head_sha`) |
| `approvals` | `id`, `review_id`, `head_sha`, `approver`, `permission`, `channel`, `revoked_at` | full 40-char SHA |
| `review_stages` | `review_id`, `stage`, `attempt` (PK triple), `status`, `started_at`, `ended_at`, `error_code` | |
| `deployments` | `id`, `review_id`, `environment`, `url`, `provider`, `provider_deployment_id`, `sha`, `ready_at` | `sha` nullable for production (`unknown`) |
| `intent_records` | `review_id` (PK), `record_json`, `model_id`, `prompt_version` | |
| `scenarios` | `id`, `review_id`, `route`, `viewport`, `auth_profile_id`, `sources_json`, `definition_json`, `status` | |
| `executions` | `id`, `review_id`, `scenario_id`, `environment`, `pass` (1\|2), `provider`, `browser_version`, `status`, `started_at`, `ended_at` | `pass` 2 = production self-variance capture |
| `evidence` | `id`, `review_id`, `execution_id`, `kind`, `checkpoint`, `attempt`, `sha256`, `bytes`, `metadata_json`, `expires_at` | write-once; blob at `evidence/sha256/<hash>` |
| `findings` | `id`, `review_id`, `category`, `classification`, `severity`, `confidence`, `route`, `component`, `intent_ref`, `completeness`, `observation_json`, `assessment_json`, `gate_json` | `gate_json` records proposal, outcome and rule |
| `finding_evidence` | `finding_id`, `evidence_id`, `side` (production\|preview) | |
| `test_candidates` | `id`, `review_id`, `scenario_id`, `name`, `code`, `self_check`, `state`, `decided_by` | |
| `usage_events` | `id`, `review_id`, `meter`, `quantity`, `unit_price`, `price_table_date`, `cost` | |
| `budgets` | `id`, `scope_kind`, `scope_id`, `period`, `limit`, `committed` | |
| `budget_reservations` | `id`, `budget_id`, `review_id`, `operation`, `amount`, `settled_amount`, `state` | |
| `audit_log` | `seq` (PK), `ts`, `actor`, `action`, `target_json`, `outcome`, `reason`, `prev_hash`, `hash` | append-only chain |
| `api_tokens` | `id`, `repo_id`, `name`, `token_hash`, `scopes`, `last_used_at`, `revoked_at` | |
| `schema_version` | `version`, `applied_at` | |

Live review state, approvals and the ledger are held authoritatively in the per-repository Agent (Durable Object storage) and written through to these tables, so the database is always a consistent read model for the dashboard and for export.

### D18. Milestones and acceptance criteria
Each milestone is a coherent increment; its acceptance criteria are checked in CI and recorded in the verification report. A milestone is not done while any of its critical requirements is below `verified`.

| Milestone | Task groups | Acceptance criteria |
|---|---|---|
| **M0 Gate** | 1 | Specs validate strictly; threat model, initial TLA+ models (TLC green), registry, milestones and both design specifications exist; user approval recorded (VERIFY-008) |
| **M1 Foundation** | 2–5 | Monorepo builds; boundary rule rejects a Cloudflare import in core; traceability checker and report run in CI; TLC is a CI gate; schemas round-trip fixtures; sample application and all ten fixture variants build |
| **M2 Protocols** | 6, 7, 10 | Lifecycle, approval, budget, storage and audit pass their acceptance tests; conformance tests match the `approval`, `execution` and `budget` models over ≥10,000 generated sequences; forged, duplicate and reordered deliveries are handled |
| **M3 Evidence** | 8, 9, 11, 12 | Both browser providers run the same scenario fixtures; production guard passes its adversarial suite; isolation conformance passes; deployments discovered for every provider fixture; intent and scenarios produced for the sample application; no secret reaches a prompt in adversarial tests |
| **M4 Judgement** | 13–16 | Every fixture variant yields its expected findings and classifications (golden evaluation); classification conformance passes; test candidates compile and pass against preview; authenticated and human-assisted flows work on the sample application |
| **M5 Hosts** | 17–20 | Full pipeline runs under Miniflare on recorded fixtures; check and comment published for the right SHA and never for a stale one; CLI, MCP and GitHub Action complete a review; CLI/Worker parity holds |
| **M6 Surfaces** | 21–23 | Dashboard shows a real review end to end and passes its design checklist and accessibility audit; landing site passes its acceptance checklist, budgets and both motion modes; documentation quick start runs in CI |
| **M7 Release** | 24, 25 | All critical mutations killed; verification report generated; clean-account deployment exercised end to end on a sample-application PR; every Definition-of-Done item maps to verified requirements or a stated limitation |

## Risks / Trade-offs

- [Browser Run Playwright API gaps (CDP domains, routeWebSocket)] → adapter conformance suite runs the same scenario fixtures on local and Browser Run; any gap documented and handled by provider capability flags (e.g. fall back to blocking all WebSockets in production).
- [Workers CPU/memory limits for pixel diff of tall pages] → tiling, height cap, diff in a separate Workflow step; option to offload diff to perf-runner container.
- [Lighthouse variance on shared infra] → interleaving, medians, spread-aware threshold; never verdict on incomparable data.
- [Model output quality / drift] → models only describe/propose; deterministic gate decides; golden-fixture evaluation suite with expected classifications runs in CI with recorded responses, and nightly against live models.
- [DO single-writer becomes a bottleneck for very active repos] → per-repo sharding is natural; reviews' heavy work runs in Workflows, DO only does short transactions.
- [TLA+ models drift from code] → transcription-based conformance tests fail when either side changes; model and code changes must land together (traceability check links them).
- [Customer setup complexity] → `yomorai init` automates GitHub App manifest flow and `wrangler` provisioning; `doctor` diagnoses.
- [Mutation testing runtime] → Stryker restricted to critical modules. It runs nightly, incrementally, keeping its state in the Actions cache; a release runs it incrementally from that state, so the score is always that of the released commit while only mutants affected since the last nightly run again.

## Migration Plan

Greenfield; no migration. Deployment: `pnpm yomorai init` → GitHub App created from manifest → `wrangler` provisions D1/R2/Workflows/DO/Containers/Browser Run/AI bindings → migrations applied → secrets set → deploy → `doctor`. Rollback: redeploy previous Worker version (`wrangler rollback`); migrations are forward-only and additive within v0.0.x so a previous Worker can run against a newer schema only if `schema_version` compatibility range permits; otherwise the Worker refuses to serve (DEPLOYOPS-005).

## Open Questions

- Exact Workers AI image-input payload for Gemma 4 (verify in task 8.1; affects adapter code only).
- Whether Lighthouse over the Browser Run CDP endpoint yields metrics comparable to the container runner (task 9.4 decides if the option is exposed; default unaffected).
- Current DeepSeek model identifiers and pricing at implementation time (configuration and price table only).
