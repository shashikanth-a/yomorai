# Design: Review speed and hardening

## Context

See `proposal.md` for the motivation. Requirements are in `specs/*/spec.md`; they only add to the capabilities defined by `yomorai-v0-0-1`.

**Current state that shapes the approach**

- **Gate.** `decide` (`packages/core/src/classification.ts`) is the only place a model's proposal can affect a finding. Before this change:
  - It took an agreeing model's confidence for every outcome.
  - It treated an intent item with empty `routes` or empty `categories` as matching everything.
  - `formal/classification` abstracted away confidence, severity and item scope, so neither defect was visible to TLC.
- **Engine.**
  - The engine runs twelve stages strictly in sequence. Every loop inside them awaits one item at a time.
  - One browser is launched per provider. Each execution gets a fresh context, but only one context is ever open.
  - Readiness waits for fixed 400 ms and 250 ms quiet windows, polled every 50 ms.
- **Measured baseline** (sample app, loopback, fixture models, M1 Max, medians of three runs):

  | Review | Wall | Scenarios | Browser executions |
  |---|---|---|---|
  | Typical 3 routes × 2 viewports | 139 s | 25 | 75 |
  | One route | 16 s | 3 | 9 |

  For the typical review:
  - Fixed waits account for 57% of execution time.
  - The PNG codec accounts for 85% of compare CPU: 21 s of CPU in total.
  - A pool of one browser with N contexts scales 2.7× at N = 4. The knee is at 4–6 contexts on 10 cores.
  - Live models add an estimated 40–90 s, because classification batches run one after another.
- **Cloudflare.**
  - `ReviewWorkflow` runs the whole engine inside one `step.do`, with a timeout of the review limit plus 10 minutes. Stage memoisation is in D1.
  - Deployment polling sleeps inside the step.
  - The Browser Run launch promise is cached even after a failure.
  - There is no limiter for concurrent browsers.

## Goals / Non-Goals

**Goals:**
- No model output can lower a deterministic outcome's severity, or turn it into an intended change without an explicit, quoted, scoped intent item. This must hold in the code, in the TLA model and under mutation.
- Latency targets:

  | Review | Local | Cloudflare |
  |---|---|---|
  | Typical, 3 routes × 2 viewports | **under 60 s** | **20–40 s** fresh (to be measured) |
  | Re-push with unchanged production | — | **about 15 s** (to be measured) |

  VERIFY-009 measures these. They are targets, not guarantees, until measured.
- The Cloudflare path is durable at the granularity of a scenario batch, and stays within documented platform limits.

**Non-Goals:**
- Incremental re-review that reuses preview results across pushes. It touches the approval and execution models, so it is left for a later change.
- Replacing Lighthouse, or moving it into Workers.
- Choosing the model provider for live evaluations. It stays pluggable (VERIFY-011).
- Automatic learning from model output or from repeated observations (CLASS-014 forbids it).

## Decisions

### D1. Deterministic outcomes own their confidence (CLASS-012)

`confirmed_regression` and `environmental_difference` always get confidence 0.9 (`DETERMINISTIC_CONFIDENCE`). For them, CLASS-005 lowers severity only on evidence completeness.

Alternatives considered:
- "The model's confidence may only raise." This still makes the value model-controlled, and nothing downstream needs a raised value.
- Ignoring CLASS-005 for deterministic failures. That would drop the completeness rule, which CLASS-005 requires.

Model-judged outcomes keep their existing behaviour. A model's confidence still lowers its own `unintended_change` at `high`, because that judgement is the model's.

### D2. Intent items carry provenance; the gate checks it (CLASS-013, INTENT-007)

**Schema.**
- `IntentItem` gains `source` (`title|description|diff|config|model`) and `quote` (nullable).
- Zod defaults make records stored earlier parse as `model` with no quote. That fails closed.
- `IntentModelOutput` omits `source` and requires `quote`, so a model cannot claim a deterministic origin.

**Deterministic items.**
- The title item quotes the title.
- The style item quotes a changed stylesheet path. A file path counts as text of the diff.
- Restrictive items have no quote, because they never justify a change.

**What `GateInput.pullRequest` searches** (revised 2026-12-01 after live reviews, see below). One visible block at a time: the title; each paragraph, list item, heading, block quote or table row of the description, with HTML comments, struck-through text (`~~…~~`, `<del>`, `<s>`, `<strike>`) and markup removed; each label; each changed file path; each run of consecutive added patch lines. Removed lines, context lines and hunk headers are not text of the change. Both sides are normalised by NFKC, removal of invisible format characters (zero-width, bidi controls), case folding, punctuation and symbols (markdown included) to spaces, and whitespace collapsing; the normalised quote must be a substring of one normalised block. Letters are never mapped to other letters, so homoglyphs do not match, and there is no similarity score. The origin is recorded as `author` (title, description, labels) or `diff` (paths, added lines).

*Why it changed.* On the Workers Paid deployment `glm-5.3` quoted a removed line (`-  padding: var(--space-5) 0;`), joined a context line to added lines with their `+` markers, and kept markdown backticks; the exact match rejected every intended item (`intent_ref_quote_not_found`). Normalisation forgives what copying loses; single blocks keep fragments from being assembled into a sentence nobody wrote.

**Acceptance order.** Rules are checked in this order, and the first failure is recorded:
1. exists
2. not restrictive
3. scoped
4. route and category match
5. explicit for a deterministic failure
6. quote found (a model quote must be at least 12 characters)
7. not a model item of a pull request flagged as suspicious
8. not contradicted by an effective invariant (below)
9. element within the item's targets, and 10. property class stated in the author's words (CLASS-023, "Coverage" below); a failure of 9 or 10 is an evidence gap (`inconclusive`), not a refusal to `unintended_change`

**Invariant specificity** (added 2026-12-01). The same live reviews showed the model's own, correctly quoted "Only the footer padding changes; nothing else on any page should move." (category `visual`, no route) blocking the footer item, so an honest pull request could never have its stated change accepted. The rule is now:
- A model-inferred invariant has an effect only when its own quote is found; deterministic invariants always have one.
- An effective invariant covering the observation (its category, and its route or no route) blocks the item unless the item is strictly more specific: the invariant names no route, and the item names the observation's route and category, names a component matching the observed element (its recorded component, or the selector's test id, element id or non-generic tag), and its quote is the author's own words, not only diff text.
- An invariant naming the route always blocks.

The author-words condition matters: the same model also produced `expected_visual_change` items quoting the diff lines that introduced the accidental overlay. A diff line shows what the code does, not what the author meant, so it can never outrank the author's "nothing else should move". The element condition keeps an item about the footer, scoped to every route, from excusing an overlay of another element on the same route.

*Alternatives considered.* Treating every model invariant as advisory (rejected: a grounded author statement must restrict); semantic matching of the invariant's exception (rejected: not deterministic); letting the classifier choose any accepted item (rejected: the cited item is what the finding shows).

**Coverage** (CLASS-023, added 2026-12-05, revised the same day). A classification benchmark of the replay set (21 labelled observations, 5 runs, six model variants) found one miss common to every model: in the a11y-regression variant the `/products` colour change of muted text (`--color-muted` `#6b6058` to `#b5aa9e`, which fails contrast) was proposed as `intended_change` and accepted (`intent_ref_accepted`), by glm-5.3 in 4 of 5 runs and deepseek in 5 of 5. The author wrote "Use icon for dialog close button" and "token touch-up". Steps 1 to 8 check that the item exists, is scoped, matches the route and category, is grounded and is not contradicted, never that it is about this difference. Two further checks now follow step 8:

9. the element is within the item's targets (`intent_ref_element_not_covered`). Targets are the components the author or the diff gave the item; a model's component list is not a target (the intent model fills it from its own reading). A token or global-style item (the diff's stylesheet item, a quote naming a token, a theme or a stylesheet, or a style-only change scope) reaches every element. Otherwise a component must share a word (camelCase split, aliases such as `btn`, `nav`, `modal`, `cta`) with the element's identity: its recorded component, the selector's test id, id or tag, or the page's own names (`facts.elementNames`; a BEM or CSS-modules name keeps its block, Tailwind-style utilities and hashes give nothing);
10. for a style-property difference (`colour_change`, `spacing_change`, `border_radius_change`, `typography_change`) or any accessibility difference, the author's words state the class (`intent_ref_property_not_stated:<class>`), from the fixed, documented vocabulary in `packages/core/src/intent-items.ts`: stems and prefixes (`colo(u)r*`, `dark*`, `pad*`, `round*`, `font*`, `accessib*`, ...), colour names, phrases ("breathing room", "screen reader"), size words (spacing and typography) and restyle words (`restyle`, `redesign`, `refresh`, `revamp`, `polish`, "visual update": colour, typography, spacing and shape). The words come from the author blocks holding the item's quote; for an item quoting only the diff, from any author block or commit message, lenient by design. A negation counts only within three words before the word in the same clause ("no colour changes") or as "unchanged", "untouched", "intact", "preserved" within three words after it; clauses end at sentences, semicolons, commas and parentheses. Model statements never count.

**A failed coverage check is an evidence gap, not a verdict** (AGENTS rule 5). Steps 9 and 10 run only for an item that is grounded, in scope and uncontradicted, so the refusal means code could not verify coverage, not that the author did not intend it. The difference becomes `inconclusive` (`intent_coverage_unverified`), after a deterministic failure (which stays a regression) and a verified link (which still makes it intended), with an action asking the author to name the element or describe the property ("e.g. 'colour', 'darker' or a hex value"), saying that commit messages are read and linked issues are not. `unintended_change` remains only when no grounded, in-scope item was cited. The first version of this rule refused to `unintended_change`; a critique showed it failed closed on ordinary wording ("darker", "roomier", "brand teal") and on model-filled component lists.

Layout shifts, size and page-size changes, added or removed elements and text changes have no property class, so steps 1 to 9 decide them. CLASS-018 consequence links still explain shifts caused by intended added or removed elements.

*Commit messages* are read from one page of the pull request's commits (`GET /pulls/{n}/commits`, at most 50, each clipped to 2,000 characters, fetched beside the files), best effort, with the body's handling: they reach no prompt and ground no quote. *Linked issues* are not read: that would mean fetching other repositories' text with other permissions; the question to the author names this limit.

*Alternatives considered.* Refusing every item quoting only the diff (rejected: a token item of a described token change is legitimately cited); a structured `properties` field on intent items (rejected for now: a model would fill it); CLASS-020's content-word relevance (rejected: it treats `footer` and `button` as generic); refusing to `unintended_change` (the first version; rejected, see above).

*Labels.* The same benchmark counted the `/checkout` layout shift as a miss for every model. The replay labeller took the first expected entry whose category, kind and route match, so the undescribed order-summary shift (40 px `margin-top`, listed in `expected.json` as unintended) was labelled intended like the footer's. An expected entry may now carry `summaryIncludes`, which labels only observations whose summary contains it and is preferred over entries without one; the evaluation fails when an expected entry labels no captured observation (the replay capture holds no performance observation, the one listed exception).

**Intent prompt and repair** (INTENT-008). `intent-v3` asks for one contiguous verbatim passage, an author-quoted item per stated change with its routes, categories and components, and no item for a change only the diff shows. A schema-valid reply with unfound quotes is repaired once with the previous reply; a failed repair keeps the first reply. The gate checks again regardless.

**Without `pullRequest`.** Nothing is accepted. The parameter is optional so that existing call sites keep compiling, but its absence fails closed.

**Alternatives considered.**
- *Verify the quote in `packages/intent` and store a `quoteVerified` flag.* Rejected. The gate would then trust a stored flag, and the requirement is that the gate checks.
- *Forbid model items from justifying deterministic failures at all.* Rejected. Authors legitimately write "the products page throws until X lands", and an explicit, quoted, scoped item is the reviewable form of that.
- *Fuzzy matching.* Rejected, because it is not verbatim.

### D3. Formal model refinement

`formal/classification/Classification.tla` adds the following:

| Kind | Added |
|---|---|
| Facts | `enough`, `hint`, `itemScope`, `grounded` |
| Proposal | stated confidence and severity raise |
| Outputs | `severity`, `conf` |
| Invariants | `IntendedNeedsGroundedScopedItem`, `FailureIntendedOnlyByExplicitItem`, `DeterministicSeverityKept`, `DeterministicConfidence` |

Each defect gets its own planted-bug configuration: `MC_bug_confidence.cfg` and `MC_bug_intent.cfg`. `run-tlc.sh` now runs every `MC_bug*.cfg`, and the release evidence requires every planted bug of a model to fail.

The conformance test enumerates every combination of facts and proposals, and realises each abstract fact in several concrete ways against the real `decide`: 600 cases × 20 proposals.

### D3a. Severity is the gate's own (CLASS-015)

Live reviews of one unchanged pull request concluded `success`, `neutral` and `failure` in turn: the overlay's hint is `medium`, and the model raised it to `high` (allowed: one step up) only in the runs where it agreed the overlay was unintended. A conditional raise (confidence at least the threshold, cited evidence) would still follow the model's reply, so the raise is removed: the severity is the hint, `info` for intended and environmental outcomes, lowered only by CLASS-005. The proposed severity stays on the finding as `gate.proposedSeverity`. The one remaining model influence is CLASS-005's confidence rule for a model-judged outcome whose hint is `high` or `critical`, kept because it is a requirement of the base change.

### D4. One dependency-driven execution pool (BROWSER-009)

There is one browser per worker host (locally) or per Browser Run session (on Cloudflare), and a semaphore of N contexts.

Scheduling:
- `preview(s)` is followed by `production(s, pass 1)` and then `production(s, pass 2)`.
- Previews of other scenarios fill the free slots.
- Pass 2 stays after pass 1, so that self-variance still means temporal variance (CLASS-010). Running the two passes in parallel was considered and rejected, because it would measure simultaneous rather than temporal variance. *Revised by comment-polish (BROWSER-017):* pass 2 now starts when pass 1 has finished, or once pass 1 has opened the route and 1 s has passed since it started, whichever comes first, so the captures stay ordered in time while overlapping.
- Derived scenarios are enqueued when their visit's preview finishes.

Default sizes:

| Host | Default N | Reason |
|---|---|---|
| Local | 4 | Measured knee |
| Hosted CI runner | 2 | 4 vCPU |
| Browser Run | 4–6 contexts per browser | — |

**Determinism.** Results are assembled in plan order (priority, then id), never in completion order, and execution, evidence and difference-mask identifiers derive from stable keys (review, scenario, environment, pass) instead of a shared counter. A property test runs the same review with pools of 1 and 6 under generated completion orders and requires byte-identical reports.

**Durability.**
- Stages `execute_preview` and `execute_production` remain the published stage names. A scenario's production passes start inside `execute_preview` as soon as its preview has finished; `execute_production` collects them.
- The coordinator is consulted before every execution, so nothing starts after a stop or a supersession; at the duration limit executions in flight are aborted and their contexts closed.
- Per-execution result records let a restart resume per scenario.
- The stage list in LIFE-003 does not change.

**Formal models.**
- `formal/isolation` already models several executions over several contexts. Its `Ctxs` bound is raised to 4 as a bound check.
- `formal/budget` raises its operations-per-review bound to the pool size, because concurrent operations inside one review have the same shape as concurrent reviews.

### D5. Readiness (BROWSER-010)

- Network idle is detected from `request`/`requestfinished`/`requestfailed` events, with no polling.
- A configured `__APP_READY__` or selector short-circuits the wait.
- The post-step quiet window is not applied after a `navigate` step, because `ready()` already covered it.
- The fallback quiet window is 150 ms, and the maximum wait is unchanged.
- The readiness signal used (`app_signal`, `network_idle`, `timeout`, or `quiet_window` in legacy mode) is recorded on each step outcome and checkpoint, so variance caused by early capture can be traced.
- `analysis.readiness.mode: legacy` restores the fixed windows (rollback).

### D6. Comparison (VISUAL-006)

- Each scenario is compared when its three executions land.
- Each PNG is decoded once, and the diff mask is encoded only when stored, at a fast deflate level.
- On Workers:
  - The pixel diff runs inside the browser page (canvas `getImageData`), or as a WebAssembly build of the same algorithm, inside per-batch steps.
  - Equality with the reference comparator on the golden fixtures is a test.
- A container fallback is considered only if this is insufficient.

### D7. Diff-scoped planning (SCEN-010)

- Only directly affected routes, routes rendering a changed component, and configured critical routes are planned.
- At most 2 derived scenarios per route and viewport (`budgets.limits.maxDerivedPerRoute`, default 2, 0–10), taken in turn from each kind of discovered control (form, control, select, link) so that one kind cannot crowd out the others. The key sits beside `maxScenarios` because `scenarios` is already the list of configured scenarios.
- Derived scenarios fill the room the plan leaves under `maxScenarios` and never displace planned scenarios. When every visit's derived scenarios fit whatever the pages show, they start as soon as their visit's preview finishes; otherwise they compete by priority once every visit has run, so the choice never depends on completion order.
- Omissions by scoping (`not_affected`, `per_route_limit`) are listed in the report but do not make it partial; omissions by the scenario limit (`skipped_limit`) still do.
- Everything left out is listed as omitted with a reason.

On the measured typical review this halves the executions.

### D8. Production-baseline cache (STORE-006)

**Key.** `sha256(productionCommit, scenarioStepsHash + productionStopBefore, viewportProfile, browserVersion, authProfileId + version, analysisAndMaskConfigHash)`.

**Storage.**
- Metadata goes in D1, or SQLite locally: key, origin review and execution, created time, TTL, production commit.
- Evidence blobs stay in R2 or the blob store under their existing hashes. Nothing is copied, and the original retention applies.

**Use.** An entry is used only after re-reading production's reported commit (DEPLOY-004) and verifying the evidence hashes.

**Invalidation.**
- Any change to a key component.
- A production deploy.
- A partial or failed capture.
- A hash mismatch.
- TTL expiry (default 30 minutes).
- Repository deletion.

**Formal model.** A small TLA+ model of cache validity against production deploys is added with the implementation (task 3.5). Its invariant: no reused production execution was captured at a commit other than the one production reports at reuse time.

### D9. Opt-in pre-capture (AUTHZ-008)

- Off by default. It is enabled per repository by a maintainer, and the action is audited.
- It is triggered by a default-branch deployment event.
- It runs configured production scenarios only, under the production guard, and feeds the D8 cache.

**Trade-off, stated in the setting and in the docs.** It executes against production *before and independently of* any pull-request approval. It never runs pull-request code, but it does generate production traffic and browser cost without a maintainer approving a specific pull request.

### D10. Workflow granularity and browser fan-out on Cloudflare (LIFE-013, BROWSER-011, BROWSER-012)

**Steps.**
- `ReviewWorkflow.run` calls one `step.do('stage:<name>')` per stage.
- Browser stages fan out with `Promise.all` over `step.do('exec:<wave>:<n>')`, where a batch is 4 scenarios. A batch step runs its scenarios' previews, then their production passes and comparisons, on one browser, so the preview-before-production dependency stays inside the step. Wave 1 is the plan; wave 2 is the derived scenarios chosen from wave 1's visits by the same rule as D7. A derived scenario that runs whatever the visits not yet seen find (each of them adds at most `maxDerivedPerRoute` candidates, so a candidate whose rank among those seen, plus that bound for every unseen visit, stays within the room is chosen in every completion order) runs inside the wave-1 batch whose visit found it, as soon as that visit's preview has found it and beside the visit's production passes, when the visit's page alone makes it sure (the batch reports it as `ranDerived`); when only the batch's visits together make it sure, it starts as soon as the batch has finished (`exec:w2:<batch>:<n>`); either way decided from that batch's own results alone. The rest start once every visit has been seen (`exec:w2:all:<n>`). The engine's in-process path applies the same rule, with every visit seen so far. Both waves share the browser lanes. The stage steps that follow collect the recorded parts.
- Each step's timeout is 30 minutes or less.
- Deployment readiness is probed by a step that never waits (`deployments:probe:<n>`), with `step.sleep` between probes. Human-assisted authentication uses `step.waitForEvent` with an explicit timeout once the Worker has a channel to open a session for a person; until then a human-assisted profile is refused on the Worker as before.
- Permanent errors throw `NonRetryableError` (LIFE-014).
- Operation keys are derived from stable identifiers.

**Why steps, not threads.** Fan-out across steps rather than inside one invocation is required because:
- one invocation may have only six outbound connections waiting at once;
- a step's CPU is capped at 30 s by default, and 5 minutes at most.

**Batch isolation and memory** (added 2026-12-01 after the Workers Paid measurement). The steps of one Workflow instance ran in one isolate (128 MB), and two batches of derived scenarios at once exceeded it 0–3 times per review (≈ 40 s each). Each batch step now calls a `BatchRunner` Durable Object addressed by review and batch name and waits on its RPC (a Durable Object RPC has no wall-clock limit while the caller is connected). This takes the batch out of the review's isolate, but the platform does not promise one isolate per object ("multiple instances of the same Durable Object class can share an isolate. Different object IDs do not guarantee separate isolates"), and the first deployed run still ran out of memory in two co-located batches. So memory is also bounded per process, which is what an isolate is: in-browser comparisons take turns two at a time and receive their screenshots by request interception instead of base64 copies embedded in a script, and at most three full-page screenshots are in transfer at once. Screenshots of `mobile-390` reach 3.5 MB at DPR 3; capturing it at a lower ratio would need BROWSER-002 to change, so it is proposed, not done.

**Vision** (VISUAL-007). One call per difference the DOM does not explain, at most `maxConcurrentCalls` at once, replaces one call for all differences (50–60 s with `qwen3.8-27b`).

**Browser limit.**
- The RepoAgent Durable Object (one per repository) holds a semaphore of browser slots with a configurable per-repository limit. This follows the "no global singleton" rule.
- It also holds a list of warm session ids, `acquire`d and kept alive with `keep_alive` of 20 minutes or less.
- Executions `connect(sessionId)` to a warm session and always create a new context.
- A session that fails to connect, or reports closed, is dropped from the list and never retried. This matters because sessions also close when the browser service rolls out a release.
- A launch answered with 429 waits for `Retry-After` plus jitter.

**Billing.** Browser time is billed per session, so the usage meter moves from context lifetime to session lifetime: while N executions share a browser, each is charged 1/N of the elapsed time, so the charges add up to the time the browser was busy.

**Comparison on Workers (D6).** The Worker compares screenshots inside the browser: `diffCore`, the reference algorithm, is self-contained and serialised into a blank page of its own context with no network; the browser decodes the PNGs. On the golden variants all 87 comparisons equal the reference comparator's, and the host's CPU for them drops from 12.5 s to 3.8 s (local measurement; the Worker figure is to be measured on deployment).

### D11. Model calls (MODEL-007 … MODEL-013)

- **Parallelism.** A per-role semaphore, default 3. Intent inference starts in parallel with deployment discovery.
- **Skipping.** Observations whose outcome the gate fixes regardless of the proposal are not sent (MODEL-012). `decide` exposes the predicate so that the skip rule and the gate cannot drift apart.
- **Redaction.** Before cropping for vision (MODEL-008), mask rectangles are filled, together with the boxes of DOM text nodes the redactor flags. If those boxes are unknown, the image is not sent.
- **Failure handling.**
  - `finish_reason: length` → repair once with double the token limit, or split the batch. If that is cut off too, the batch's observations are `inconclusive` (`model_output_truncated`). A truncated reply is never parsed.
  - Refusal or content filter → outcome `model_refused`.
  - Repair retries carry the previous reply (MODEL-010).
- **Fallback.** A per-role fallback model, recorded on every artefact it produces (MODEL-011).
- **Gateway caching.** On Cloudflare, requests opt into AI Gateway caching with `cf-aig-cache-ttl`, default 1 h. They skip it when retention is `none`.

### D12. Evaluations (VERIFY-009 … VERIFY-013, VERIFY-015)

`verification/evals/` holds the datasets and runners:
- **Replay set.** The exact projected model inputs, captured from the golden variants and recorded fixtures, plus real captures as they accrue.
- **Adversarial set.** Each case is paired with an injection-free twin. It runs on every PR against recorded replies. The new `gate-laundering` adversarial tests are its first cases.
- **Intent gold set.**

Metrics and runs:
- Metrics are computed deterministically. The judge runs only for text quality, from a different model family than the classifier.
- Calibration is accepted at Cohen's kappa of at least 0.6 against two maintainers' labels.
- Thresholds are stored as JSON next to each dataset version.
- Live runs are skipped (and reported as skipped) without credentials.
- Scores are exported to Langfuse as trace scores. Under `metadata_only`, only scores and identifiers are exported.
- **Bake-off (VERIFY-015).** Every candidate model × effort level per call site is run over the replay set. The report gives per-class precision and recall after the gate, invalid-JSON rate, invented-evidence rate, p50/p95 latency, and cost per review at the dated price table. The candidate list is versioned with the dataset and excludes `gpt-oss` models. A default profile changes only with a passing report.
- **Judge family.** The judge's family must differ from the classifier's; configuration validation rejects a match. When the judge shares a family with the vision describer (the Free-plan default), its scores on visual descriptions are recorded as `advisory` and gate no threshold.

### D13. Memory (CLASS-014)

- Two tables: `noise_candidates` (proposed, never applied) and `memory_entries` (maintainer-created, with expiry).
- The dashboard and CLI actions require maintainer permission and are audited.
- Applying an entry masks the matching region. It is reported with the existing cause `masked_dynamic` and the entry id. A new `accepted_baseline` cause was considered and rejected, because it would widen CLASS-009's closed list.
- Runtime and other deterministic failures are never maskable.

### D14. Per-call model profiles and default models (MODEL-014, MODEL-015)

**Profiles.** Configuration gains `models.profiles.<callSite>` for each call site: `intent`, `visual`, `classify`, `draft`, `judge`, `repair`, `fallback`. Each profile has:
- `model`;
- `effort`: the provider's reasoning control, or `none`;
- `maxOutputTokens`, `temperature`, `timeoutMs`, `retries`;
- `structuredOutput`: `json_schema`, `json_object` or `none`.

How profiles are applied:
- An adapter maps `effort` to the model's documented parameter. A setting the model does not document is a configuration error, never sent silently.
- `maxOutputTokens` defaults are measured from the golden variants' real outputs and set to about 1.5 × p95 per call site (task 4.7).
- Each call records its profile in the model I/O record and the spend ledger.

**Default models** (to be confirmed by the bake-off; configurable per repository):

| Call site | Free plan | Paid plan |
|---|---|---|
| Vision | `@cf/google/gemma-4-26b-a4b-it` | `@cf/qwen/qwen3.8-27b` |
| Intent and classification | `@cf/qwen/qwen3.8-27b` | `@cf/zai-org/glm-5.3` |
| Judge | `@cf/google/gemma-4-26b-a4b-it` (temporary; advisory on visual descriptions) | `@cf/deepseek-ai/deepseek-v4.1-flash-1017` (alternative `@cf/thinkingmachines/inkling-2-small`) |

**Model facts relied on** (verified 2026-12-01 on each model page, `https://developers.cloudflare.com/workers-ai/models/<name>/`, and its linked `sync-input.json`/`sync-output.json`; prices from https://developers.cloudflare.com/workers-ai/platform/pricing/):

| Model | Context | Image input | `response_format` | Reasoning control | $ per M tokens in / out (cached in) |
|---|---|---|---|---|---|
| `gemma-4-26b-a4b-it` | 256,000 | Yes | `json_object`, `json_schema` | On/off only: `chat_template_kwargs.enable_thinking` (default true) | 0.10 / 0.30 |
| `qwen3.8-27b` | 262,144 | Yes | `json_object`, `json_schema` | `reasoning_effort`: `low`, `medium`, `xhigh` (default `xhigh`) | 0.45 / 3.20 (0.05) |
| `glm-5.3` | 1,048,576 | Not stated (text use only) | `json_object`, `json_schema` | `reasoning_effort`: `low`, `high`, `max` (default `max`); cannot be disabled. Paid billing required | 1.40 / 4.40 (0.26) |
| `deepseek-v4.1-flash-1017` | 1,048,576 | Yes | `json_object`, `json_schema` | `reasoning_effort`: `none`, `low`, `high` (default), `max`. Paid billing required | 0.30 / 1.20 (0.006) |

Further facts from the same pages:
- **Free allocation.** 10,000 neurons per day at no charge; above that, $0.011 per 1,000 neurons. The price table notes the allocation but does not subtract it.
- **Usage reporting.** The response schemas report `usage` (`prompt_tokens`, `completion_tokens`, `total_tokens`, cached and reasoning token details). No neuron counts appear in any response, so the ledger prices tokens at the per-model dollar rates, which the pricing page states are equivalent to its neuron rates.

**Measured output limits (task 4.7).** `verification/evals/capture-replay.ts` reviewed every golden variant on 2026-12-01 and recorded every model request the engine sent with its reply. The 95th percentile of output tokens per call site: intent 159 (8 calls), classification 709 (5 calls; the other three variants send no classification call because the gate fixes all their outcomes). Limits: 1.5 × p95 rounded up to 64 tokens: intent 256, classification, repair and fallback 1,088. Vision, drafting and judging are not exercised by the golden variants and keep 2,000, 2,000 and 1,024 until measured. The replies measured are the golden variants' recorded fixture replies (output tokens estimated at four characters per token); replies of a reasoning model that counts reasoning tokens as output can be longer, and the bake-off's live run measures them. A cut-off reply is repaired once with double the limit (MODEL-009).

**Measured output limits on Workers AI (task 4.8, 2026-12-01).** The fixture-based limits cut off every live intent reply of `glm-5.3` (256, then 512 on repair). Reviews of the `visual-regression` variant through the deployment's operator self-test, with the paid-plan defaults at effort `low` and the limits raised for the measurement, gave these 95th percentiles of output tokens: intent 773 (11 replies), classification 2,753 (41 replies), vision (`qwen3.8-27b`) 2,495 (11 replies). Workers AI reported no reasoning tokens separately, so these counts include any reasoning. New limits, 1.5 × p95 rounded up to 64: intent 1,216; classification, repair and fallback 4,160; vision 3,776. With them no reply was cut off. Drafting and judging are still unmeasured.

**Live check (task 4.8).** No Workers AI credentials were available when this was implemented (neither `CLOUDFLARE_ACCOUNT_ID` nor `CLOUDFLARE_API_TOKEN` in the environment or the repository's `.env`), so no live call was made: what each model accepts (reasoning parameter, `json_schema`, image input, output limit) is as documented above and is checked by the bake-off's live part (`verification/evals/nightly.ts --bakeoff`) when credentials exist. First-try `json_schema` validity per model is therefore not measured yet.

Verified again on 2026-12-01 (developers.cloudflare.com, raw pages):

| Fact | Value used | Source |
|---|---|---|
| Memory | 128 MB per isolate, not per invocation; on overflow in-flight requests complete and a new isolate is created | https://developers.cloudflare.com/workers/platform/limits/#memory |
| Durable Object isolates | "multiple instances of the same Durable Object class can share an isolate. Different object IDs do not guarantee separate isolates"; memory is measured per isolate | https://developers.cloudflare.com/durable-objects/best-practices/architecture-guidance/#shared-isolates, https://developers.cloudflare.com/durable-objects/reference/in-memory-state/ |
| Durable Object RPC wall time | No hard limit while the caller stays connected; CPU 30 s default, up to 5 min with `limits.cpu_ms` | https://developers.cloudflare.com/workers/platform/limits/, https://developers.cloudflare.com/durable-objects/platform/limits/ |
| Child Workflows | A step may create another Workflow instance; the parent does not wait for it (no built-in join) | https://developers.cloudflare.com/workflows/build/trigger-workflows/ |
| Parallel steps | `Promise.all` steps are shown as concurrent ("ParallelNode") | https://developers.cloudflare.com/workflows/build/visualizer/ |
| Browser Run tabs | Tabs inside a session count against neither the concurrency nor the launch-rate limit; no documented maximum | https://developers.cloudflare.com/browser-run/faq/ |
| Browser Run from a Durable Object | Supported (binding) | https://developers.cloudflare.com/browser-run/how-to/browser-run-with-do/ |
| R2 streaming put | A `ReadableStream` needs a known length (`FixedLengthStream`) | https://developers.cloudflare.com/r2/api/workers/workers-api-reference/ |
| Workers AI vision models | `gemma-4-26b-a4b-it` (vision, $0.10/$0.30 per M tokens, thinking switch only), `qwen3.8-27b` (vision, `reasoning_effort` low/medium/xhigh, $0.45/$3.20), `glm-5.3` (no vision tag, reasoning cannot be disabled) | https://developers.cloudflare.com/workers-ai/models/ |

**Not established by the documentation.** Each is settled by a task:
- **`@cf/thinkingmachines/inkling-2-small`** was not checked; it is listed as unverified, and configuration validation refuses it until its page is checked. It is an alternative judge only, and task 4.8 verifies it before it can be configured.
- **`json_schema` enforcement.** The JSON-mode page lists none of these models, although their schemas accept `response_format: json_schema`. That page also warns the schema is not guaranteed and can fail with "JSON Mode couldn't be met". Output stays validated (MODEL-003), and task 4.8 measures the first-try validity per model.
- **Maximum output tokens.** Not stated for any of these models. The profile limits come from measurement.
- **Free neurons.** Whether they cover the models that require paid billing (glm-5.3, deepseek-v4.1-flash-1017) is not stated. These are therefore Paid-plan defaults only.

### D15. Spend ledger (BUDGET-006 … BUDGET-009)

**Entries.**
- A `spend_entries` table, append-only and hash-chained like the audit log, holds one row per model call and per other metered operation: browser session seconds, runner or container seconds, Lighthouse runs, and storage byte-days.
- Columns: review, stage, purpose, provider, model, effort, tokens (input, cached, output, reasoning), latency, status, cached flag, `costMicros`, `priceTableVersion`.

**Pricing.**
- `costMicros` is the exact sum of an entry's components (`units × pricePerUnitMicros / unitSize`), rounded up once per entry (BUDGET-007), in integer arithmetic only.
- The price table is a versioned JSON file with a date and its source URLs.
- An operation with no price is refused before it starts (`unpriced_operation`), so the budget can never be bypassed by an unknown model.

**Settlement.**
- `settle` (BUDGET-003) is computed from the operation's ledger entries, so a review's settled total equals the sum of its entries.
- A property test generates interleaved operations, retries and failures and checks that equality, together with `WithinBudget`.

**Views.**
- Aggregations come from queries over the ledger: per review by category, model and stage; per repository and installation by day and month.
- They are exposed through API endpoints, the dashboard (a Spend page and a review cost panel listing model calls), the CLI (a summary after `yomorai review`, and `yomorai spend`), the MCP server (`get_review_status` carries the review's spend, so the tool list of MCP-001 is unchanged), and an optional comment footer (off by default).
- The comment's existing one-line cost in its run details stays: GH-002 requires the comment to summarise cost. The BUDGET-008 scenario "the pull-request comment contains no cost information" is read as "no cost footer": the footer (breakdown, price table date and estimate notice) appears only when `report.costFooter` is on. The two requirements conflict as written; the spec should be reconciled.
- Each view names the price table date and states that the amounts are estimates and that the provider's billing is authoritative.
- Each model call's Langfuse generation carries its token counts and cost.

### D16. CI (VERIFY-014)

- The e2e project runs as a 3-way `--shard` matrix.
- Golden reviews run in `describe.concurrent` groups with a concurrency of 2.
- The Playwright suites that do not share server state run with `fullyParallel` and 2 workers.
- The following are cached:
  - the pnpm store;
  - `~/.cache/ms-playwright`, plus a `playwright install-deps` step;
  - Vite variant builds, keyed by overlay hash instead of `process.ppid`.
- The release job merges every shard's JUnit file. A shard that is missing makes the release check fail ("no test results"), never pass.

### D17. Round 3: what the verdict depends on, and four latency changes (BROWSER-014, BROWSER-015, SCEN-011, VISUAL-008, LIFE-015, GH-005)

Approved by the owner after the Cloudflare measurement of 2026-12-01 (fresh 144–169 s, re-push 96–151 s, one route 78–84 s; time in the browser waves, 54 browser operations per typical review, `mobile-390` at DPR 3; vision 30–60 s; classification 11–29 s).

**What the verdict depends on (traced before the change).** The check-run conclusion is `conclude(findings, partial)` (`packages/reporting`). Each finding's classification and severity come from `decide` (`packages/core/src/classification.ts`), which reads the observation, the classifier's proposal, the intent, the stored evidence ids and the pull request; it never reads a visual description. But the proposal did: `classifyRequest` put each observation's `visualDescription` into the classifier's prompt, so for every observation that went both to the vision model (VISUAL-007: overlays, colour, typography, pixel-only differences) and to the classifier (not fixed by the gate, MODEL-012) the model's proposal, and through it `unintended_change` vs `inconclusive` and the proposal's confidence (CLASS-005), could depend on the description. Two more channels reached the verdict: a vision failure note made the review partial (and so `neutral`), and an image that could not be redacted added a partial reason. `buildFinding` also used the description's `component` when the observation had none (text only).

**Decision: option (a), vision only enriches (VISUAL-008).** The classifier now sees the deterministic observation (kind, summary, measured facts, selector, region, evidence ids), the DOM-derived facts and the intent, and no vision output (prompt `classify-v2`). This also closes a path by which text rendered in a screenshot could reach the classifier through the describer. Evidence that classifications do not change: the golden e2e suite (fixture classifier, matched on observation fields) is unchanged; the replay set was recaptured with the new prompt and its metrics are equal to v1's; the real-model set (`verification/evals/real`) holds intent records only, so the real-model check is the live measurement: the nine Cloudflare reviews of the visual-regression variant must give the same classifications as set C/D (overlay `unintended_change`, footer `intended_change`). Vision failures and unredactable images become notes, not partial reasons.

**Two-phase publication (LIFE-015, GH-005).** After the comparison, visual description starts beside classification (in one process as a background stage; on the Worker as its own step `stage:describe_visual` beside `stage:classify`). The verdict publication (check run completed with its conclusion, comment) goes out as soon as classification, test candidates, the report and performance are done. If the descriptions are already there, they are part of it. Otherwise the comment says descriptions are being added, and when they arrive the engine attaches them to the findings (text only), checks that every classification, severity and the conclusion are unchanged, asks the coordinator for an enrichment permit and updates only the comment. The coordinator grants that permit only while the review is running, its head is the PR's current head and it is authorized, only after a verdict publication, and only for the same conclusion (`verdict_changed` otherwise); the publication record carries the conclusion. The edit is idempotent (same content on a retry) and recorded as a stage part. A push in between supersedes the review: no edit, the old head's check run keeps its conclusion. `formal/execution` gains the verdict and the edit log (`EditNotStale`, `EditKeepsVerdict`), with `MC_bug_edit_stale.cfg` (an edit that does not re-check the review and head) and `MC_bug_edit_verdict.cfg` (an edit that recomputes the conclusion). Time-to-verdict is the verdict publication's time; time-to-final-comment is the edit's.

**Mobile at DPR 2 (BROWSER-002, BROWSER-014).** `mobile-390` screenshots shrink by 4/9 (3.5 MB → about 1.6 MB). Regions are in CSS pixels and every crop, mask and in-browser diff already scales by the capturing profile's ratio; the pixel thresholds are ratios of changed pixels, so the golden suite is the check. The cache key includes the profile, so DPR 3 captures are never reused for DPR 2 ones. An operator who wants DPR 3 defines `viewports.mobile-390`.

**Interaction scenarios on changed routes, opt-in (SCEN-011).** Owner decision: full coverage stays the default (`budgets.limits.deriveOn: all_routes`); scoping is a per-repository opt-in (`changed_routes`). The mapping is conservative. Impact analysis records a `changeScope`: the routes with a changed file anywhere in their transitive import graph (the route's module and everything it imports, and layouts rendered for it; a shared component, hook or utility counts for every route importing it), or `allRoutes` with a reason when any changed file is global or cannot be placed: a global stylesheet (one reached by every route), a design token, configuration, a manifest or lockfile, build configuration, the route table, shared state, the application shell, or a file the import graph cannot place. Documentation, licences and tests are ignored. With scoping on, a first visit of any other route still derives its scenarios so they can be listed, but they are omitted as `route_not_changed` with the reason, the report notes the setting and the limited routes, and the review is not partial for it. For the visual-regression PR (`src/styles/base.css`, imported by `src/main.tsx` for every route) every route counts as changed ("global stylesheet"), so scoping removes nothing there; for a PR changing only `src/routes/Products.tsx` it limits every other visited route. The golden expectations are unchanged.

**Wide fan-out for the second wave (BROWSER-016).** The speed the owner wants from wave 2 comes from parallelism instead: batch steps fan out up to the repository's browser limit, down to one scenario per batch (a batch's three executions share one browser, each in its own context), so a wave takes about as long as its slowest scenario. Browser Run limits on Workers Paid (developers.cloudflare.com/browser-rendering/limits, modified 2026-11-28): 200 concurrent browsers per account, 3 new browsers per second, keep-alive up to 20 minutes. The RepoAgent hands out launch turns at least `BROWSER_LAUNCH_INTERVAL_MS` apart (default 400 ms, 2.5 launches per second per repository), warm sessions are reconnected first (no launch turn needed), and a 429 is still retried after its `Retry-After`. The per-repository cap stays `BROWSERS_PER_REPOSITORY`; the measured default is recorded with task 9.5. Browser time is billed per browser-hour, so more browsers at once cost about the same browser time; concurrency above the plan's included monthly average is billed separately and is reported with the measurement.

**Streamed evidence (BROWSER-015).** The executor hands each checkpoint's screenshot and DOM snapshot to a sink as soon as it is captured; the engine's sink stores them (R2 on Cloudflare, disk or memory locally) with full provenance and drops the bytes, so an execution holds at most one checkpoint's images. The execution result carries evidence ids; `persistExecution` adds the remaining items. Comparison already read images back from the store by hash; derived-scenario discovery now reads the stored DOM snapshot. Bytes streamed by an execution that fails are metered as storage.

### Platform facts relied on (verified 2026-11-30 on developers.cloudflare.com)

| Fact | Value used | Source |
|---|---|---|
| Browser Run concurrency | Paid 200 browsers per account; Free 3 | https://developers.cloudflare.com/browser-run/limits/ |
| Browser Run launch rate | Paid 3 per second; Free 1 every 20 s. Beyond: HTTP 429 with `Retry-After` | https://developers.cloudflare.com/browser-run/limits/ |
| Session lifetime | 60 s inactivity by default; `keep_alive` up to 20 min (an inactivity timeout, not a maximum lifetime) | https://developers.cloudflare.com/browser-run/limits/ |
| Release-time disconnects | "Sessions also close when Browser Run rolls out a new release." | https://developers.cloudflare.com/browser-run/limits/ |
| Session reuse API (Playwright) | `acquire()`, `connect(sessionId)`, `sessions()`, `history()`, `limits()`; `browser.close()` on a connected session only disconnects; concurrent connections need `@cloudflare/playwright` 1.3.0 or later | https://developers.cloudflare.com/browser-run/playwright/ |
| Several contexts per browser | Recommended ("multiple tabs … within the same browser instance"); no documented limit | https://developers.cloudflare.com/browser-run/limits/ |
| Browser billing | Browser hours (Paid: 10 h per month included, then $0.09 per hour) plus concurrent browsers (10 averaged monthly, then $2.00 each) | https://developers.cloudflare.com/browser-run/pricing/ |
| Workflow step defaults | `retries: { limit: 5, delay: 10000, backoff: "exponential" }`, `timeout: "10 minutes"` per attempt | https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/ |
| Step timeout guidance | Keep it at 30 minutes or less; use `step.waitForEvent()` for longer waits; avoid `step.sleep`/`waitForEvent` inside `step.do` | https://developers.cloudflare.com/workflows/build/rules-of-workflows/ |
| Hibernation | "Workflows may hibernate and lose all in-memory state." | https://developers.cloudflare.com/workflows/build/rules-of-workflows/ |
| Workflow limits | Paid: 10,000 steps (configurable to 25,000); step result 1 MiB; state 1 GB; CPU per step 30 s default, configurable to 5 min; wall clock per step unlimited; 50,000 concurrent instances; `step.sleep` up to 365 days | https://developers.cloudflare.com/workflows/reference/limits/ |
| `waitForEvent` timeout | Default 24 h; 1 s to 365 days | https://developers.cloudflare.com/workflows/build/events-and-parameters/ |
| Durable Objects | "Do not create a single "global" Durable Object that handles all requests"; one per logical unit that needs coordination; input gates make read-modify-write safe | https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/ |
| AI Gateway caching | Identical requests only; TTL 60 s to one month; `cf-aig-cache-ttl`, `cf-aig-skip-cache`, `cf-aig-cache-key`; text and image responses only; the cache is volatile (simultaneous identical requests can both miss) | https://developers.cloudflare.com/ai-gateway/features/caching/ |
| AI Gateway fallbacks | Model or provider fallbacks on the Universal endpoint; `cf-aig-step` header shows the step that answered | https://developers.cloudflare.com/ai-gateway/configuration/fallbacks/ |
| Smart Placement | `"placement": { "mode": "smart" }`; analysis takes up to 15 min after deploy; affects `fetch` handlers only; aimed at Workers calling several back ends | https://developers.cloudflare.com/workers/configuration/placement/ |
| Workers limits | CPU per invocation 30 s default, 5 min maximum (Paid); six simultaneous outbound connections waiting for headers per invocation | https://developers.cloudflare.com/workers/platform/limits/ |
| WebAssembly | Supported in Workers, SIMD supported | https://developers.cloudflare.com/workers/runtime-apis/webassembly/ |

**Not established by the documentation.** Each of these is settled by a measurement task:

- **Parallel `step.do` under `Promise.all`.** It appears only in a code example on the rules page. The explicit sentence names `Promise.race`/`Promise.any`. Task 3.1 includes a conformance check that steps under `Promise.all` overlap in time.
- **Contexts or tabs per browser.** No limit is documented. Task 2.1 measures throughput and errors at 4, 6 and 8 contexts per Browser Run session.
- **AI Gateway caching.** No provider list, and no statement about streamed responses. Requests are sent unstreamed, and task 3.8 checks for cache hits against the configured provider.
- **Smart Placement for Workflow steps.** It is documented for `fetch` handlers only, so whether it moves Workflow step execution is unknown. Task 3.9 measures it. Placement is still worth enabling for the control-plane Worker.
- **WebAssembly speed for PNG decode and pixel diff.** This is inferred from WebAssembly and SIMD support plus the CPU cap, not documented. Task 3.7 measures CPU per batch.

## Risks / Trade-offs

- **Stricter intent acceptance reports some genuinely intended changes as `unintended_change`.** This happens when the PR text is vague or the model's quote is paraphrased. → It fails closed and shows the rule (`intent_ref_quote_not_found`, `intent_ref_unscoped`). The intent prompt asks for verbatim quotes and explicit scope. The golden suite stays 11/11.
- **Concurrency adds same-environment variance on heavy pages.** → The pool is bounded at the measured knee, and the readiness signal is recorded. CLASS-010's second pass still runs after the first.
- **A cache key that misses an input (stale baseline).** → The key covers every input that changes a production capture. Reuse re-reads the production commit and verifies hashes. The default TTL is short (30 min). A TLA model of validity comes with the implementation. STORE-006 is critical and gated by adversarial tests.
- **Pre-capture runs without per-PR approval.** → Off by default, maintainer-enabled, audited, production-guarded, budgeted, and documented as such (D9).
- **Release-time disconnects and 429s on Browser Run.** → No caching of failed browsers; `Retry-After` backoff; batch-level step retries.
- **The judge is biased toward its own model family.** → A different family is enforced, with a kappa threshold before use.
- **The release gate is blocked while this change is in flight.** The new critical requirements outside group 1 (CLASS-014, STORE-006, AUTHZ-008, MODEL-008, MCP-005, VERIFY-010, BUDGET-006, BUDGET-007) are unverified until implemented.
- **The temporary Free-plan judge shares a family with the vision describer.** → Its scores on visual descriptions are advisory only; replace it when the bake-off finds a Free-plan model of another family.
- **The price table is stale against provider billing.** → It is dated and versioned, every surface states the date and that the amounts are estimates, and the task list includes a refresh check. → This is intended: the registry includes in-flight changes. Implement them in priority order.

## Migration Plan

1. **Group 1** ships alone. It changes the gate, the intent schema (with backward-compatible defaults) and the intent prompt version (`intent-v2`). Stored intent records keep parsing, and their items can no longer justify changes.
2. **Each later group lands behind its configuration**, with conservative defaults:
   - pool size;
   - readiness mode;
   - `maxDerivedPerRoute`;
   - cache TTL (cache on);
   - pre-capture **off**;
   - parallel model bound.
3. **Rollback.** Setting the pool size to 1, readiness to `legacy` and the cache TTL to 0 restores the sequential behaviour. The Workflow step split is versioned by workflow class name, so in-flight instances finish on the old shape.

## Open Questions

- The default context count per Browser Run session: 4 or 6. This is settled by task 2.1's measurement and does not change the specs.
- Whether the WebAssembly pixel diff, or the in-page canvas diff, is the default on Workers. Both satisfy VISUAL-006, and task 3.7 decides.
