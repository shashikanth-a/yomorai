/**
 * Hand-maintained verification plan: which kinds of evidence each requirement
 * needs beyond a tagged acceptance test. Mirrors formal/README.md and the
 * critical mutation catalogue (VERIFY-005).
 */

export type Method = 'acceptance' | 'integration' | 'e2e' | 'model' | 'property' | 'mutation' | 'adversarial';

/** Requirement -> formal model and the invariants or properties that cover it. */
export const MODEL: Record<string, { model: string; module: string; checks: string[] }> = {
  'AUTHZ-001': { model: 'approval', module: 'Approval', checks: ['ExecImpliesApprovedSha'] },
  'AUTHZ-002': { model: 'approval', module: 'Approval', checks: ['ExecImpliesApprovedSha', 'ApprovalsOnlyForHead'] },
  'AUTHZ-003': { model: 'approval', module: 'Approval', checks: ['ApprovalsOnlyForHead'] },
  'AUTHZ-004': { model: 'approval', module: 'Approval', checks: ['ApproverHadPermission'] },
  'AUTHZ-007': { model: 'approval', module: 'Approval', checks: ['NoExecOnStaleApproval'] },
  'AUTHZ-009': {
    model: 'approval',
    module: 'Approval',
    checks: ['PolicyApprovalOnlyTrustedSameRepo', 'PolicyApprovalAuthorAndSenderTrusted', 'PolicyApprovalWriterTrusted', 'NoForkExecWithoutMaintainer'],
  },
  'AUTHZ-010': { model: 'approval', module: 'Approval', checks: ['ApproverHadPermission', 'ExecOnlyByPermittedApproval', 'ExecImpliesApprovedSha'] },
  'LIFE-019': { model: 'approval', module: 'Approval', checks: ['ExecOnlyByPermittedApproval', 'ApprovalsOnlyForHead', 'NoExecOnStaleApproval'] },
  'LIFE-001': { model: 'execution', module: 'Execution', checks: ['AtMostOneLive'] },
  'LIFE-002': { model: 'execution', module: 'Execution', checks: ['TerminalIsFinal'] },
  'LIFE-004': { model: 'execution', module: 'Execution', checks: ['AtMostOneExecPerTarget', 'AtMostOneLive'] },
  'LIFE-005': { model: 'execution', module: 'Execution', checks: ['RunningEventuallyTerminal'] },
  'LIFE-006': { model: 'execution', module: 'Execution', checks: ['NoStageAfterCancel'] },
  'LIFE-007': { model: 'execution', module: 'Execution', checks: ['NoPublishWhenStale'] },
  'LIFE-008': { model: 'execution', module: 'Execution', checks: ['CompletedStageNotReRun'] },
  'LIFE-015': { model: 'execution', module: 'Execution', checks: ['EditNotStale', 'EditKeepsVerdict', 'VerdictIsFinal'] },
  'BUDGET-002': { model: 'budget', module: 'Budget', checks: ['NoOpWithoutReservation', 'WithinBudget'] },
  'BUDGET-003': { model: 'budget', module: 'Budget', checks: ['WithinBudget', 'IdleHoldsNothing', 'ReservationsEventuallySettle'] },
  'BUDGET-005': { model: 'budget', module: 'Budget', checks: ['WithinBudget'] },
  'MODEL-007': { model: 'budget', module: 'ModelCalls', checks: ['ClassifyBeforeLinks', 'BoundRespected', 'EveryCallDecided'] },
  'BUDGET-011': { model: 'budget', module: 'Sessions', checks: ['NoDoubleMetering', 'SettledWithEntry', 'EveryAcquiredClosedAndMetered'] },
  'BUDGET-012': { model: 'budget', module: 'Sessions', checks: ['NoDoubleMetering', 'NoUnsettledAfterClose', 'MeteredUnderReservation'] },
  'BROWSER-018': { model: 'budget', module: 'Sessions', checks: ['NoOfferAfterDrain', 'NoReuseAcrossReviews', 'ForgottenNotOpen', 'EveryAcquiredClosedAndMetered'] },
  'BROWSER-006': { model: 'isolation', module: 'Isolation', checks: ['ContextSingleOwner', 'ContextDestroyedOnEnd'] },
  'BROWSER-009': { model: 'isolation', module: 'Isolation', checks: ['ContextSingleOwner', 'ContextDestroyedOnEnd', 'RunningEventuallyEnds'] },
  'AUTH-004': { model: 'isolation', module: 'Isolation', checks: ['NoSecretAcrossRepoEnv'] },
  'AUTH-006': { model: 'isolation', module: 'Isolation', checks: ['NoCookieOutsideOrigin'] },
  'CLASS-003': { model: 'classification', module: 'Classification', checks: ['ConfirmedNeedsCompleteEvidence', 'IntendedNeedsIntentRef', 'LabelIsFinal'] },
  'CLASS-004': { model: 'classification', module: 'Classification', checks: ['MissingEvidenceNotNegative'] },
  'CLASS-012': { model: 'classification', module: 'Classification', checks: ['DeterministicSeverityKept', 'DeterministicConfidence'] },
  'CLASS-013': { model: 'classification', module: 'Classification', checks: ['IntendedNeedsGroundedScopedItem', 'FailureIntendedOnlyByExplicitItem', 'InvariantRespected'] },
  'CLASS-015': { model: 'classification', module: 'Classification', checks: ['SeverityNotRaisedByModel'] },
  'CLASS-016': { model: 'classification', module: 'Classification', checks: ['InvariantRespected'] },
  'CLASS-023': { model: 'classification', module: 'Classification', checks: ['IntendedNeedsVerifiedCoverage', 'GapNotUnintended'] },
  'INTENT-009': { model: 'classification', module: 'Classification', checks: ['IntendedNeedsGroundedScopedItem'] },
  'INTENT-007': { model: 'classification', module: 'Classification', checks: ['IntendedNeedsGroundedScopedItem'] },
  'CLASS-009': { model: 'classification', module: 'Classification', checks: ['EnvironmentalNeedsCause'] },
  'CLASS-011': { model: 'classification', module: 'Classification', checks: ['ConfirmedNeedsCompleteEvidence'] },
  'PERF-004': { model: 'classification', module: 'Classification', checks: ['IncomparableNoPerfVerdict'] },
  'CLASS-017': { model: 'classification', module: 'IntentLink', checks: ['IntendedHasLink', 'NoLinkForFailure'] },
  'CLASS-018': { model: 'classification', module: 'IntentLink', checks: ['ConsequenceNeedsIntendedCause', 'IntendedHasLink'] },
  'CLASS-019': { model: 'classification', module: 'IntentLink', checks: ['DriftNotBlamed', 'MissingEvidenceNotNegative'] },
  'CLASS-020': { model: 'classification', module: 'IntentLink', checks: ['ModelLinkVerified', 'CallNeedsBudget', 'AtMostOneCall', 'ProposalsOnlyForOpen', 'SkippedCallIsGap', 'WithdrawnIsGap'] },
  'CLASS-021': { model: 'classification', module: 'IntentLink', checks: ['AggregateNeedsIntendedElements', 'ConsequenceNotFromModelLink', 'IntendedHasLink'] },
  'STORE-006': { model: 'cache', module: 'Cache', checks: ['NoStaleReuse', 'OnlyCompleteVerifiedReuse'] },
};

/** Requirement -> named critical mutation that the suite must kill. */
export const MUTATION: Record<string, string> = {
  'AUTHZ-001': 'remove-approval-validation',
  'AUTHZ-002': 'allow-unapproved-sha',
  'LIFE-007': 'allow-stale-publish',
  'LIFE-015': 'edit-changes-verdict',
  'BUDGET-002': 'skip-budget-reservation',
  'BROWSER-006': 'reuse-browser-session-across-prs',
  'RUNTIME-003': 'suppress-runtime-errors',
  'PERF-004': 'missing-perf-evidence-as-improvement',
  'CLASS-003': 'promote-inconclusive-to-confirmed',
  'CLASS-012': 'model-confidence-lowers-regression',
  'CLASS-013': 'unscoped-intent-excuses-failure',
  'LIFE-009': 'skip-webhook-signature-check',
  'SCEN-003': 'remove-production-guard',
  'MODEL-004': 'remove-prompt-redaction',
};

/** Capabilities whose acceptance evidence must include contract or integration tests. */
export const INTEGRATION = new Set(['deployment-discovery', 'github-reporting', 'self-hosted-deployment', 'evidence-storage', 'model-adapters', 'mcp-server', 'cli']);

/** Capabilities whose acceptance evidence must include browser end-to-end tests. */
export const E2E = new Set(['browser-execution', 'scenario-planning', 'review-dashboard', 'landing-site', 'test-authentication', 'performance-analysis', 'test-generation']);

/** Where evidence of each method lives. The report maps test files to methods with this. */
export const METHOD_LOCATIONS: Record<Exclude<Method, 'model' | 'mutation'>, string[]> = {
  acceptance: ['packages/', 'apps/', 'scripts/', 'verification/acceptance/', 'verification/traceability/', 'verification/benchmarks/'],
  integration: ['verification/contracts/', 'verification/conformance/'],
  e2e: ['verification/e2e/', 'apps/web/tests/', 'apps/landing/tests/', 'apps/sample-app/e2e/'],
  property: ['verification/model-based/'],
  adversarial: ['verification/adversarial/'],
};
