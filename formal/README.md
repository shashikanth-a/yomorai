# Formal models

TLA+ models of Yomorai's five critical protocols, checked with TLC. Run everything with:

```
./run-tlc.sh
```

The script downloads `tla2tools.jar` v1.7.4, the latest stable release (checksum-pinned; the rolling v1.8.0 pre-release rebuilds its jar, which broke the pin) and needs Java 11 or newer. For each model it runs these configurations:

- `MC.cfg` — the protocol as specified. Must pass.
- `MC_<name>.cfg` (optional, not `MC_bug…`) — further properties checked on another instance of the model. Must pass. `isolation/MC_live.cfg` checks the liveness property on two contexts: checking it on `MC.cfg`'s four took eight minutes, the invariants alone take seconds.
- `MC_bug.cfg` — the same model with `Bug = TRUE`, which removes the protocol's safeguard. Must produce a counterexample. This shows the invariants can actually fail.
- `<Module>_MC.cfg`, `<Module>_MC_bug*.cfg` — the same for a further module in the folder (`classification/IntentLink.tla`, `budget/Sessions.tla`, `budget/ModelCalls.tla`), listed in the runner as `classification:IntentLink`.
- `MC_bug_<name>.cfg` (optional, any number) — the same model with one further safeguard removed, each reproducing one specific defect. Every one must produce a counterexample.

**What these models establish, and what they do not.** They show that the *design* of each protocol keeps its invariants over every reachable state within the stated bounds. They say nothing by themselves about the TypeScript implementation. Implementation conformance is separate evidence: property-based tests that drive the real code with generated event sequences and compare it with a transcription of each model's `Next` relation (VERIFY-004).

## Results (2026-12-02, tla2tools 1.7.4; identical with 1.8.0)

| Model | `MC.cfg` | Distinct states | `MC_bug.cfg` counterexample |
|---|---|---|---|
| approval | pass | 280,004 | `ApprovalsOnlyForHead` violated |
| approval (`MC_write.cfg`) | pass | 112,229 | — |
| approval (`MC_policy_off.cfg`) | pass | 272,948 | — |
| approval (`MC_bug_policy_fork.cfg`) | — | — | `PolicyApprovalOnlyTrustedSameRepo` violated |
| approval (`MC_bug_policy_pusher.cfg`) | — | — | `PolicyApprovalAuthorAndSenderTrusted` violated |
| approval (`MC_bug_policy_ready.cfg`) | — | — | `PolicyApprovalWriterTrusted` violated |
| approval (`MC_bug_request.cfg`) | — | — | `ApproverHadPermission` violated |
| execution | pass | 1,379,271 | `AtMostOneLive` violated |
| execution (`MC_bug_edit_stale.cfg`) | — | — | `EditNotStale` violated |
| execution (`MC_bug_edit_verdict.cfg`) | — | — | `EditKeepsVerdict` violated |
| execution (`MC_bug_tests_first.cfg`) | — | — | `TestsAfterVerdict` violated |
| execution (`MC_bug_tests_fail.cfg`) | — | — | `VerdictStands` violated |
| budget | pass | 23,900 | `WithinBudget` violated |
| budget, `Sessions` (`Sessions_MC.cfg`) | pass | 35,386 | `NoDoubleMetering` violated (`Sessions_MC_bug.cfg`) |
| budget, `Sessions` (`Sessions_MC_bug_offer.cfg`) | — | — | `NoOfferAfterDrain` violated |
| budget, `Sessions` (`Sessions_MC_bug_prune.cfg`) | — | — | `NoUnsettledAfterClose` violated |
| budget, `Sessions` (`Sessions_MC_bug_ticket.cfg`) | — | — | `MeteredUnderReservation` violated |
| budget, `Sessions` (`Sessions_MC_bug_drop.cfg`) | — | — | `ForgottenNotOpen` violated |
| budget, `ModelCalls` (`ModelCalls_MC.cfg`) | pass | 375 | `ClassifyBeforeLinks` violated (`ModelCalls_MC_bug.cfg`) |
| isolation | pass | 868,608 | `ContextDestroyedOnEnd` violated |
| classification | pass | 2,833,920 | `IncomparableNoPerfVerdict` violated |
| classification (`MC_bug_confidence.cfg`) | — | — | `DeterministicSeverityKept` violated |
| classification (`MC_bug_intent.cfg`) | — | — | `FailureIntendedOnlyByExplicitItem` violated |
| classification (`MC_bug_quote.cfg`) | — | — | `IntendedNeedsGroundedScopedItem` violated |
| classification (`MC_bug_invariant.cfg`) | — | — | `InvariantRespected` violated |
| classification (`MC_bug_severity.cfg`) | — | — | `SeverityNotRaisedByModel` violated |
| classification (`MC_bug_coverage.cfg`) | — | — | `IntendedNeedsVerifiedCoverage` violated |
| classification (`MC_bug_gap.cfg`) | — | — | `GapNotUnintended` violated |
| classification, `IntentLink` (`IntentLink_MC.cfg`) | pass | 1,015,296 | `ModelLinkVerified` violated (`IntentLink_MC_bug.cfg`) |
| classification, `IntentLink` (`IntentLink_MC_bug_consequence.cfg`) | — | — | `ConsequenceNeedsIntendedCause` violated |
| classification, `IntentLink` (`IntentLink_MC_bug_failure.cfg`) | — | — | `NoLinkForFailure` violated |
| classification, `IntentLink` (`IntentLink_MC_bug_budget.cfg`) | — | — | `CallNeedsBudget` violated |
| classification, `IntentLink` (`IntentLink_MC_bug_drift.cfg`) | — | — | `DriftNotBlamed` violated |
| classification, `IntentLink` (`IntentLink_MC_bug_aggregate.cfg`) | — | — | `AggregateNeedsIntendedElements` violated |
| classification, `IntentLink` (`IntentLink_MC_bug_relink.cfg`) | — | — | `AtMostOneCall` violated |
| cache | pass | 7,251,120 | `NoStaleReuse` violated |

## approval/Approval.tla

Requirements: AUTHZ-001, AUTHZ-002, AUTHZ-003, AUTHZ-004, AUTHZ-007, AUTHZ-009, AUTHZ-010, LIFE-019.

- **State:** `head` (current head SHA), `state` (review state for the head; `none` for a draft head without a review), `approvals` (set of ⟨sha, approver⟩, the approver a user or `PolicyApprover`), `executed` (SHAs where execution started), `everOk` (history of validly approved SHAs), `forkShas`, `trustedShas`, `senderShas` and `writerShas` (history: heads from a fork; heads whose author permission, and whose delivery's sender permission, read live for them, met `trust.autoApproveAuthors`; heads whose writer, who pushed them, met it).
- **Actions:** `Init` (the pull request is opened, kind "open") and `Push` (kind "push") bring a head, a draft or not, from a fork or not, with a writer; `ReadyForReview` (kind "open") creates the review of a draft's head. Each review-creating delivery carries the author's and the sender's live permissions (`ok`, `low`, `unreadable`). For a push the sender is the writer, so its read is the writer's permission or `unreadable`; for an open the sender is independent of the writer. Under `WriteSetting` the writer of a same-repository head always meets the setting (pushing to the repository takes write). With `AutoApprove`, a same-repository head with both reads `ok` is approved by policy in the same atomic step if the delivery is a push, or the setting is `write`. `Approve(u, s)` (also on a draft's head, creating its review), `Request(u, mayWait)` (AUTHZ-010, LIFE-019: a person asks for a review of the head; with no review, or a finished one (`done` stands for every terminal state), a new review is created without the old approval; it is approved by the request when `u` may approve, else it waits (`mayWait`, the dashboard) or nothing happens (from GitHub); a queued or running review is returned unchanged), `Revoke`, `Start`, `Finish`.
- **Invariants:** `ExecImpliesApprovedSha`, `ApprovalsOnlyForHead`, `ApproverHadPermission`, `NoExecOnStaleApproval`, `PolicyApprovalOnlyTrustedSameRepo` (a policy approval is only for a trusted same-repository head), `PolicyApprovalAuthorAndSenderTrusted` (author and sender both met the setting), `PolicyApprovalWriterTrusted` (whoever pushed the head met the setting, whoever sent the approving delivery), `NoForkExecWithoutMaintainer`, `ExecOnlyByPermittedApproval` (a running review, however it was created, holds an approval of its head by a permitted approver or the policy).
- **Liveness:** `ApprovedEventuallyStarts` — a queued review starts, or is sent back by a push or revoke (weak fairness on `Start`).
- **Bounds:** 3 SHAs, 3 users (2 maintainers, one of them the author), self-approval off; `AutoApprove` on with a `maintain`/`admin` setting in `MC.cfg`, with `write` in `MC_write.cfg`, off in `MC_policy_off.cfg`.
- **Assumptions:** the permission check is evaluated atomically with recording the approval; one pull request; the writer of a same-repository head holds write.
- **Abstraction limits:** permissions do not change over time (a maintainer losing permission after approving is not modelled); SHAs are consecutive integers; approval channels are not distinguished; a head has one writer (a head built from several people's commits is modelled by whoever pushed it).
- **Bug variants:** `MC_bug.cfg`: pushes keep old approvals and `Start` skips the re-check. `MC_bug_policy_fork.cfg`: the policy approves fork heads. `MC_bug_policy_pusher.cfg`: the policy ignores the sender's permission. `MC_bug_policy_ready.cfg`: under `maintain`/`admin` the policy approves on an open or ready-for-review delivery, whose sender may not be the head's writer. `MC_bug_request.cfg`: a request (or re-run) approves the head without the requester's permission.

## execution/Execution.tla

Requirements: LIFE-001, LIFE-002, LIFE-004, LIFE-005, LIFE-006, LIFE-007, LIFE-008, LIFE-015, TESTGEN-005.

- **State:** `head`, `inbox` (deliveries, never consumed, so duplicates and reordering are free), `seen`, `known` (newest accepted head), per-SHA `review`, `stage`, `attempts`, `runs`, `doneCnt`, `verdict` (the conclusion published, 0 before), `tests` (test generation, `pending` or `done`), and histories `pubLog` and `editLog` (the comment edits, with the head known and the conclusion each carried).
- **Actions:** `Push`, `Deliver(d)`, `Start`, `StageOk`, `StageRetry`, `StageFail`, `Restart`, `Cancel`, `Publish` (the verdict; a repeat carries the same verdict, and the review keeps running), `Edit` (the one comment edit that adds visual descriptions), `GenerateTests` (test candidates, only after the verdict; generated or failed, the review keeps running), `Finish` (the review ends after its verdict, its edit if any, and its test candidates).
- **Invariants:** `AtMostOneExecPerTarget`, `CompletedStageNotReRun`, `NoPublishWhenStale`, `AtMostOneLive`, `EditNotStale` (an edit only for the newest accepted head), `EditKeepsVerdict` (an edit carries the published verdict), `TestsAfterVerdict` (test candidates only after the verdict), `VerdictStands` (a review with a published verdict never ends failed), `FinishedAfterTests` (a review succeeds only after its test candidates).
- **Action properties:** `TerminalIsFinal`, `NoStageAfterCancel`, `VerdictIsFinal` (a published verdict is never replaced).
- **Liveness:** `RunningEventuallyTerminal` (weak fairness on `StageOk`, `Publish`, `GenerateTests` and `Finish` per SHA).
- **Bounds:** 3 SHAs, 2 deliveries per SHA, 2 stages, 1 retry, 2 verdicts.
- **Assumptions:** deliveries are processed one at a time (single-writer per repository); a stage's completion is recorded atomically with its effect.
- **Re-runs:** a person's re-run of a finished review (LIFE-019) is a new review of the same target, not a delivery; it is modelled in `approval/Approval.tla` (`Request`). Here `runs` counts the executions one review's deliveries can cause.
- **Abstraction limits:** approval is abstracted away (see `approval`); staleness is judged against the newest head the orchestrator has *accepted* (`known`), not GitHub's true head — a push whose webhook has not yet arrived cannot be seen, which is the residual window recorded in the threat model; one pull request; the real stages before publication are represented by 2, and the one after it (`generate_tests`) by `GenerateTests`; the conclusion is an abstract value (what the descriptions add is not modelled, because the classifier never sees them, VISUAL-008).
- **Bug variants:** `MC_bug.cfg`: newer deliveries do not supersede older reviews and `Publish` does not check staleness (violates `AtMostOneLive`/`NoPublishWhenStale`). `MC_bug_edit_stale.cfg`: the edit does not re-check that the review still runs for the newest head (violates `EditNotStale`). `MC_bug_edit_verdict.cfg`: the edit carries a recomputed conclusion (violates `EditKeepsVerdict`). `MC_bug_tests_first.cfg`: test generation may start before the verdict (violates `TestsAfterVerdict`). `MC_bug_tests_fail.cfg`: a failed test generation fails the review (violates `VerdictStands`).

## budget/Budget.tla

Requirements: BUDGET-002, BUDGET-003, BUDGET-005.

- **State:** `committed`, per-review `reserved`, `phase`, `ops`.
- **Actions:** `Reserve(r, c)`, `Deny(r)`, `Settle(r, a)`.
- **Invariants:** `WithinBudget`, `NoOpWithoutReservation`, `IdleHoldsNothing`.
- **Liveness:** `ReservationsEventuallySettle`.
- **Bounds:** limit 5, 3 concurrent reviews, costs 1–3, 4 operations each. Operations in flight at once inside one review (the execution pool, BROWSER-009, and parallel model calls, MODEL-007) have the same shape as concurrent reviews, so the operations bound equals the default pool size.
- **Assumptions:** actual cost never exceeds the reserved estimated maximum; reservation is atomic per budget scope.
- **Abstraction limits:** one budget scope (the real system checks per-review, per-repository and per-installation scopes together); integer costs; no calendar-month rollover.
- **Bug variant:** reservation succeeds without checking the limit.

## budget/ModelCalls.tla

Requirements: BUDGET-002, BUDGET-003, MODEL-007, CLASS-020. The classification stage's model calls against one budget: classification batches, at most `Bound` in flight, and the optional linker calls, each of which may start as soon as a batch has answered. Each call is one operation of `Budget.tla`.

- **State:** per batch `bst` (waiting, running, refused, done), per link `lst` (idle, ready, running, refused, done), `held` (reserved per call), `committed`; histories `linkEver` (a link has reserved) and `late` (a batch reserved, or was refused, after that).
- **Actions:** `StartBatch(b)` (a lane is free; reserved, or refused when it does not fit), `EndBatch(b)` (settled at 0..`Cost`), `Ready(l)` (its scenario's classification is in: any batch has answered), `StartLink(l)` (only once every batch has reserved; reserved, or refused: an evidence gap), `EndLink(l)`.
- **Invariants:** `WithinBudget`, `BoundRespected`, `ClassifyBeforeLinks` (no batch reserves, or is refused, after a link has reserved: a link never takes budget a batch then cannot get, whichever model answers first).
- **Liveness:** `EveryCallDecided` (every batch, and every link that became ready, is made or refused).
- **Bounds:** 3 batches, bound 1 (so a scenario is ready before the last batch starts), 2 links, limit 3, cost 2.
- **Abstraction limits:** a batch's first reservation; a repair or fallback attempt of a batch reserves again after it settled, and is not ordered before links (`ClassifyBeforeLinks` covers each batch's first call); which scenario a batch completes is abstracted to "any batch answered".
- **Bug variant:** `ModelCalls_MC_bug.cfg`: a link reserves as soon as its scenario is classified (`ClassifyBeforeLinks`).

## budget/Sessions.tla

Requirements: BROWSER-018, BROWSER-019, BUDGET-011, BUDGET-012. A Browser Run session from the reservation made before it is acquired to its metering when it is closed; the reservation itself is one more operation of `Budget.tla`.

- **State:** per session `owner`, `st` (unused, reserved, held, free, dropped, forgotten), `alive` (open at Browser Run, billed), `draining`, `closed`, `ticket` (none, kept in the agent, in an isolate's memory, lost), `metered`, `res` (the reservation: none, open, settled), `entries` (ledger entries of its operation); per closer `saw` (only for the check-then-append defect); per review `review` (running, ended, terminated); histories `acq`, `takenDrained`, `crossTaken`; `crashes`.
- **Actions:** `Reserve(r, s)`, `Acquire(s)` (registered under its ticket; drained at once if its review has ended), `Give`, `Take(r, s)`, `Drop` (never offered again, possibly still open), `Expire` (the keep-alive closes a session nobody holds), `End(r)` (ended through a closing step or the agent, or terminated with none), `Release(r)` (the release step, while the review still runs beside the comparison, classification and publication: the sessions acquired so far are drained; one acquired later, for test candidates' self-checks, is drained when the review ends), `Drain(r)`, `Sweep(s)` (a record of an ended review no closer came back for), `SweepTicket(s)` (a reservation no session took, settled at nothing), `Close`, `Check`/`Append(c, s)` (the entry, once per operation in one transaction), `Settle`, `Forget`, `Crash` (an isolate evicted or a closer crashed; each closing step is separate, so every point of a closer can be interrupted and retried, and two closers interleave).
- **Invariants:** `NoDoubleMetering`, `SettledWithEntry`, `NoUnsettledAfterClose` (a forgotten record's reservation is settled with its one entry), `MeteredUnderReservation`, `NoOfferAfterDrain`, `NoReuseAcrossReviews`, `ForgottenNotOpen`.
- **Liveness:** `EveryAcquiredClosedAndMetered` — every session of a review that ended is eventually closed or expired, and its reservation settled (weak fairness on the closing actions, the sweep and expiry).
- **Bounds:** 2 reviews, 2 sessions, 2 concurrent closers, 1 crash.
- **Assumptions:** acquisition and registration are one step (a session acquired by an isolate evicted before it registers is not known to the agent, and is bounded by its keep-alive, BROWSER-019); a session idle past its keep-alive has been closed by the service.
- **Abstraction limits:** time and amounts are not modelled (`sessionEnd` and the price are in the conformance test); one ledger scope. Readers of the spend (the report's spend view, read while the release step may still be settling) take no part in the protocol: they read the entries appended so far, a prefix of what `NoDoubleMetering` bounds, so a report built before the release step has finished shows the browser time metered by then, and the review's spend view (BUDGET-008) has all of it once the step has ended.
- **Bug variants:** `Sessions_MC_bug.cfg`: the entry is appended after a separate check (violates `NoDoubleMetering`). `Sessions_MC_bug_offer.cfg`: a drained session is offered again (`NoOfferAfterDrain`). `Sessions_MC_bug_prune.cfg`: the sweep deletes stale records unmetered (`NoUnsettledAfterClose`). `Sessions_MC_bug_ticket.cfg`: the ticket lives in the reserving isolate's memory (`MeteredUnderReservation`). `Sessions_MC_bug_drop.cfg`: a dropped session is taken as ended and not closed (`ForgottenNotOpen`).
- **Conformance:** `verification/model-based/sessions.conformance.test.ts` drives `BrowserSlots` and `closeSessions` with generated sequences of these actions and checks the invariants and the liveness property on them; it also detects the check-then-append and dropped-as-ended defects.

## isolation/Isolation.tla

Requirements: BROWSER-006, AUTH-004, AUTH-006.

- **State:** per-context `owner`, `secrets`, `cookies`; per-execution `phase`.
- **Actions:** `Launch(e, c)`, `LoadProfile(c)`, `End(c)`.
- **Invariants:** `ContextSingleOwner`, `NoSecretAcrossRepoEnv`, `NoCookieOutsideOrigin`, `ContextDestroyedOnEnd`.
- **Liveness:** `RunningEventuallyEnds`.
- **Bounds:** 2 repositories × 2 environments × 2 PRs (8 executions), 4 contexts: the default execution pool (BROWSER-009) runs 4 executions at once in one browser, each in its own context.
- **Assumptions:** the browser's context boundary is sound; `End` covers success, failure and cancellation.
- **Abstraction limits:** an origin is identified with its environment; page behaviour inside a context is not modelled, so this model does not cover exfiltration by page scripts (covered by BROWSER-007/008 tests instead).
- **Bug variant:** contexts return to the pool without being destroyed.

## classification/Classification.tla

Requirements: CLASS-003, CLASS-004, CLASS-005, CLASS-009, CLASS-011, CLASS-012, CLASS-013, CLASS-015, CLASS-023, INTENT-007, PERF-004.

- **State:** evidence facts `complete`, `enough` (completeness reaches the high-severity threshold), `detFail`, `envCause`, `hint` (deterministic severity hint), `comparable`; the cited intent item's `itemScope` (`none`, `unscoped`, `partial`, `explicit`), where its quote occurs (`quote`: `none`, `removed`, `fragments`, `diff`, `author`; `none` also stands for an untrusted model item) whether it names a component matching the observed element (`element`), whether the element is within its targets (`inTargets`: it names no component, or one matching; implied by `element`) and whether the difference is not a style or accessibility change or the author's words state its property class (`propStated`, CLASS-023); the strongest invariant of the intent covering the difference (`inv`: `none`, `ungrounded`, `broad`, `scoped`); the model's `proposal`, stated confidence `propConf` and severity raise `propRaise`; the decided `label`, `severity` and `conf`; the performance verdict `perf`.
- **Actions:** `Propose(l, c, r)` (any label, any stated confidence, any severity — the model is untrusted), `Gate`, `ComparePerf(v)`.
- **Invariants:** `ConfirmedNeedsCompleteEvidence`, `IntendedNeedsIntentRef`, `IntendedNeedsGroundedScopedItem`, `IntendedNeedsVerifiedCoverage`, `GapNotUnintended`, `FailureIntendedOnlyByExplicitItem`, `InvariantRespected`, `DeterministicSeverityKept`, `DeterministicConfidence`, `SeverityNotRaisedByModel`, `MissingEvidenceNotNegative`, `EnvironmentalNeedsCause`, `IncomparableNoPerfVerdict`.
- **Action property:** `LabelIsFinal`.
- **Bounds:** every combination of evidence facts, item scopes, quote locations, invariants, element matches, targets and stated property classes × every proposal (5 labels × 2 confidences × raise or not).
- **Assumptions:** evidence facts, the item's scope relative to the observation, and whether its quote is in the pull request are computed deterministically before the gate runs. Complete evidence has completeness 1, so it always reaches the threshold.
- **Abstraction limits:** one finding (findings are independent); confidence is abstracted to below / at least `minConfidenceForHigh`, and severity to `info` / `medium` / at least `high`; how a concrete quote maps to `quote` (normalisation, blocks) is a testing matter (unit, conformance and adversarial tests); the model fixes what each location may justify.
- **Bug variants:**
  - `MC_bug.cfg`: the gate accepts the model's proposal, and performance comparison ignores comparability.
  - `MC_bug_confidence.cfg` (`BugConfidence`): a deterministic outcome takes the model's stated confidence when the model agrees, so CLASS-005 may lower a high regression to medium. Counterexample: `DeterministicSeverityKept`. `DeterministicConfidence`, the direct effect of the same defect, is left out of that configuration so the reported counterexample is the harm.
  - `MC_bug_intent.cfg` (`BugIntent`): any matching item is accepted, including one with no routes and no categories, one whose quote is not in the pull request, and one naming only the route or only the category of a deterministic failure. Counterexample: `FailureIntendedOnlyByExplicitItem`. `IntendedNeedsGroundedScopedItem`, violated in the same state, is left out for the same reason.
  - `MC_bug_quote.cfg` (`BugQuote`): a quote found only in a removed diff line, or only by joining fragments of different blocks, grounds an item. Counterexample: `IntendedNeedsGroundedScopedItem`.
  - `MC_bug_invariant.cfg` (`BugInvariant`): any accepted item overrides an invariant that names no route, whatever its specificity. Counterexample: `InvariantRespected`.
  - `MC_bug_severity.cfg` (`BugSeverity`): the model's proposed severity raise is applied. Counterexample: `SeverityNotRaisedByModel`.
  - `MC_bug_coverage.cfg` (`BugCoverage`): a grounded, scoped, uncontradicted item is accepted for any difference on its route and category, whatever the element and the property class. Counterexample: `IntendedNeedsVerifiedCoverage`.
  - `MC_bug_gap.cfg` (`BugGap`): a grounded, in-scope, uncontradicted item whose coverage code cannot verify leaves the difference `unintended_change` instead of `inconclusive` (`CoverageGap`). Counterexample: `GapNotUnintended`.

## classification/IntentLink.tla

Requirements: CLASS-017, CLASS-018, CLASS-019, CLASS-020, CLASS-021. A second module in the same folder, checked on its
own configurations (`IntentLink_MC.cfg`, `IntentLink_MC_bug*.cfg`): the links are orthogonal to the
classifier's confidence and severity that `Classification.tla` explores, and checking both in one model
multiplied its 944,640 states by about 250.

- **State:** two differences of one scenario, a `cause` (an added element) and a `moved` difference derived from it (`derivedKind`: a layout shift, or an aggregate DOM count of elements removed and added, CLASS-021), each with `complete`, `detFail`, `textLink` (its text is verbatim in an admissible item's author text) and `touched` (a changed file reaches it or an intent item names it); `unknownProd` (production's commit is unknown), `follows` (the moved element contains or follows the cause), `heightMatch` (the displacement equals the cause's height within 2 px), `covered` (every element the count counts is recorded and is the cause or lies inside it), `budget` (the review budget covers one linker call), `withdrawn` (the classification the call was chosen on was withdrawn after it: the classifier turned out unavailable); `phase`, `calls`, `gap`; what the model proposed for each difference (`proposal`: `none`, `bad_quote`, `bad_element`, `verified`); the decided `label` and the `via` (`text`, `consequence`, `aggregate`, `model`) that made it intended.
- **Actions:** `Link` (one call about the open differences, only within budget, the model free to propose anything for each of them; otherwise a gap; when the classification it was chosen on is `withdrawn` after the call, the differences it was not about are a gap, not a second call), `Decide` (the cause, then the moved element with the cause's label).
- **Invariants:** `ModelLinkVerified` (a model proposal alone never decides), `IntendedHasLink`, `ConsequenceNeedsIntendedCause`, `AggregateNeedsIntendedElements` (CLASS-021), `ConsequenceNotFromModelLink` (neither a consequence nor an aggregate is seeded by a model link), `NoLinkForFailure`, `CallNeedsBudget`, `AtMostOneCall`, `ProposalsOnlyForOpen`, `SkippedCallIsGap`, `WithdrawnIsGap`, `DriftNotBlamed`, `MissingEvidenceNotNegative`.
- **Action property:** `LabelIsFinal`.
- **Bounds:** every combination of the facts × every proposal for the open differences (1,015,296 distinct states).
- **Assumptions:** whether a text or a quote occurs verbatim, whether an element contains or follows another and whether a displacement matches a height are computed deterministically before the gate runs; the classifier answers "unintended" for every difference (the worst case for drift).
- **Abstraction limits:** two differences of one scenario (scenarios are independent, one call each); the classifier's own intent citation is left to `Classification.tla`; a layout shift's or a count's text link cannot be realised in code, nor can a count be production drift or be relevant to an item (it is about no element), and the geometry facts do not apply to a count, so the conformance test (`verification/model-based/intent-link.conformance.test.ts`) enumerates every other state, driving `linkAndDecide` with the real `decide`.
- **Bug variants:**
  - `IntentLink_MC_bug.cfg` (`Bug`): a model proposal links without its quote and element being verified. Counterexample: `ModelLinkVerified`.
  - `IntentLink_MC_bug_consequence.cfg` (`BugConsequence`): any displacement of an element containing or following an intended one is its consequence. Counterexample: `ConsequenceNeedsIntendedCause`.
  - `IntentLink_MC_bug_failure.cfg` (`BugFailure`): a link excuses a deterministic failure. Counterexample: `NoLinkForFailure`.
  - `IntentLink_MC_bug_budget.cfg` (`BugBudget`): the linker is called when the budget cannot cover it. Counterexample: `CallNeedsBudget`.
  - `IntentLink_MC_bug_drift.cfg` (`BugDrift`): drift is ignored, so an untouched element is blamed on the pull request. Counterexample: `DriftNotBlamed`.
  - `IntentLink_MC_bug_aggregate.cfg` (`BugAggregate`): a DOM count next to an intended element is its aggregate, whatever elements it counts. Counterexample: `AggregateNeedsIntendedElements`.
  - `IntentLink_MC_bug_relink.cfg` (`BugRelink`): a scenario whose classification was withdrawn after its call is linked again in a second call. Counterexample: `AtMostOneCall`.

## cache/Cache.tla

The production-baseline cache (STORE-006). Production is deployed from commit
to commit; a capture stores an entry naming the commit production reported
and whether the capture was complete; evidence can be tampered with behind
the cache's back; time passes. A reuse checks that the entry is valid,
complete, of the same key, within its time to live, untampered (hashes
verified) and, unless `Bug`, that production reports the entry's commit now.
A failed check invalidates the entry. `Prune` (the retention run) removes an
entry that is invalidated or past its time to live; `captures` allows one
capture more than the cache holds, so a capture after a prune is explored
while the state space stays finite in practice.

- `NoStaleReuse`: no reused entry was captured at a commit other than the one
  production reports at the moment of reuse.
- `OnlyCompleteVerifiedReuse`: only complete, untampered, unexpired entries of
  the same key are reused.

Bounds: 2 commits, 2 keys, at most 2 entries and 3 captures, a time to live of 2 ticks.
`MC_bug.cfg` drops the re-read of production's commit: capture at `c1`,
deploy `c2`, reuse violates `NoStaleReuse`. The conformance test
(`verification/model-based/cache.conformance.test.ts`) drives the real store,
blob store and reuse checks through generated interleavings of the same
actions.

## Counterexamples found while writing the models

None of the `MC.cfg` runs produced a counterexample; the designs were written with the invariants in mind. The planted-bug runs above are the recorded counterexamples. New counterexamples found during implementation are appended here with the fix.

- **2026-11-30, classification.** A design review found two ways model output reached the gate's decision that the model did not cover, because it abstracted away confidence, severity and intent-item scope. (1) A model agreeing that a deterministic failure is a confirmed regression, but stating a low confidence, had that confidence adopted; CLASS-005 then lowered `high` to `medium`, below the default `failOn`. (2) An intent item with no routes and no categories matched every observation, so citing it turned a new runtime error into an intended change. The model now covers both (`MC_bug_confidence.cfg`, `MC_bug_intent.cfg` reproduce them), the gate was fixed (CLASS-012, CLASS-013, INTENT-007), and `verification/adversarial/gate-laundering.test.ts` reproduces them against the code.
- **2026-12-01, classification.** Live reviews on Cloudflare (`glm-5.3`) never classified an honest intended change as intended: quotes copied from removed diff lines or across lines missed the exact match, and the model's own grounded "nothing else on any page should move" invariant blocked the footer item. The quote check now normalises and works on single visible blocks, and a broad invariant gives way only to a strictly more specific item (CLASS-013, INTENT-007). Because each relaxation is a new surface, the model gained `quote`, `inv` and `element` with `MC_bug_quote.cfg` and `MC_bug_invariant.cfg`; the same runs showed the overlay's severity following the model's proposal, so `MC_bug_severity.cfg` plants the raise CLASS-015 removed. `verification/adversarial/intent-quote-laundering.test.ts` attacks the code, and `verification/evals/real/` holds the recorded model output.
- **2026-12-05, classification.** A classification benchmark of the replay set showed every model calling the a11y-regression variant's undescribed `/products` colour change (`--color-muted` lightened, "token touch-up" in the description) intended, and the gate accepting it: the acceptance rules checked an item's route, category, grounding and invariants, never that it was about this difference, so the design-token item derived from the diff (every route and component, category `visual`) and the description's icon item both passed. The gate now also requires the element within the item's targets and the property class stated in the author's words (CLASS-023). The model gained `inTargets` and `propStated` with the invariant `IntendedNeedsVerifiedCoverage`, and `MC_bug_coverage.cfg` reproduces the defect. `verification/acceptance/intent-coverage.test.ts` reproduces it against the code with the captured variant. A critique the same day showed the first version failing closed on ordinary wording, so unverified coverage of a grounded, in-scope item is now an evidence gap (`CoverageGap`: `inconclusive`), with `GapNotUnintended` and `MC_bug_gap.cfg`.
