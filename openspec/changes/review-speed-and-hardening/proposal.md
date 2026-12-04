# Proposal: Review speed and hardening

## Why

Two kinds of problem showed up after v0.0.1 shipped (`yomorai-v0-0-1`).

**The classification gate can be talked out of a failing check.** This is a correctness problem:
- A model that agrees that a deterministic failure is a regression, but states a low confidence, has that confidence adopted. CLASS-005 then lowers `high` to `medium`, below the default `failOn`.
- A model-authored intent item that names no route and no category matches every observation. Citing it turns a new runtime error into an `intended_change` at severity `info`.

Both defeat the gate's own promise that a model can never lower a severity or launder a regression.

**Reviews are slow.** A typical pull request (3 routes × 2 viewports) takes about 140 s locally without models, and an estimated 200 s with live models:
- Every stage and every browser execution runs one after another.
- 50–64% of browser time is fixed quiet-window waiting.
- The Cloudflare path runs the whole engine in a single Workflow step, which limits parallelism, durability and CPU headroom.

Further gaps:
- Model I/O guardrails do not cover screenshots, truncation, refusals or MCP output.
- There is no live-model evaluation.
- Nothing is remembered between reviews.
- CI wall time is about 20 minutes.

## What Changes

In priority order:

1. **Gate correctness** (critical, implemented first):
   - The confidence of a deterministic outcome is the gate's, never the model's. CLASS-005 lowers it only on evidence completeness.
   - Every intent item records its source and a verbatim supporting quote from the pull request, and the gate checks that the quote is there.
   - An item naming neither a route nor a category justifies nothing.
   - A deterministic failure can be `intended_change` only through an item naming its category and its route.
   - An item justifies only a difference it covers: the element is within its components, and the author's words state the changed property class of a style or accessibility difference.
   - The formal classification model, the conformance tests and the documentation are extended to cover all of this.
2. **Speed (local and Cloudflare):**
   - A bounded pool of isolated executions, with production and preview running concurrently.
   - Bounded parallel model calls.
   - Event-driven readiness.
   - Streaming comparison per scenario, with cheaper PNG handling.
   - Diff-scoped scenario planning.
   - A production-baseline cache with exact invalidation.
   - Performance measurement off the critical path.
   - A lighter second production pass.
   - An **opt-in, default-off** pre-capture of the production baseline when the default branch deploys. This is an execution before pull-request approval, and is stated as such.
3. **Durable Workflow and Browser Run robustness:**
   - One Workflow step per stage and per scenario batch, with parallel fan-out.
   - `step.sleep` and `waitForEvent` instead of in-step waiting.
   - Steps of 30 minutes or less.
   - A per-repository browser limit held by the repository's Durable Object.
   - Warm, reconnectable browser sessions, each execution still in a fresh context.
   - Backoff on launch-rate limits, and no caching of failed browsers.
   - Pixel comparison that fits Worker CPU limits.
   - Gateway response caching for identical model requests.
   - Smart Placement.
4. **Model I/O hardening:**
   - Masked regions are redacted from screenshots before vision calls.
   - Refusals and truncation are handled.
   - The repair retry includes the previous reply.
   - A recorded fallback model.
   - Model calls are skipped when the gate decides the outcome deterministically.
   - MCP returns page-derived text delimited as data.
5. **Evaluations:**
   - A replay set from real captures.
   - An adversarial set that must leave gate outcomes 100% unchanged.
   - Per-class precision and recall after the gate, intent coverage, and citation and schema validity.
   - A calibrated judge from a different model family.
   - Nightly thresholds and trace score export.
   - Live-model runs only when keys are present, with the provider pluggable.
6. **Memory:** per-repository learned noise masks and accepted-difference baselines. They are created only by a maintainer action, audited, and they expire.
7. **Per-call model profiles:**
   - Every model call site gets an explicit profile: model, reasoning effort or thinking budget, output limit, temperature, timeout, retries and structured-output mode.
   - Defaults favour speed: the lowest effort that passes the evaluations, and output limits sized to about 1.5 × the measured p95.
   - Default Workers AI models per plan, each checked against its documentation and confirmed by an evaluation bake-off.
   - The judge's model family must differ from the classifier's. Judging a same-family describer's output is advisory only.
8. **Spend ledger with model visibility:**
   - Every model call and every other metered operation gets an append-only, audited entry, priced in integer micro-dollars from a dated, versioned price table.
   - Settlement equals the sum of the entries.
   - Spend is shown per review, repository and installation in the API, dashboard, CLI, MCP and an optional comment footer, and cost is exported on traces.
   - Every surface states that the amounts are estimates and that the provider's billing is authoritative.
9. **CI speed:**
   - End-to-end tests split across parallel jobs.
   - More than one Playwright worker where tests are independent.
   - Cached builds and browsers.

10. **Round 3 (approved by the owner after the Cloudflare measurement of 2026-12-01):**
   - `mobile-390` at device pixel ratio 2 instead of 3 (BROWSER-002 changed, BROWSER-014), configurable per profile.
   - The verdict no longer waits for visual descriptions: the classifier never sees them, the check run is concluded as soon as classification is done, and the comment is edited once to add them (VISUAL-008, LIFE-015, GH-005).
   - Opt-in: interaction scenarios only on routes the pull request changes, with a conservative mapping; full coverage stays the default (SCEN-011). Wide fan-out of browser work under the launch rate instead (BROWSER-016).
   - Screenshots and DOM snapshots are streamed to the evidence store as they are captured (BROWSER-015).

No existing requirement is weakened. Requirements are only added. The gate now rejects some intent references it used to accept, which fails closed: those findings become `unintended_change` or `confirmed_regression` instead of `intended_change`.

**BREAKING (stored data, compatible):** intent items gain `source` and `quote`. Records stored before this change parse with `source: model` and `quote: null`, and those items can no longer justify a change. The intent prompt version becomes `intent-v2`.

## Capabilities

### New Capabilities

None. Every requirement extends a capability defined by `yomorai-v0-0-1`. That change is not yet archived, so its capabilities are not under `openspec/specs/`. The deltas below therefore add requirements only, with new IDs.

### Modified Capabilities

- `finding-classification`: deterministic confidence for deterministic outcomes (CLASS-012); scoped, grounded intent references (CLASS-013) that cover the difference they justify (CLASS-023); repository memory created by maintainers (CLASS-014).
- `intent-analysis`: intent item provenance and verbatim quote (INTENT-007).
- `browser-execution`: execution pool (BROWSER-009), event-driven readiness (BROWSER-010), browser session resilience (BROWSER-011), per-repository browser limit (BROWSER-012), lighter second production pass (BROWSER-013).
- `scenario-planning`: diff-scoped planning (SCEN-010).
- `visual-analysis`: streaming comparison within CPU limits (VISUAL-006).
- `evidence-storage`: production-baseline cache (STORE-006).
- `review-authorization`: opt-in baseline pre-capture (AUTHZ-008).
- `performance-analysis`: measurement off the critical path (PERF-006).
- `review-lifecycle`: Workflow step granularity (LIFE-013), non-retryable permanent errors and deterministic operation keys (LIFE-014).
- `model-adapters`: parallel calls (MODEL-007), screenshot redaction (MODEL-008), refusal and truncation (MODEL-009), repair with the previous reply (MODEL-010), recorded fallback (MODEL-011), skipping gate-fixed calls (MODEL-012), gateway response caching (MODEL-013), per-call profiles (MODEL-014), default models per plan (MODEL-015).
- `usage-budget`: spend ledger (BUDGET-006), dated price table (BUDGET-007), spend visibility (BUDGET-008), cost on traces (BUDGET-009).
- `mcp-server`: page-derived text as data (MCP-005).
- `self-hosted-deployment`: placement and CPU limits (DEPLOYOPS-006).
- `verification-assurance`: latency targets (VERIFY-009), adversarial evaluation (VERIFY-010), replay evaluation and metrics (VERIFY-011), calibrated judge (VERIFY-012), score export (VERIFY-013), CI parallelism and caching (VERIFY-014), model bake-off (VERIFY-015).

## Impact

- **Code:**
  - Packages: `packages/core` (gate), `packages/schemas` (intent item, configuration), `packages/intent`, `packages/ai`, `packages/engine` (pipeline scheduling, stage boundaries), `packages/browser`, `packages/analysis-visual`, `packages/scenarios`, `packages/storage`, `packages/adapters-cloudflare`.
  - Apps: `apps/worker` (Workflow and RepoAgent), `apps/mcp`.
  - CI: `.github/workflows/`.
- **Formal models:**
  - `formal/classification` is extended now.
  - `formal/isolation` and `formal/budget` get their bounds raised for concurrency.
  - A cache-validity check is planned with the baseline cache.
- **Verification:**
  - New adversarial, conformance and mutation entries.
  - A new `verification/evals/` suite.
  - The registry gains 38 requirements, 11 of them critical. The release gate stays blocked until the critical ones outside group 1 are verified.
- **Dependencies:** none added by group 1. Later groups prefer platform features (Workflows, Durable Objects, AI Gateway, Browser Run session APIs) and WebAssembly builds of existing algorithms. Any new dependency is decided in its own task.
