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
- [x] 3.2 The live trial reconstructed (`verification/acceptance/tidru-trial.ts`); it, the landing showcase and synthetic reviews pass, with every check text (GH-011).
- [x] 3.3 A contract test of what the publisher sends to GitHub (GH-011).
- [x] 3.4 Re-render the landing evidence and `fixtures/trial-comment.md` (GH-011).

## 4. Intent precision in the comment (GH-011, INTENT-010, INTENT-011, CLASS-021)

- [x] 4.1 "Also in this PR" from `undescribedChanges`, paths in code; the verdict counts its entries; diff items only for older reports (GH-011, INTENT-010).
- [x] 4.2 Uncertainty from `diagnostics`: internal entries left out of the comment and counted, model questions that repeat a deterministic author question dropped, questions put to the author; HTML, JSON and the dashboard unchanged (GH-011, INTENT-011).
- [x] 4.3 Aggregate DOM counts folded into their addition's line and evidence; "It counts only the elements of an intended addition" otherwise (GH-011, CLASS-021).
- [x] 4.4 Inferred intent items labelled "From the diff", or left out when "Also in this PR" lists them (GH-011).
- [x] 4.5 The live trial through the engine passes the hygiene check, kept as `fixtures/tidru-engine-comment.md` (GH-011).
