/**
 * Named critical mutation catalogue (VERIFY-005).
 *
 * Each entry plants one realistic defect in a safeguard and names the tests
 * that must notice it. The runner (run.ts) applies an entry to a throw-away
 * copy of the repository, never to the working tree, and expects the listed
 * tests to fail there. Names are the ones `verification/traceability/plan.ts`
 * maps requirements to.
 *
 * `find` is an exact substring of `file` and must occur exactly once. When
 * the code moves, the runner fails loudly and the entry must be updated; a
 * mutation that no longer applies is never counted as killed.
 */

export interface Edit {
  /** Exact source substring; must occur exactly once in the file. */
  find: string;
  /** The defect that replaces it. */
  replace: string;
}

export interface Mutation extends Edit {
  name: string;
  requirement: string;
  description: string;
  /** Repository-relative path of the mutated file. */
  file: string;
  /**
   * Further edits of the same file, for safeguards that are deliberately
   * checked in more than one place: removing a single layer of a defence in
   * depth leaves behaviour unchanged, so the defect has to remove every layer.
   */
  also?: Edit[];
  /** Repository-relative test files expected to detect the defect. */
  tests: string[];
}

export const CATALOGUE: Mutation[] = [
  {
    name: 'remove-approval-validation',
    requirement: 'AUTHZ-001',
    description: 'startExecution accepts any review that has not finished and no longer validates its approval, so a review still waiting for a maintainer is reported as started.',
    file: 'packages/core/src/coordinator.ts',
    find: "if (review.state !== 'queued') return { ok: false, reason: 'not_queued:' + review.state };",
    replace: "if (isTerminal(review.state) || review.state === 'running') return { ok: false, reason: 'not_queued:' + review.state };",
    also: [
      {
        find: "if (!this.authorized(review)) {\n      this.transition(review, 'pending_approval', 'authorization_no_longer_valid');",
        replace: "if (!this.state.prs[String(review.target.prNumber)]) {\n      this.transition(review, 'pending_approval', 'authorization_no_longer_valid');",
      },
      {
        find: "this.transition(review, 'running', 'execution_started');",
        replace: "review.state = 'running';",
      },
      { find: "reason: 'approved_by:' + review.approval!.approver,", replace: "reason: 'approved_by:' + (review.approval?.approver ?? 'nobody')," },
    ],
    // approval.conformance.test.ts also detects this, but its shrinking assertion is not
    // deterministic, and a test that can fail unmutated cannot be evidence of a kill.
    tests: ['packages/core/src/coordinator.test.ts'],
  },
  {
    name: 'allow-unapproved-sha',
    requirement: 'AUTHZ-002',
    description: 'approve accepts the SHA of any commit the pull request was ever reviewed at instead of only its current head, so an approval naming an outdated commit authorizes the new head.',
    file: 'packages/core/src/coordinator.ts',
    find: 'if (!pr.headSha.startsWith(sha)) {',
    replace: 'if (!Object.values(this.state.reviews).some((r) => r.target.prNumber === pr.number && r.target.headSha.startsWith(sha)) && !pr.headSha.startsWith(sha)) {',
    tests: ['packages/core/src/coordinator.test.ts'],
  },
  {
    name: 'allow-stale-publish',
    requirement: 'LIFE-007',
    description: 'authorizePublication grants a permit to any review whose stages completed: it no longer refuses a review that is not running, whose head has moved, or whose authorization lapsed.',
    file: 'packages/core/src/coordinator.ts',
    find: "if (review.state !== 'running') return refuse('review_' + review.state);",
    replace: "if (review.state === 'pending_approval' || review.state === 'queued') return refuse('review_' + review.state);",
    also: [
      { find: 'if (pr.headSha !== review.target.headSha) {\n      // Defence in depth', replace: 'if (!pr.open) {\n      // Defence in depth' },
      {
        find: "if (!this.authorized(review)) {\n      this.cancelInternal(review, 'authorization_no_longer_valid', { type: 'system', id: 'orchestrator' });\n      this.changed();\n      return refuse('not_authorized');",
        replace:
          "if (!review.approval) {\n      this.cancelInternal(review, 'authorization_no_longer_valid', { type: 'system', id: 'orchestrator' });\n      this.changed();\n      return refuse('not_authorized');",
      },
    ],
    tests: ['packages/core/src/coordinator.test.ts', 'verification/model-based/execution.conformance.test.ts'],
  },
  {
    name: 'edit-changes-verdict',
    requirement: 'LIFE-015',
    description: 'authorizePublication no longer compares the conclusion of a later publication with the published verdict, so the comment edit (or a repeated verdict) may carry another conclusion.',
    file: 'packages/core/src/coordinator.ts',
    find: "if (verdict && !opts.interim && (verdict.conclusion !== undefined || opts.enrichment) && verdict.conclusion !== opts.conclusion) return refuse('verdict_changed');",
    replace: "if (verdict && !opts.interim && opts.conclusion === undefined && opts.enrichment) return refuse('verdict_changed');",
    tests: ['packages/core/src/coordinator.test.ts', 'verification/model-based/execution.conformance.test.ts'],
  },
  {
    name: 'skip-budget-reservation',
    requirement: 'BUDGET-002',
    description: 'reserve compares the request with the scope limit instead of with what remains, so reservations succeed however much is already committed or reserved.',
    file: 'packages/core/src/budget.ts',
    find: 'if (amount > remaining) {',
    replace: 'if (amount > s.limit) {',
    tests: ['packages/core/src/budget.test.ts', 'verification/model-based/budget.conformance.test.ts'],
  },
  {
    name: 'reuse-browser-session-across-prs',
    requirement: 'BROWSER-006',
    description:
      'The provider keeps one browser context and hands it to every execution instead of creating a fresh one and destroying it afterwards, so cookies and storage carry over between pull requests.',
    file: 'packages/browser/src/executor.ts',
    find: 'context = await b.newContext({',
    replace: 'context = (b as Browser & { pooledContext?: BrowserContext }).pooledContext ??= await b.newContext({',
    also: [{ find: 'await closeContext(context);', replace: 'void context;' }],
    tests: ['verification/model-based/isolation.conformance.test.ts', 'verification/e2e/browser.e2e.test.ts'],
  },
  {
    name: 'suppress-runtime-errors',
    requirement: 'RUNTIME-003',
    description:
      'Uncaught exceptions, unhandled rejections and console errors are no longer among the compared event types, so they are filed with guard-blocked events and never reported as introduced.',
    file: 'packages/analysis-runtime/src/compare.ts',
    find: "new Set<RuntimeEvent['type']>(['page_error', 'unhandled_rejection', 'console_error', 'console_warning',",
    replace: "new Set<RuntimeEvent['type']>(['console_warning',",
    tests: ['packages/analysis-runtime/src/compare.test.ts', 'verification/acceptance/analysis.test.ts'],
  },
  {
    name: 'missing-perf-evidence-as-improvement',
    requirement: 'PERF-004',
    description: 'A missing, failed or differently configured measurement is reported as an improvement on every metric instead of as incomparable.',
    file: 'packages/analysis-perf/src/compare.ts',
    find: "if (blocker !== null) return row('incomparable', blocker);",
    replace: "if (blocker !== null) return row('improvement', blocker);",
    tests: ['packages/analysis-perf/src/compare.test.ts', 'verification/acceptance/analysis.test.ts'],
  },
  {
    name: 'promote-inconclusive-to-confirmed',
    requirement: 'CLASS-003',
    description: "Incomplete evidence no longer forces inconclusive when a model proposes confirmed_regression; the model's label is accepted without comparable evidence from both environments.",
    file: 'packages/core/src/classification.ts',
    find: 'if (!complete) {',
    replace: "if (!complete && proposal?.classification !== 'confirmed_regression') {",
    also: [
      {
        find: 'if (o.deterministicFailure) {',
        replace: "if (o.deterministicFailure || (!complete && proposal?.classification === 'confirmed_regression')) {",
      },
    ],
    tests: ['packages/core/src/classification.test.ts', 'verification/model-based/classification.conformance.test.ts'],
  },
  {
    name: 'model-confidence-lowers-regression',
    requirement: 'CLASS-012',
    description:
      "A deterministic outcome takes the model's stated confidence when the model agrees, and CLASS-005 then lowers a high regression to medium on that confidence, below the default failOn.",
    file: 'packages/core/src/classification.ts',
    find: 'if (deterministicOutcome) confidence = DETERMINISTIC_CONFIDENCE;\n  else if (agreed) confidence = proposal!.confidence;',
    replace: 'if (agreed) confidence = proposal!.confidence;\n  else if (deterministicOutcome) confidence = DETERMINISTIC_CONFIDENCE;',
    also: [{ find: '(!deterministicOutcome && confidence < input.thresholds.minConfidenceForHigh)', replace: 'confidence < input.thresholds.minConfidenceForHigh' }],
    tests: ['verification/adversarial/gate-laundering.test.ts', 'verification/model-based/classification.conformance.test.ts'],
  },
  {
    name: 'unscoped-intent-excuses-failure',
    requirement: 'CLASS-013',
    description:
      'The gate accepts any matching intent item again: one naming no route and no category matches everything, and a deterministic failure no longer needs an item naming its category and route.',
    file: 'packages/core/src/classification.ts',
    find: "if (item.routes.length === 0 && item.categories.length === 0) return { ok: false, rule: 'intent_ref_unscoped' };",
    replace: '',
    also: [{ find: "if (o.deterministicFailure && (item.routes.length === 0 || item.categories.length === 0)) return { ok: false, rule: 'intent_ref_not_explicit_for_failure' };", replace: '' }],
    tests: ['verification/adversarial/gate-laundering.test.ts', 'verification/model-based/classification.conformance.test.ts'],
  },
  {
    name: 'skip-webhook-signature-check',
    requirement: 'LIFE-009',
    description: 'receiveWebhook computes the signature check and ignores its result, so a forged or unsigned delivery is parsed and accepted.',
    file: 'packages/github/src/webhooks.ts',
    find: 'if (!verified.ok) return { ok: false, status: 401, reason: verified.reason };',
    replace: 'void verified;',
    tests: ['verification/contracts/github.contract.test.ts'],
  },
  {
    name: 'remove-production-guard',
    requirement: 'SCEN-003',
    description: 'decideRequest applies the read-only rule to the preview environment instead of production, so state-changing requests reach production.',
    file: 'packages/browser/src/guard.ts',
    find: "if (policy.environment === 'production' && isMutating(request.method)",
    replace: "if (policy.environment !== 'production' && isMutating(request.method)",
    tests: ['packages/browser/src/guard.test.ts', 'verification/e2e/browser.e2e.test.ts'],
  },
  {
    name: 'remove-prompt-redaction',
    requirement: 'MODEL-004',
    description: 'guardRequest neither blocks a prompt that contains a configured secret value nor redacts its text parts; requests leave unchanged.',
    file: 'packages/ai/src/privacy.ts',
    find: 'if (texts.some((t) => redactor.containsSecret(t))) {',
    replace: 'if (texts.length === 0) {',
    also: [{ find: 'const out = redactor.redact(t);', replace: 'const out = t;' }],
    tests: ['verification/adversarial/model-privacy.test.ts'],
  },
];
