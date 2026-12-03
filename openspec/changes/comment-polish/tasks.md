# Tasks

## 1. Text as it reads (GH-011, GH-003)

- [x] 1.1 `escapeMarkdown` backslash mode; `md` and `code` decode character references once and escape `&`, `<`, `>` with backslashes (GH-011, GH-003).
- [x] 1.2 `plainAuthorText`: quotes, intent items, summaries, uncertainty, questions and AI text lose their Markdown and HTML markup before escaping (GH-011).
- [x] 1.3 Tests with hostile and benign inputs: nothing active, no entity, no escaped formatting (GH-011, GH-003).

## 2. What the comment shows (GH-011)

- [x] 2.1 Findings linked per viewport and labelled by element; plain ids only without a dashboard; intent ids dropped (GH-011).
- [x] 2.2 `location.ts`: elements without text or role named by class or id, else by the text they hold; semantic tags by name (GH-011).
- [x] 2.3 Observation summaries rephrased in the comment; the analysis's format unchanged (GH-011).
- [x] 2.4 Verdict counts changes, mentions undescribed changes, and says "nothing else" only when true; informational differences labelled and counted apart (GH-011).
- [x] 2.5 Not-checked routes said once; recorded reasons replace the label's own; configuration keys in code (GH-011).
- [x] 2.6 Open questions under "What Yomorai couldn't determine from the pull request" (GH-011).
- [x] 2.7 The configuration check and the command reply use the same escaping (GH-011).

## 3. Hygiene check (GH-011)

- [x] 3.1 `commentProblems` in reporting's test utilities, tested against the comment 0.0.4 posted (GH-011).
- [x] 3.2 The live trial reconstructed (`verification/acceptance/hero-note-legacy.ts`); it, the landing showcase and synthetic reviews pass, with every check text (GH-011).
- [x] 3.3 A contract test of what the publisher sends to GitHub (GH-011).
- [x] 3.4 Re-render the landing evidence and `fixtures/trial-comment.md` (GH-011).

## 4. Intent precision in the comment (GH-011, INTENT-010, INTENT-011, CLASS-021)

- [x] 4.1 "Also in this PR" from `undescribedChanges`, paths in code; the verdict counts its entries; diff items only for older reports (GH-011, INTENT-010).
- [x] 4.2 Uncertainty from `diagnostics`: internal entries left out of the comment and counted, model questions that repeat a deterministic author question dropped, questions put to the author; HTML, JSON and the dashboard unchanged (GH-011, INTENT-011).
- [x] 4.3 Aggregate DOM counts folded into their addition's line and evidence; "It counts only the elements of an intended addition" otherwise (GH-011, CLASS-021).
- [x] 4.4 Inferred intent items labelled "From the diff", or left out when "Also in this PR" lists them (GH-011).
- [x] 4.5 The live trial through the engine passes the hygiene check, kept as `fixtures/hero-note-engine-comment.md` (GH-011).

## 5. Bounded, decided and plain (GH-011, RUNTIME-003)

- [x] 5.1 "Also in this PR": at most six files a line, the rest counted; the section shortened before any finding is left out (GH-011, RUNTIME-003).
- [x] 5.2 Repeated questions: paths and quoted text not counted, 60% of the longer question, the same intent; a model reason that repeats an undescribed change dropped (GH-011, INTENT-011).
- [x] 5.3 "Informational" only for an unintended change decided `info`; an undecided difference always needs a look (GH-011).
- [x] 5.4 Character references decoded once, in author and model text only; page text and code spans verbatim (GH-011, GH-003).
- [x] 5.5 Hidden diagnostics counted in neutral words, questions included (GH-011, INTENT-011).
- [x] 5.6 The AI's disagreement on intended lines; hedges that restate the analysis left out; repeated AI text written once; evidence rows told apart (GH-011, CLASS-006).
- [x] 5.7 Roles in words, no mount point, page-level changes on their page and the page a scenario ended on (GH-011).
- [x] 5.8 Times in words, no pixel coordinates, grammatical safety notes; the hygiene check catches each (GH-011).
- [x] 5.9 Docs and the landing showcase re-rendered (GH-011).

## 6. Untouched only when outside the scope (SCEN-014, CLASS-007)

- [x] 6.1 The planner visits every known route inside the change's scope (every route for a global change), ranked below routes the import graph reached; only routes outside the scope are listed as `not_affected`; in-scope routes beyond the limit are omitted by the limit (SCEN-014).
- [x] 6.2 The pipeline joins each scope pattern with every known route it matches (SCEN-014).
- [x] 6.3 Every surface counts pages skipped as untouched apart from scenarios not fully compared (GH-011, CLASS-007).

## 7. A provider that cannot answer (MODEL-016)

- [x] 7.1 The Workers AI adapter keeps only an error's numeric code and tries a transient refusal again twice with a wait (MODEL-016).
- [x] 7.2 Classification, intent, visual description and intent link continue without the model on `provider_unavailable`; unassessed differences are an evidence gap with the code (MODEL-016, MODEL-003).

## 8. The page a difference is on (CLASS-022)

- [x] 8.1 Compared checkpoints and the final preview checkpoint record the page shown (`pageOf`) as the observation's route and masked regions (CLASS-022).
- [x] 8.2 A page-level structure or accessibility count with identical facts on one page and viewport is merged across scenarios; different facts stay apart (CLASS-022).
- [x] 8.3 The check summary drops counts and cost; a model that could not be asked is said as such, not as missing evidence (GH-011, MODEL-016).
- [x] 8.4 Only Workers AI's documented transient codes (3040, 3007, 3008) or no code are tried again (MODEL-016).

## 9. Faster, quieter global changes (SCEN-015, VISUAL-009)

- [x] 9.1 Derived link and control scenarios are listed as not run on pages visited only for a global change (SCEN-015).
- [x] 9.2 A spacing difference on an unchanged box needs changed pixels on it (VISUAL-009).
- [x] 9.3 A file named with a possessive ("package.json's") is recognised as the file (GH-011).

## 10. Only what can change the verdict makes a review partial (MODEL-016, GH-011, CLASS-006, CLASS-007)

- [x] 10.1 An AI request that could not be made makes the review partial only when a difference on its page and checkpoint counts toward the verdict; otherwise it stays an evidence gap and a report note (MODEL-016, CLASS-007).
- [x] 10.2 `affectsVerdict` in core, the same rule as the reports' collapsed list (CLASS-007).
- [x] 10.3 The comment and check text drop "Run details": the models line, ignore rules and masked regions when any, and analyses that did not complete stay; cost and test candidates stay in the CLI, HTML and dashboard reports (GH-011).
- [x] 10.4 The report records every model that answered and its task from the spend ledger (`modelCalls`); the models line names the intent linker even when none of its proposals was kept (CLASS-006).

## 11. Derived scenarios start with the batch that found them (BROWSER-009, SCEN-010, LIFE-013)

- [x] 11.1 On the Worker, a derived scenario that runs whatever the other visits find starts as soon as the batch that found it has finished; the rest start once every visit has been seen. The chosen set, the step names and what each step runs never depend on completion order (BROWSER-009, SCEN-010, LIFE-013).
- [x] 11.2 A batch runs the derived scenarios its visit's page alone makes sure itself, as soon as the visit's preview has found them and beside its production passes, and reports them; the Workflow starts only the rest. The in-process engine starts whatever the visits seen so far make sure (BROWSER-009, SCEN-010, LIFE-013).

## 12. The verdict before test candidates (TESTGEN-005)

- [x] 12.1 `generate_tests` follows `publish` in the stage order; the coordinator starts it only after the verdict, ends the review only after it, and does not run a failed one again (TESTGEN-005).
- [x] 12.2 The pipeline generates candidates after the verdict; a failure is recorded on the stage and the review completes; the stored report's count is updated without publishing (TESTGEN-005, TESTGEN-001).
- [x] 12.3 The Worker runs the stage as its own step after the verdict's, and after the final publication when performance held the verdict back (TESTGEN-005, LIFE-013).
- [x] 12.4 `Execution.tla` and its model-based conformance cover test generation after the verdict, with two planted defects (TESTGEN-005).

## 13. Production passes overlap (BROWSER-017)

- [x] 13.1 Pass 2 starts when pass 1 has finished, or once pass 1 has opened the route (the browser's `onNavigated`) and 1 s has passed since pass 1's browser execution started, whichever comes first. It waits for pass 1 before deciding whether it is remembered (STORE-006) (BROWSER-017, CLASS-010).
- [x] 13.2 Preview still precedes production for every scenario: a guarded step can be any step, a navigation included (BROWSER-009, SCEN-008).

## 14. Evidence stored concurrently (STORE-002, STORE-003, BROWSER-015)

- [x] 14.1 An execution stores each checkpoint's evidence at once (the execution's own items with its last checkpoint), checkpoints in order, and the sink stores a checkpoint's screenshot and DOM snapshot at once. Identifiers are allocated in the listed order before any write starts, so they and the index are what storing the items one by one gave; each object is stored under its hash before its metadata, which goes in one transaction where the store can batch; a failed write fails the execution once the rest of its checkpoint has settled, and a retry writes the same items again as no-ops (STORE-002, STORE-003, BROWSER-015).
- [x] 14.2 The comparison reads a checkpoint's evidence, and the execution's own, at once, each read verified by hash; the first failure in reading order is the one reported (STORE-002).

## 15. Fewer Workflow steps (LIFE-013, LIFE-008, LIFE-015)

- [x] 15.1 On the Worker, the stages that only assemble what the batch steps recorded (`execute_preview`, `execute_production`, `compare`) run in one step, `stage:compare`, and classification, report and publication in one, `stage:publish`; performance, visual description (beside classification) and test candidates keep their own steps, and the final and enrichment publications are unchanged. A shared step runs the engine up to its last stage, which skips every stage already recorded, so a retried or replayed step, and an instance started with one step per stage, repeats none of them (LIFE-013, LIFE-008, LIFE-015).
