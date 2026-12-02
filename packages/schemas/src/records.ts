import { z } from 'zod';
import { Id, IsoTime } from './common.ts';
import { ScenarioStep } from './scenario.ts';

/** TESTGEN-002 */
export const TestCandidate = z.strictObject({
  id: Id,
  reviewId: Id,
  scenarioId: Id,
  name: z.string().min(1),
  route: z.string().startsWith('/'),
  preconditions: z.strictObject({
    viewport: Id,
    authProfile: Id.nullable(),
    seedSets: z.array(Id),
  }),
  steps: z.array(ScenarioStep),
  expectedOutcome: z.string().min(1),
  preservedBehaviour: z.string().min(1),
  evidenceRefs: z.array(Id).min(1),
  code: z.string().min(1),
  selfCheck: z.strictObject({
    status: z.enum(['passed', 'failed', 'not_run']),
    message: z.string().default(''),
  }),
  state: z.enum(['proposed', 'approved', 'rejected', 'exported', 'invalid']),
  decidedBy: z.string().nullable().default(null),
  decidedAt: IsoTime.nullable().default(null),
});
export type TestCandidate = z.infer<typeof TestCandidate>;

export const Meter = z.enum(['browser_seconds', 'perf_runner_seconds', 'model_input_tokens', 'model_output_tokens', 'storage_bytes']);
export type Meter = z.infer<typeof Meter>;

/** BUDGET-001 */
export const UsageEvent = z.strictObject({
  id: Id,
  reviewId: Id,
  meter: Meter,
  /** Provider or model the usage belongs to. */
  subject: z.string(),
  quantity: z.number().nonnegative(),
  unitPriceUsd: z.number().nonnegative(),
  priceTableDate: z.string(),
  costUsd: z.number().nonnegative(),
  at: IsoTime,
});
export type UsageEvent = z.infer<typeof UsageEvent>;

export const AuditAction = z.enum([
  'approval_granted',
  'approval_denied',
  'approval_revoked',
  'approval_invalidated',
  'execution_started',
  'execution_completed',
  'execution_failed',
  'review_cancelled',
  'review_superseded',
  'result_published',
  'publication_skipped',
  'credential_accessed',
  'config_changed',
  'navigation_blocked',
  'production_request_blocked',
  'webhook_rejected',
  'deployment_url_rejected',
  'test_candidate_approved',
  'test_candidate_rejected',
  'test_candidate_exported',
  'human_auth_requested',
  'human_auth_completed',
  'evidence_expired',
  'api_token_created',
  'api_token_revoked',
  // STORE-006, AUTHZ-008, CLASS-014
  'production_baseline_reused',
  'precapture_setting_changed',
  'precapture_executed',
  'memory_entry_created',
  'memory_entry_renewed',
  'memory_entry_removed',
  'memory_entry_refused',
  'noise_candidate_proposed',
  'noise_candidate_dismissed',
  // LIFE-019: a finished review's commit was reviewed again; the earlier review stays as history.
  'review_rerun',
]);
export type AuditAction = z.infer<typeof AuditAction>;

/** AUDIT-002. `seq`, `prevHash` and `hash` are assigned by the log (AUDIT-003). */
export const AuditRecord = z.strictObject({
  seq: z.number().int().positive(),
  timestamp: IsoTime,
  actor: z.strictObject({ type: z.enum(['user', 'github_app', 'system']), id: z.string() }),
  action: AuditAction,
  target: z.strictObject({
    repository: z.string().optional(),
    prNumber: z.number().int().optional(),
    sha: z.string().optional(),
    reviewId: z.string().optional(),
    executionId: z.string().optional(),
    subject: z.string().optional(),
  }),
  outcome: z.enum(['success', 'denied', 'failure']),
  reason: z.string(),
  prevHash: z.string(),
  hash: z.string(),
});
export type AuditRecord = z.infer<typeof AuditRecord>;
export type AuditInput = Omit<AuditRecord, 'seq' | 'prevHash' | 'hash' | 'timestamp'> & { timestamp?: string };
