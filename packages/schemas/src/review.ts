import { z } from 'zod';
import { Environment, ErrorCode, Id, IsoTime, Permission, Sha } from './common.ts';
import { EvidenceGap } from './evidence.ts';
import { Finding } from './finding.ts';
import { IntentRecord } from './intent.ts';
import { Scenario } from './scenario.ts';

/** LIFE-002 */
export const ReviewState = z.enum(['pending_approval', 'queued', 'running', 'awaiting_human_auth', 'succeeded', 'failed', 'cancelled', 'superseded', 'budget_exhausted']);
export type ReviewState = z.infer<typeof ReviewState>;
export const TERMINAL_STATES: ReviewState[] = ['succeeded', 'failed', 'cancelled', 'superseded', 'budget_exhausted'];

/**
 * The durable stages of the review pipeline, in order (design D2). Test candidates follow the publication
 * (TESTGEN-005): they never change the verdict, so the pull request does not wait for them.
 */
export const STAGES = [
  'discover_deployments',
  'analyze_intent',
  'plan_scenarios',
  'execute_preview',
  'execute_production',
  'compare',
  'measure_performance',
  'describe_visual',
  'classify',
  'report',
  'publish',
  'generate_tests',
] as const;
export const StageName = z.enum(STAGES);
export type StageName = z.infer<typeof StageName>;

export const StageStatus = z.enum(['pending', 'running', 'succeeded', 'failed', 'skipped']);
export type StageStatus = z.infer<typeof StageStatus>;

/** LIFE-003 */
export const StageRecord = z.strictObject({
  stage: StageName,
  status: StageStatus,
  attempts: z.number().int().nonnegative(),
  startedAt: IsoTime.nullable(),
  endedAt: IsoTime.nullable(),
  errorCode: ErrorCode.nullable(),
  message: z.string().nullable(),
});
export type StageRecord = z.infer<typeof StageRecord>;

export const ReviewTarget = z.strictObject({
  repository: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
  prNumber: z.number().int().nonnegative(),
  baseSha: Sha,
  headSha: Sha,
});
export type ReviewTarget = z.infer<typeof ReviewTarget>;

/** An `owner/name` repository as GitHub spells it; also what local reviews record (CLI-010). */
export const RepositoryName = z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/);

/**
 * CLI-010: what a local review was run on, read from git: the branch (null on a detached HEAD) and the head
 * commit's subject (null without commits). It names the review where a pull request would; it is not intent.
 */
export const LocalSource = z.strictObject({
  branch: z.string().min(1).max(255).nullable(),
  subject: z.string().min(1).max(500).nullable(),
});
export type LocalSource = z.infer<typeof LocalSource>;

export const Approval = z.strictObject({
  id: Id,
  headSha: Sha,
  approver: z.string(),
  permission: Permission,
  /** `policy`: granted by `trust.autoApproveAuthors` (AUTHZ-009); `approver` is then the author whose live permission met it. */
  channel: z.enum(['comment', 'check_run', 'dashboard', 'cli', 'api', 'policy']),
  approvedAt: IsoTime,
  revokedAt: IsoTime.nullable().default(null),
});
export type Approval = z.infer<typeof Approval>;

export const Deployment = z.strictObject({
  environment: Environment,
  url: z.url(),
  provider: z.string(),
  deploymentId: z.string(),
  /** null when the provider does not report it (production only, DEPLOY-004). */
  sha: Sha.nullable(),
  source: z.string(),
  readyAt: IsoTime.nullable().default(null),
});
export type Deployment = z.infer<typeof Deployment>;

export const Review = z.strictObject({
  id: Id,
  target: ReviewTarget,
  state: ReviewState,
  /** `rerun`: a person asked again for the commit of a finished review; that review is kept as history (LIFE-019). */
  trigger: z.enum(['pull_request', 'command', 'cli', 'mcp', 'api', 'rerun']),
  createdAt: IsoTime,
  updatedAt: IsoTime,
  stages: z.array(StageRecord),
  approval: Approval.nullable(),
  supersededBy: Id.nullable().default(null),
  cancelReason: z.string().nullable().default(null),
  failure: z.strictObject({ code: ErrorCode, message: z.string(), stage: StageName.nullable() }).nullable().default(null),
  configVersion: z.string(),
  traceId: z.string(),
  isFork: z.boolean().default(false),
  author: z.string().default(''),
  /** True when results cover only part of what was planned. */
  partial: z.boolean().default(false),
  /**
   * DASH-011: the pull request's title from the event that created the review, kept current by later events of
   * the pull request, so a list of reviews needs no GitHub call. Absent on reviews created before it was kept.
   */
  prTitle: z.string().max(1024).optional(),
});
export type Review = z.infer<typeof Review>;

export const PerfComparisonVerdict = z.enum(['regression', 'improvement', 'within_noise', 'incomparable', 'not_measured']);
export type PerfComparisonVerdict = z.infer<typeof PerfComparisonVerdict>;

export const PerfComparison = z.strictObject({
  route: z.string(),
  formFactor: z.enum(['desktop', 'mobile']),
  provider: z.string(),
  metrics: z.array(
    z.strictObject({
      metric: z.string(),
      production: z.strictObject({ median: z.number().nullable(), spread: z.number().nullable(), values: z.array(z.number().nullable()) }),
      preview: z.strictObject({ median: z.number().nullable(), spread: z.number().nullable(), values: z.array(z.number().nullable()) }),
      delta: z.number().nullable(),
      threshold: z.number().nullable(),
      verdict: PerfComparisonVerdict,
      reason: z.string(),
    }),
  ),
});
export type PerfComparison = z.infer<typeof PerfComparison>;

/** `pending`: still running when the report was first published; the report is updated when it finishes (PERF-006). */
export const AnalysisStatus = z.enum(['completed', 'partial', 'failed', 'not_requested', 'skipped', 'pending']);

/** CLASS-020: one model link proposal and what code made of it. */
export const IntentLinkProposalRecord = z.strictObject({
  scenarioId: Id,
  findingId: z.string(),
  intentItemId: z.string(),
  quote: z.string(),
  elementRef: z.string(),
  model: z.string(),
  accepted: z.boolean(),
  /** Why code refused it, e.g. `quote_not_in_intent_item`; null when accepted. */
  reason: z.string().nullable(),
});
export type IntentLinkProposalRecord = z.infer<typeof IntentLinkProposalRecord>;

/** The consolidated result of a review (GH-002, DASH-003). */
/** GH-008: one stored crop, with the expiry its capability URL carries. */
export const CommentImageRef = z.strictObject({ evidenceId: Id, expiresAt: IsoTime });
export type CommentImageRef = z.infer<typeof CommentImageRef>;
export const CommentImages = z.strictObject({ findingId: Id, production: CommentImageRef.nullable(), preview: CommentImageRef });
export type CommentImages = z.infer<typeof CommentImages>;

export const ReviewReport = z.strictObject({
  reviewId: Id,
  target: ReviewTarget,
  generatedAt: IsoTime,
  deployments: z.array(Deployment),
  /** Whether production corresponds to the PR base (DEPLOY-004). */
  baseline: z.enum(['matches_base', 'differs_from_base', 'unknown']),
  intent: IntentRecord.nullable(),
  scenarios: z.array(Scenario),
  findings: z.array(Finding),
  evidenceGaps: z.array(EvidenceGap),
  performance: z.array(PerfComparison),
  categories: z.record(z.string(), z.strictObject({ status: AnalysisStatus, reason: z.string().optional() })),
  ignoredRuntimeEvents: z.array(z.strictObject({ message: z.string(), rule: z.string(), count: z.number().int() })).default([]),
  maskedRegions: z.array(z.strictObject({ route: z.string(), viewport: Id, selector: z.string(), reason: z.string() })).default([]),
  testCandidates: z.number().int().default(0),
  partial: z.boolean(),
  partialReasons: z.array(z.string()).default([]),
  conclusion: z.enum(['success', 'failure', 'neutral']),
  costUsd: z.number().nullable(),
  /** GH-005, LIFE-015: the verdict went out before the visual descriptions; one comment edit adds them. */
  pendingDescriptions: z.boolean().optional(),
  /** Informational notes that do not make the review partial, such as what vision could not describe (VISUAL-008). */
  notes: z.array(z.string()).optional(),
  /**
   * GH-008: masked crops of the affected region, per finding, stored as `image_crop` evidence that expires with
   * the screenshots it was cut from. Absent when `report.commentImages` is false or no crop could be made.
   */
  commentImages: z.array(CommentImages).optional(),
  /** GH-009: the configured origins of each environment; a link to a deployment is shown only within them. */
  allowedOrigins: z.strictObject({ production: z.array(z.string()), preview: z.array(z.string()) }).optional(),
  /** CLASS-020: every link a model proposed, with whether code verified it and, if not, why it was refused. */
  intentLinkProposals: z.array(IntentLinkProposalRecord).optional(),
  /**
   * CLASS-006: every model that answered a call in this review, once per task it answered for (from the spend
   * ledger), so the report names each model, the linker's included, even when its answer left no trace in a finding.
   */
  modelCalls: z.array(z.strictObject({ model: z.string(), task: z.enum(['intent', 'classify', 'visual', 'intent_link']) })).optional(),
});
export type ReviewReport = z.infer<typeof ReviewReport>;

/**
 * DASH-011, STORE-007: what a list of reviews shows of a report, stored with the report in the same statement so a
 * list reads one small row per review instead of every report.
 */
export const ReportSummary = z.strictObject({
  conclusion: ReviewReport.shape.conclusion,
  findings: z.strictObject({
    intended_change: z.number().int().nonnegative(),
    confirmed_regression: z.number().int().nonnegative(),
    unintended_change: z.number().int().nonnegative(),
    environmental_difference: z.number().int().nonnegative(),
    inconclusive: z.number().int().nonnegative(),
  }),
  /** Mean evidence completeness of the findings; 1 with no findings and no gaps; null with gaps only. */
  evidenceCompleteness: z.number().nullable(),
  costUsd: z.number().nullable(),
});
export type ReportSummary = z.infer<typeof ReportSummary>;

/** STORE-007: a summary as stored, with the generation of the report it was made from. */
export const StoredReportSummary = z.strictObject({ generatedAt: z.string(), summary: ReportSummary });
export type StoredReportSummary = z.infer<typeof StoredReportSummary>;

/** The one derivation of a report's summary, used when the report is stored and for reports stored before. */
export function summarizeReport(report: Pick<ReviewReport, 'findings' | 'evidenceGaps' | 'conclusion' | 'costUsd'>): ReportSummary {
  const findings: ReportSummary['findings'] = { intended_change: 0, confirmed_regression: 0, unintended_change: 0, environmental_difference: 0, inconclusive: 0 };
  for (const f of report.findings) findings[f.classification]++;
  const evidenceCompleteness = report.findings.length > 0 ? report.findings.reduce((sum, f) => sum + f.evidenceCompleteness, 0) / report.findings.length : report.evidenceGaps.length === 0 ? 1 : null;
  return { conclusion: report.conclusion, findings, evidenceCompleteness, costUsd: report.costUsd };
}

/**
 * CLI-007: a review that gives no assurance, because no scenario was compared in both environments while
 * something was to be compared: planned scenarios exist, or the review is partial (application files changed but
 * no scenario could be planned). A review with nothing to compare and nothing missing is not this.
 */
export function nothingCompared(report: Pick<ReviewReport, 'scenarios' | 'partial'>): boolean {
  return !report.scenarios.some((s) => s.status === 'compared') && (report.scenarios.length > 0 || report.partial);
}
