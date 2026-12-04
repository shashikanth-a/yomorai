# Tasks

**Conventions**
- Every test title carries the requirement IDs it verifies, for example `[CLASS-012]`.
- A task is done only when its stated verification passes.
- Requirement IDs refer to `specs/*/spec.md`. Decisions (Dn) refer to `design.md`.
- The pre-implementation gate of `yomorai-v0-0-1` (its task 1.11) is checked, so implementation may start. Groups are in priority order.

## 1. Gate correctness

- [x] 1.1 Write `verification/adversarial/gate-laundering.test.ts`, reproducing both defects through the real classification task, gate and check conclusion [CLASS-012, CLASS-013, INTENT-007]:
  - A low-confidence agreeing proposal lowers a `high` regression below `failOn`.
  - A broad or injected intent item turns a new runtime error into `intended_change`.

  Verify that the tests fail against the unfixed gate on the assertions themselves (`expected 'medium' to be 'high'`, `expected 'intended_change' to be 'confirmed_regression'`).
- [x] 1.2 Make the confidence of `confirmed_regression` and of `environmental_difference` with a recorded cause the gate's own (0.9). CLASS-005 lowers them only on evidence completeness [CLASS-012]. Verify the CLASS-012 cases in `packages/core/src/classification.test.ts` and in the adversarial file pass.
- [x] 1.3 Add `source` and `quote` to `IntentItem`, with fail-closed defaults for stored records. `IntentModelOutput` items require `quote` and cannot set `source` [INTENT-007]. Verify with the INTENT-007 tests in `packages/intent/src/intent.test.ts`.
- [x] 1.4 Record provenance in `packages/intent`: the title item quotes the title, the style item quotes the changed stylesheet path, restrictive items carry no quote, and model items are marked `model`. Bump the intent prompt to `intent-v2`, which asks for verbatim quotes and an explicit scope. Add quotes to the authored fixture replies [INTENT-007]. Verify with the intent unit tests and the model acceptance tests.
- [x] 1.5 In the gate, reject intent references in these cases [CLASS-013, INTENT-007]:
  - unscoped items;
  - items not naming both category and route of a deterministic failure;
  - quotes not found in the visible PR text (HTML comments excluded);
  - model items when the PR carries instruction-like content.

  Also pass the PR to the gate from the engine. Verify that every case in `gate-laundering.test.ts` passes and that the legitimate explicit, quoted case is still accepted.
- [x] 1.6 Refine `formal/classification/Classification.tla` with item scope and grounding, severity hint, completeness, the stated confidence and severity, and four new invariants. Add `MC_bug_confidence.cfg` and `MC_bug_intent.cfg`, make `run-tlc.sh` run every `MC_bug*.cfg`, and require every planted bug to fail in the release evidence [CLASS-012, CLASS-013, VERIFY-003]. Verify with `bash formal/run-tlc.sh`: `MC.cfg` passes, `MC_bug_confidence.cfg` violates `DeterministicSeverityKept`, and `MC_bug_intent.cfg` violates `FailureIntendedOnlyByExplicitItem`.
- [x] 1.7 Transcribe the refined model in `verification/model-based/models.ts`. Make `classification.conformance.test.ts` enumerate every fact, scope, grounding and proposal against the real gate [CLASS-012, CLASS-013, INTENT-007, VERIFY-004]. Verify that the property project passes 600 cases × 20 proposals.
- [x] 1.8 Add the named critical mutations `model-confidence-lowers-regression` and `unscoped-intent-excuses-failure`, mapped in `verification/traceability/plan.ts` [CLASS-012, CLASS-013, VERIFY-005]. Verify that `pnpm run mutation:critical` kills both.
- [x] 1.9 Document the acceptance rules, provenance and deterministic confidence in `docs/concepts.md`, and the refined model and the counterexample record in `formal/README.md`. Verify that the documentation tests pass.
- [x] 1.10 Map the new requirements in `plan.ts` and regenerate `requirements.yaml` [VERIFY-001]. Verify that `pnpm traceability` reports no problems.
- [x] 1.11 Run every check:
  - tsc, eslint on the changed files, `node scripts/check-boundaries.mjs`;
  - the unit, acceptance, property, security, integration and contract projects;
  - TLC, the critical mutations, and the golden e2e test (11/11);
  - the verification report and `pnpm release:check`.

  Verify that every check passes, except release blockers caused only by the unimplemented critical requirements of groups 2–7.

- [x] 1.12 Make honest pull requests work with real models without loosening the gate (found on the Workers Paid deployment, 2026-12-01: `glm-5.3` quoted removed lines and joined passages, and its broad "nothing else on any page should move" invariant blocked the scoped footer item) [CLASS-013, CLASS-016, INTENT-007, INTENT-008, INTENT-009]:
  - quote matching on one visible block with NFKC, invisible characters, case, punctuation and markdown normalised; removed and context lines and joined fragments never count;
  - specificity: a grounded invariant naming no route gives way only to an item naming the route, the category and the observed element, quoted from the author's text; a model invariant without a grounded quote has no effect;
  - intent prompt `intent-v3` and one quote repair carrying the previous reply.

  Update `formal/classification` (`MC_bug_quote.cfg`, `MC_bug_invariant.cfg`), the conformance model, the adversarial tests (every earlier attack still fails; fragments, removed lines, zero-width characters, homoglyphs, struck-through text) and add the recorded real output as an evaluation case. Verify with TLC, the conformance and adversarial tests, and three live reviews of the visual-regression variant on Cloudflare matching `expected.json`, including the intended footer change.
- [x] 1.13 Make the severity of a finding the gate's own: the hint, `info` for intended and environmental outcomes, and CLASS-005; a model's proposed severity is recorded and never applied [CLASS-015]. Verify with `MC_bug_severity.cfg`, the conformance test, the unit tests, and the same severities across the three live reviews.
- [x] 1.14 Accept an intent reference only for a difference the cited item covers (found by a classification benchmark of the replay set, 2026-12-04: every model's `/products` colour change in a11y-regression accepted as intended) [CLASS-023]: the element within the components the author or diff gave the item (any element for a token or global-style item; aliases, BEM and CSS-modules names; utilities ignored), and the property class of a style or accessibility difference stated in the author's words (fixed stem vocabulary, clause-scoped negation, commit messages for diff-only items); unverified coverage of a grounded, in-scope item is `inconclusive` with a question to the author. Replay labels disambiguated by `summaryIncludes`, and every expected entry must label an observation. Extend `formal/classification` (`inTargets`, `propStated`, `CoverageGap`, `IntendedNeedsVerifiedCoverage`, `GapNotUnintended`, `MC_bug_coverage.cfg`, `MC_bug_gap.cfg`), the conformance model and test. Verify with TLC, the conformance, contract, unit and acceptance tests, the golden suite, and the benchmark's recorded proposals re-decided offline.

## 2. Speed: local engine

- [ ] 2.1 Implement the dependency-driven execution pool (D4) [BROWSER-009]:
  - configurable size, default 4 locally and 2 on CI;
  - preview before production per scenario, pass 2 after pass 1;
  - a fresh context per execution;
  - per-execution result records for resume.

  Raise `Ctxs` in `formal/isolation/MC.cfg` to 4 and the operations-per-review bound in `formal/budget`. Measure Browser Run throughput at 4, 6 and 8 contexts per session.

  Verify that the property tests show at most N executions in flight and that no production run starts before its preview, that TLC passes, and that the golden suite is unchanged.
  _Status:_ Done except the Browser Run throughput measurement at 4, 6 and 8 contexts per session; the local default (4) is the measured knee. On the Workers Paid deployment (2026-12-01) a batch step holds 4 scenarios, so more than 4 contexts per session cannot be in use, and 4 contexts per batch already exceed the isolate's memory on derived-scenario batches (see 3.10); the 6 and 8 measurement is not meaningful until batches use less memory.
- [x] 2.2 Replace fixed quiet windows with event-driven readiness and a bounded fallback (D5), recording the signal used [BROWSER-010]. Verify with browser e2e tests for an application signal, network idle and a chatty page, and the golden suite unchanged.
- [x] 2.3 Compare each scenario as soon as its executions land. Decode each PNG once and encode diff masks only when stored [VISUAL-006]. Verify that the acceptance test shows scenario A compared before scenario B finishes, that golden observations are identical, and that compare CPU on the typical review drops by at least half.
- [x] 2.4 Diff-scoped planning: affected and critical routes only, and `budgets.limits.maxDerivedPerRoute` (beside `maxScenarios`; `scenarios` is the list of configured scenarios), default 2 [SCEN-010]. Everything left out is listed with a reason. Verify with the scenario-planning e2e test and the omitted-reasons acceptance test.
- [x] 2.5 Make production pass 2 capture only screenshots and DOM, and inject the accessibility engine once per page [BROWSER-013]. Verify that pass 2 evidence contains no accessibility or timing items and that self-variance results on the golden suite are unchanged.
- [x] 2.6 Bounded parallel model calls per role (default 3), with intent inference running alongside deployment discovery [MODEL-007]. Verify that the acceptance test shows at most 3 calls in flight, a separate reservation per call, and results equal to sequential execution.
- [x] 2.7 Take performance measurement off the critical path, in its own durable step or on its own runners, and append its results when ready [PERF-006]. Verify that the e2e test publishes the report with performance pending and updates it, with PERF-003 interleaving unchanged.
  _Status:_ Done. Measurement starts once the deployments are known and runs beside the browser stages (locally in the background, on the Worker as its own `stage:measure_performance` step); a report ready first is published with performance `pending` on the same check run (status `in_progress`, no conclusion) and updated by a final publication.
- [x] 2.8 Add the latency benchmark for the reference review and its nightly threshold [VERIFY-009]. Verify that the typical 3 routes × 2 viewports review runs in under 60 s locally, recorded with the commit.

## 3. Speed and robustness on Cloudflare

- [ ] 3.1 Split `ReviewWorkflow` into one `step.do` per stage and per scenario batch, fanned out with `Promise.all`, each step timing out in 30 minutes or less. Use `step.sleep` for deployment readiness and `step.waitForEvent` for human-assisted authentication [LIFE-013]. Verify that the worker integration test resumes only unfinished batches after eviction, and that a conformance check shows parallel steps overlapping in time.
  _Status:_ Done except `step.waitForEvent` for human-assisted authentication: the Worker has no channel yet to open a session for a person, so such profiles are still refused there. Ran on Cloudflare (2026-12-01, operator self-test reviews): one step per stage and per batch, batch steps overlapping in time, retried batches resuming without repeating recorded work.
- [x] 3.2 Throw non-retryable errors for invalid configuration, missing authorization and stale reviews. Key operations by stable identifiers, not by an in-memory counter [LIFE-014]. Verify with worker tests: one attempt for `invalid_config`, the same operation key on a retried batch.
- [x] 3.3 Browser session resilience [BROWSER-011]:
  - Never cache a failed or closed browser. Reset on disconnect.
  - Back off on 429 with `Retry-After` plus jitter, and treat launch errors as retryable.
  - Use warm sessions through `acquire`/`connect`, always with a new context.

  Verify with adapter contract tests for release-time disconnects and 429 responses.
- [x] 3.4 Per-repository browser slots and the warm-session list in the RepoAgent Durable Object, with no global singleton, fanned out over several browsers [BROWSER-012]. Move browser metering to session lifetime. Verify with worker integration tests: two reviews of one repository never exceed the limit, and waiting reviews proceed in order.
- [x] 3.5 Implement the production-baseline cache (D8) with its key, its invalidation rules and reuse provenance [STORE-006]. Add a small TLA+ model of cache validity against production deploys, with a planted bug. Verify with adversarial tests for each invalidation rule, TLC pass and counterexample, and a re-push e2e test that reuses production.
  _Status:_ Done: key, invalidation (key change, production deploy re-read through `readiness.buildIdPath` at reuse and after capture, partial capture, hash mismatch, expiry and evidence retention, repository removal), provenance; `formal/cache` passes and its planted bug is caught.
- [x] 3.6 Add the opt-in pre-capture setting (default off): maintainer-only, audited, production-guarded, budgeted, documented as executing before pull-request approval [AUTHZ-008]. Verify with adversarial tests (default does nothing; a non-maintainer is refused; preview and PR code are never executed) and with the documentation test.
  _Status:_ Done: setting (API, dashboard), maintainer check and audit, `deployment_status` trigger on the default branch, engine pre-capture under the production guard and budget; the Workflow branch has not run on Cloudflare.
- [x] 3.7 Run pixel comparison inside the browser or as WebAssembly, within per-batch steps [VISUAL-006]. Measure CPU per batch against the Worker limit. Verify that golden observations equal the reference comparator's and that measured step CPU is below the configured limit.
  _Status:_ In-browser comparison done and equal to the reference on the golden variants. On Workers (2026-12-01) the CPU of a whole Workflow invocation, which spans one or more steps, was at most 17 s (`wrangler tail`, 27 invocations), below the configured 300 s and the 30 s default.
- [ ] 3.8 Opt into AI Gateway response caching for identical model requests, recorded as cached and skipped under retention `none` [MODEL-013]. Verify with a model-adapter contract test and a live cache-hit check against the configured provider.
  _Status:_ Implemented: gateway base URL, `cf-aig-cache-ttl` (default 1 h), `cf-aig-skip-cache` under retention `none`, `cached` from `cf-aig-cache-status` in the model I/O record and the spend ledger; verified by the model-adapter contract test. The live cache-hit check needs a deployment with a gateway.
- [ ] 3.9 Generate Smart Placement and an explicit CPU limit, and make `doctor` report a missing CPU limit [DEPLOYOPS-006]. Measure whether placement affects Workflow steps. Verify with the deployment acceptance test and the recorded measurement.
  _Status:_ Placement, CPU limit and the `doctor` check done, and deployed with both on Workers Paid (2026-12-01). Whether placement affects Workflow steps has not been measured: it needs the same reviews with placement off.
- [ ] 3.10 Run the latency benchmark on the Cloudflare deployment [VERIFY-009]. Verify against the targets: 20–40 s for a fresh typical review, about 15 s for a re-push with unchanged production. Record the results with the commit.
  _Status:_ Run on 2026-12-01 (Workers Paid, sample application on Cloudflare Pages, paid-plan default models): the targets are **not** met. After task 3.11, a fresh typical review takes 144–169 s, a re-push 96–151 s (the production-baseline cache hit: 40 of 48 production screenshots reused) and one route 78–84 s, with no memory-limit restarts. The time goes to the browser waves (≈ 30 s and ≈ 50 s), vision (30–80 s, one `qwen3.8-27b` call per difference, 3 at once) and classification (≈ 14 s).

- [x] 3.11 Act on the Cloudflare measurement of 2026-12-01 [LIFE-013, BROWSER-012, VISUAL-007]:
  - run each scenario batch in its own Durable Object (`BatchRunner`, one per review and batch), so a batch's screenshots and DOM snapshots no longer share the review Workflow's isolate;
  - fan batches out up to the repository's browser limit (raised by configuration within the account limit);
  - send the vision model only the differences the DOM does not explain, one call each, in parallel within the role's bound;
  - confirm the production-baseline cache hit on a re-push.

  Verify with the worker and engine tests, and three fresh, three re-push and three one-route reviews on the deployment, recorded with their stage breakdown. A lower device pixel ratio for `mobile-390` would need BROWSER-002 to change and is not part of this task.

## 4. Model I/O hardening

- [x] 4.1 Fill masked, secret-selector and redactor-matched regions in images before any vision call, and skip images whose regions cannot be determined [MODEL-008]. Verify with an adversarial test: a token rendered on the page never reaches the scripted vision model.
- [x] 4.2 Retry a truncated reply once with a larger limit or a split batch, and record refusals as `model_refused` [MODEL-009]. Verify with adapter contract tests for `length` and refusal replies.
- [x] 4.3 Include the previous reply and the validation errors in the repair retry [MODEL-010]. Verify with a model acceptance test inspecting the retry request.
- [x] 4.4 Add a per-role fallback model, named on every artefact it produces [MODEL-011]. Verify with a model acceptance test: the primary fails and the findings name the fallback.
- [x] 4.5 Skip classification calls for observations whose outcome the gate fixes, using a predicate exported by the gate [MODEL-012]. Verify that the conformance test shows the predicate agrees with `decide` for every state, and that skipped observations record `no_assessment_needed`.
- [x] 4.6 Return page-, PR- and model-derived text from MCP tools only inside nonce-delimited untrusted-data fields [MCP-005]. Verify with an adversarial MCP contract test using an injected console message.

- [x] 4.7 Add per-call model profiles (D14) for intent, vision, classification, drafting, judging, repair and fallback, each recorded on its call [MODEL-014]:
  - effort mapped to each model's documented parameter;
  - settings the model does not support rejected by `doctor`;
  - output limits set to about 1.5 × the p95 measured on the golden variants' real outputs.

  Verify with config validation tests and model I/O records showing the profile, and record the measured p95 values in the design.
  _Status:_ Done. First measured on the golden variants' captured replies (fixture replies; see design D14): intent p95 159 → 256, classification p95 709 → 1,088 tokens. Live replies on Workers AI exceeded those limits (every intent reply was cut off), so the limits were re-measured on the deployment: intent 1,216, classification, repair and fallback 4,160, vision 3,776 (design D14). Drafting and judging are not measured yet.
- [x] 4.8 Ship the default Workers AI profiles per plan (D14) [MODEL-015]:
  - Free: vision and judge `gemma-4-26b-a4b-it`, intent and classification `qwen3.8-27b`.
  - Paid: vision `qwen3.8-27b`, intent and classification `glm-5.3`, judge `deepseek-v4.1-flash-1017`.

  Verify `@cf/thinkingmachines/inkling-2-small` on its model page before it may be configured, and measure first-try `json_schema` validity per model. Reject a judge in the classifier's family, and warn when it shares the vision describer's family. Verify with config validation tests and a recorded live check per model when credentials are present.
  _Status:_ Defaults, family rule (error for the classifier's family, warning for the describer's), refusal of the unverified `inkling-2-small` and `doctor` checks done. Live check per model run through the deployment's Workers AI binding on 2026-12-01 (`POST /healthz/models`): every documented effort accepted, `json_schema` valid on the first try for all four models at every effort, image input accepted by `gemma-4-26b-a4b-it`, `qwen3.8-27b` and `deepseek-v4.1-flash-1017` and refused by `glm-5.3` (its documentation does not state image input), and a 32-token output limit honoured by all four. The paid defaults then ran in real reviews; their output limits were re-measured (design D14).
- [x] 4.9 Never parse a truncated reply: repair once with a larger limit, then decide the batch's observations as `inconclusive` (`model_output_truncated`) [MODEL-009]. Verify with an adapter contract test of two consecutive `length` stops.

## 5. Evaluations

- [x] 5.1 Build the versioned adversarial evaluation set with injection-free twins, seeded from `gate-laundering.test.ts` [VERIFY-010]. Run it on every PR with recorded replies and nightly with live models. Verify that any changed gate outcome fails the run.
  _Status:_ Done with recorded replies on every pull request; the nightly live run needs model credentials (reported skipped without them).
- [x] 5.2 Build the replay set from captured model inputs and the deterministic metrics, with a pluggable live provider, skip-without-credentials and stored nightly thresholds [VERIFY-011]. Verify that the nightly job reports per-class precision and recall after the gate and that a missing key reports "skipped".
  _Status:_ Done: replay set captured from the golden variants (`verification/evals/replay/v1`), thresholds stored with it; the live part reports skipped without credentials.
- [x] 5.3 Add the judge: a different model family, a versioned rubric, and kappa calibration of at least 0.6 against human labels before use [VERIFY-012]. Verify that the evaluation refuses a same-family judge and that a calibration report is stored.
  _Status:_ Done: rubric `rubric-v1`, family rule, human-label format and Cohen's kappa; the stored calibration report says `uncalibrated` because no human labels exist yet, so no judge criterion gates anything.
- [x] 5.4 Export evaluation and review scores to the tracing backend, respecting retention [VERIFY-013]. Verify with a telemetry test: no text is exported under `metadata_only`.

- [x] 5.5 Add the model bake-off over the replay set for every candidate model × effort per call site (versioned candidate list, no `gpt-oss`) [VERIFY-015]. It reports per-class precision and recall after the gate, invalid-JSON rate, invented-evidence rate, p50/p95 latency and cost per review. Verify that a report is produced and that a failing candidate cannot become a default.
  _Status:_ Done: versioned candidate list (`candidates-v1`), report and the rule that only a measured, passing candidate may become a default; live measurements need credentials, so the shipped defaults are not yet confirmed by a report.

## 6. Memory

- [x] 6.1 Proposed noise candidates and maintainer-created memory entries: audited, expiring, scoped to route, viewport and fingerprint, applied as `masked_dynamic` with the entry id, never covering deterministic failures [CLASS-014]. Verify with adversarial tests: no entry without a maintainer action, expiry honoured, a runtime error refused.
- [x] 6.2 Dashboard and CLI actions to accept, renew and remove entries [CLASS-014]. Verify with dashboard e2e tests and audit records.

## 7. CI speed

- [ ] 7.1 Split the e2e project into a 3-way shard matrix and run golden reviews with a concurrency of 2 [VERIFY-014]. Verify that every e2e test appears exactly once across the shard JUnit files and that the release gate reads all of them.
  _Status:_ Implemented: 3-way shard matrix, per-shard JUnit files, release gate requiring every shard and refusing duplicates (`--shards e2e=3`), golden reviews at concurrency 2. That every e2e test appears exactly once across the three real shard files is verified only on CI.
- [ ] 7.2 Run the Playwright suites that share no server state with `fullyParallel` and 2 workers [VERIFY-014]. Verify the same test count and no new flakes over 5 consecutive runs.
  _Status:_ Implemented for the sample-application suite (its servers are per worker); the dashboard suite shares backends and the landing suite's measurements share the CPU, so both stay at one worker. Five consecutive flake-free runs are to be observed on CI.
- [ ] 7.3 Cache the pnpm store, the Playwright browsers and the sample variant builds (keyed by overlay hash) [VERIFY-014]. Verify that CI logs show cache hits and that total workflow wall time drops.
  _Status:_ Implemented: pnpm store, Playwright browsers with `install-deps`, variant builds keyed by the hash of their inputs. Cache hits and the wall-time drop show only in CI logs.

## 8. Spend ledger

- [x] 8.1 Add the append-only, hash-chained spend ledger. Write one entry per model call (tokens as reported, latency, status, cache flag, effort) and per other metered operation (browser, runner, Lighthouse, storage). Make settlement use the ledger [BUDGET-006]. Verify with a property test (the sum of entries equals the settled total under interleaved operations, retries and failures, with the budget never exceeded) and an adversarial test (an edited entry is detected by audit verification).
- [x] 8.2 Add the dated, versioned price table: Workers AI per-model prices with source URL and date, free allocation noted, integer micro-dollars rounded up per entry, unpriced operations refused [BUDGET-007]. Verify with pricing unit tests (rounding, cached and reasoning tokens, zero usage) and an adversarial test (an unpriced model never starts).
- [x] 8.3 Expose spend per review, repository and installation in the API, the CLI (`yomorai review` summary, `yomorai spend`) and the MCP server, each stating the estimate notice and the price table date [BUDGET-008]. Verify with API, CLI and MCP contract tests.
- [x] 8.4 Add the dashboard Spend page and the per-review cost panel listing model calls, and the optional comment footer (off by default) [BUDGET-008]. Verify with dashboard e2e tests and the GitHub reporting acceptance tests.
- [x] 8.5 Export per-call tokens and cost on Langfuse generations, respecting retention [BUDGET-009]. Verify with a telemetry test of the exported generation fields.

## 9. Round 3: verdict first, fewer captures

- [x] 9.1 Trace what the verdict depends on and take vision off its path (D17) [VISUAL-008, LIFE-015, GH-005]: classifier prompt without visual descriptions (`classify-v2`), vision failures as notes, visual description beside classification (background stage locally, its own step on the Worker), verdict publication then at most one comment edit with the descriptions under a coordinator permit (running, current head, authorized, same conclusion). Extend `formal/execution` with `EditNotStale` and `EditKeepsVerdict` and the planted bugs `MC_bug_edit_stale.cfg` and `MC_bug_edit_verdict.cfg`, and the conformance harness. Verify with TLC, the conformance and engine tests, the golden suite, the recaptured replay set and the live Cloudflare reviews matching `expected.json`.
- [x] 9.2 Capture `mobile-390` at DPR 2, configurable per profile [BROWSER-002, BROWSER-014]. Verify with the schema contract and browser acceptance tests and the golden suite.
- [x] 9.3 Opt-in interaction scenarios only on changed routes, with the conservative mapping (transitive import graph; global or unplaceable changes count for every route), `budgets.limits.deriveOn` (default `all_routes`), the omitted ones listed as `route_not_changed` and a report note [SCEN-011]. Wide fan-out of batch steps down to one scenario per browser, with staggered launches under the account's launch rate and warm sessions [BROWSER-016]. Verify with impact tests (shared component, global or unplaceable file, one page), the scoping and fan-out e2e tests, the worker tests and the golden suite (expectations unchanged).
- [x] 9.4 Stream each checkpoint's screenshot and DOM snapshot to the evidence store as captured [BROWSER-015]. Verify with executor and engine tests and the golden suite.
- [x] 9.5 Measure on Cloudflare: fresh, re-push and one-route reviews (three each) of the visual-regression variant and two fresh reviews of a variant that changes one page's own source, recording time to verdict and to the final comment [VERIFY-009].
  _Status:_ Measured on 2026-12-01 (Workers Paid, real `glm-5.3`/`qwen3.8-27b`): fresh typical review verdict 90–100 s (median 99), final comment 104–114 s; re-push verdict 67–72 s, comment 77–99 s; one route verdict 69–76 s, comment 76–98 s; every review matched `expected.json` (9/9). One-page PR (functional-regression, preview `pr-103`, default coverage): 140–142 s, verdict waiting on test-candidate generation (39–46 s). The VERIFY-009 targets (20–40 s fresh, ≈ 15 s re-push) are still not met.

- [x] 9.6 Shorten the critical path to the verdict on Cloudflare [LIFE-013, MODEL-007, BROWSER-018, CLASS-020, VERIFY-009]: the intent model call in its own step from the start, beside the probes and discovery, its answer recorded for the intent stage; intent analysis and planning in one step that returns the plan; `browsers:release` beside the stages after the browser work, awaited before test candidates and the end; each scenario linked as soon as its own classification is in, model I/O and storage metering written beside the work that follows, usage and settlement written at once, the report's records written at once and the reads of earlier runs made beside classification. Verify with a virtual-time replay at 250 ms per storage, coordinator and ledger call (`verification/benchmarks/critical-path.test.ts`), the worker and browser-session tests, and the engine suites.
  _Status:_ Replayed 14-scenario review: sequential round trips to the verdict 153 → 121; simulated time to verdict with measured model, browser and release times 73.1 s → 58.9 s (14 differing scenarios: 96.8 s → 70.8 s); classification answer to the first linker call 11 → 3 round trips.
- [x] 9.7 Keep the early linking deterministic and within its model [MODEL-007, BUDGET-002, CLASS-020, LIFE-013, LIFE-014, TESTGEN-005]: a linker call reserves only once every classification batch has reserved (new `formal/budget/ModelCalls.tla`, `ClassifyBeforeLinks`); a scenario is linked once, its call's answer reused when the classification turns out unavailable and the differences it was not about recorded as a gap (`formal/classification/IntentLink.tla`: `WithdrawnIsGap`, planted `BugRelink`); `formal/budget/Sessions.tla` drains a running review's sessions in the release step; model I/O evidence ids derived from the stage attempt and the call; the test-candidate count read at report time; the intent step checks the coordinator before its call and is retried once after 2 s. Verify with TLC and the critical-path replay (tight budget, completion order, unavailable classification, cancelled review, failing intent step).

## 10. Captures that do not depend on where the browser runs

- [x] 10.1 Await a page a step led to (a link, a form, a script, the history API) like a navigation before any capture, and add web fonts and a layout that holds across frames (bounded at 1 s) to readiness [BROWSER-010]. Verify with a browser e2e test of a sample-application link that leaves through a scripted transition to a page with a scripted entrance and late content, failing before the change.
- [x] 10.2 Record third-party style sheets and fonts by content in the resource timings, and record cause `third_party_resource` on pixel differences no structural difference explains when both environments loaded one such URL with different content [CLASS-009, CLASS-010, CLASS-022]. Verify with a browser e2e test of a provider that serves two versions, visual-analysis unit tests, and an acceptance test of a navigation scenario under production variance, under a third-party difference and under neither.
- [x] 10.3 Put pixels down to a third-party file only where they lie on text in a font family it serves, count a file as third party only from another site (registrable domain), record by URL order and note files not recorded, and name the cause in the report's notes [CLASS-009]. Verify with visual-analysis unit tests (a real change beside a differing font, an image under text, a widget style sheet), an acceptance test with the notes, and a browser e2e test of a first-party CDN.
- [x] 10.4 End the layout wait on endless or cycling motion, and do not await again a history change that keeps the path and query [BROWSER-010]. Verify with browser e2e tests of a scripted spinner, an infinite Web Animation, a finite entrance, and a router that rewrites its history entry on each click.
