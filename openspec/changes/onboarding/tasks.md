# Tasks

## 1. Trusted authors (AUTHZ-009)

- [x] 1.1 Amend the AUTHZ-001 statement and its "Maintainer's own PR" scenario in `yomorai-v0-0-1` (the registry does not support MODIFIED deltas) (AUTHZ-009).
- [x] 1.2 `trust.autoApproveAuthors` in the schema (default unset); docs (AUTHZ-009).
- [x] 1.3 Coordinator: approval by policy on `pull_request` opened/synchronize, with the live permission and the same-repository check; audit record (AUTHZ-009).
- [x] 1.4 `formal/approval`: policy approvals bound to a SHA, never for forks; TLC green (AUTHZ-009).
- [x] 1.5 Tests: own PR, new commit, fork, permission lost, unreadable permission (AUTHZ-009).
- [x] 1.6 Under `maintain`/`admin`, approve by policy only on `synchronize` (the sender is the pusher); opened, reopened and ready_for_review wait. Worker and coordinator; `formal/approval` models the head's writer and `MC_bug_policy_ready.cfg`; conformance drives a draft pushed by a collaborator, then marked ready (AUTHZ-009).

## 2. Preview origin patterns (DEPLOY-007)

- [x] 2.1 `Origin` pattern type for preview origins only; production patterns rejected (DEPLOY-007).
- [x] 2.2 Matching in discovery and redirects; one label, no suffix tricks (DEPLOY-007).
- [x] 2.3 Tests, including a real Pages response fixture (DEPLOY-007).

## 3. Unconfigured repository (DEPLOYOPS-011)

- [x] 3.1 Neutral check with a suggested configuration and the dashboard link (DEPLOYOPS-011).
- [x] 3.2 Tests: first PR after install, configured later (DEPLOYOPS-011).

## 4. init (CLI-008, CLI-009)

- [x] 4.1 Pages detection and the `trust` block (CLI-008).
- [x] 4.2 Secret generation in `init --cloudflare --run`, files mode 0600, nothing printed (CLI-009).
- [x] 4.3 Tests (CLI-008, CLI-009).

## 5. Deploy configuration (DEPLOYOPS-012)

- [x] 5.1 `yomorai deploy-config` and the local values file (DEPLOYOPS-012).
- [x] 5.2 `doctor` drift report (DEPLOYOPS-012).
- [x] 5.3 Tests (DEPLOYOPS-012).

## 6. Approval visible on the pull request (GH-006)

- [x] 6.1 The consolidated comment shows a waiting review with the SHA, the dashboard Approve link, the command and an approval checkbox; ticking it is an approval command by the person who ticked it (GH-006).
- [x] 6.2 Tests: created waiting, then approved; checkbox ticked by a maintainer, without permission, for a superseded SHA, by the App (GH-006).

## 7. Classification (CLASS-017, CLASS-018, CLASS-019)

- [x] 7.1 Verbatim text links from added or changed elements to intent items (CLASS-017).
- [x] 7.2 Model link proposals with quotes, verified before use; refused proposals recorded (CLASS-020).
- [x] 7.2a `models.linker` role (default gemma-4-26b-a4b), call site `intent_link` in the ledger, budget reservation and `maxOutputTokens`, refused-proposal rate in the evaluation sets (CLASS-020).
- [x] 7.2b Relevance ignores generic UI words, counts names only by whole words and never generated ones (digits, `__`), and judges a large container by its own text; the injection scenario says what the gate does (CLASS-020).
- [x] 7.3 Displacement explained by an intended element's height (CLASS-018).
- [x] 7.4 Production drift as inconclusive with the fix (CLASS-019).
- [x] 7.5 `formal/classification` updated; TLC green (CLASS-017, CLASS-018).
- [x] 7.6 Tests, including the trial's findings as a fixture (CLASS-017, CLASS-018, CLASS-019).

## 8. Discovery and reporting (DEPLOY-008, GH-007, GH-008)

- [x] 8.1 Static preview without `buildIdPath` rejected for hosted reviews, warned locally (DEPLOY-008).
- [x] 8.2 Dashboard URL defaults to the deployment's origin (GH-007).
- [x] 8.3 Capability-URL image crops in the comment; `report.commentImages` (GH-008).
- [x] 8.4 Tests (DEPLOY-008, GH-007, GH-008).
- [x] 8.5 The readable comment: verdict sentence, sections, viewports merged, model named once, plain diagnostics; the check's summary uses the same verdict (GH-009).
- [x] 8.6 Breadcrumb locations and element anchors from the DOM snapshot; links to the element on each deployment within the configured origins (GH-009).
- [x] 8.7 Tests: the trial's report as a reviewed fixture, text fragment encoding and fallbacks, added-only and removed-only, origins outside the configuration (GH-009).

## 9. Local reviews and setup page (CLI-010)

- [x] 9.1 Repository, branch, author and subject from git for local reviews (CLI-010).
- [x] 9.2 The setup page's token field shows no error before input (DEPLOYOPS-008).
- [x] 9.3 Tests (CLI-010).

## 10. Docs

- [x] 10.1 Self-hosting, configuration and quick start updated; the button's secret descriptions give the command.
