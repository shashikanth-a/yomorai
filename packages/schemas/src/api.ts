import { z } from 'zod';
import { IsoTime, type ApiError, type Permission } from './common.ts';
import type { RepoConfig } from './config.ts';
import type { EvidenceGap, EvidenceItem } from './evidence.ts';
import type { Finding } from './finding.ts';
import type { IntentRecord } from './intent.ts';
import type { AuditRecord, TestCandidate } from './records.ts';
import type { Deployment, Review, ReviewReport } from './review.ts';
import type { Scenario } from './scenario.ts';

/**
 * The HTTP API of a Yomorai deployment. One implementation (packages/api)
 * serves the Cloudflare Worker and the local server started by `yomorai serve`;
 * the dashboard, the CLI's remote mode and the MCP server's remote mode are
 * its clients.
 *
 * Conventions
 * - JSON everywhere except evidence content and exports.
 * - Errors: HTTP status + `ApiError` body `{ code, message, retryable, details? }`.
 *   401 not signed in, 403 `not_authorized`, 404 `not_found`, 409 conflicts,
 *   422 `invalid_input` / `invalid_config`, 503 `schema_out_of_date`.
 * - Authentication: a session cookie (dashboard, GitHub sign-in) or
 *   `Authorization: Bearer <api token>` (CLI, MCP). Every request is checked
 *   server-side against the caller's live repository permission (DASH-001).
 * - Repository paths use `:owner/:repo`.
 *
 * Routes (method path -> response type; body type where there is one)
 *
 *   GET    /healthz                                   -> { ok: true, schema: { current, expected, upToDate } }
 *   GET    /api/me                                    -> MeResponse
 *   GET    /api/repos                                 -> RepositorySummary[]
 *   GET    /api/repos/:owner/:repo                    -> RepositoryDetail
 *   GET    /api/repos/:owner/:repo/config             -> ConfigResponse
 *   PUT    /api/repos/:owner/:repo/config             -> ConfigResponse            body PutConfigRequest   (maintainer)
 *   POST   /api/repos/:owner/:repo/config/validate    -> ValidateConfigResponse    body PutConfigRequest
 *   GET    /api/repos/:owner/:repo/reviews            -> Page<ReviewSummary>       query pr, state, cursor, limit
 *   POST   /api/repos/:owner/:repo/reviews            -> StartReviewResponse       body StartReviewRequest (write)
 *   GET    /api/reviews/:id                           -> ReviewDetail
 *   GET    /api/reviews/:id/findings                  -> Finding[]
 *   GET    /api/reviews/:id/findings/:findingId       -> FindingDetail
 *   GET    /api/reviews/:id/evidence                  -> EvidenceView[]
 *   GET    /api/reviews/:id/events                    -> text/event-stream of ReviewEvent (also WebSocket upgrade)
 *   GET    /api/reviews/:id/export                    -> application/x-tar
 *   POST   /api/reviews/:id/approve                   -> ApproveResponse           body ApproveRequest     (maintainer)
 *   POST   /api/reviews/:id/revoke                    -> { ok: true }                                      (maintainer)
 *   POST   /api/reviews/:id/cancel                    -> { ok: true }              body CancelRequest      (write)
 *   POST   /api/reviews/:id/human-auth/complete       -> { ok: true }                                      (maintainer)
 *   GET    /api/evidence/:id                          -> EvidenceView
 *   GET    /api/evidence/:id/content                  -> the bytes, verified against their hash;
 *                                                        409 `evidence_integrity_failed`, 410 when expired
 *   GET    /api/repos/:owner/:repo/tests              -> TestCandidate[]           query reviewId, state
 *   GET    /api/tests/:id                             -> TestCandidate
 *   POST   /api/tests/:id/decision                    -> TestCandidate             body TestDecisionRequest (maintainer)
 *   POST   /api/repos/:owner/:repo/tests/export       -> TestExportResponse        body TestExportRequest   (maintainer)
 *   GET    /api/repos/:owner/:repo/usage              -> UsageResponse             query month (YYYY-MM)
 *   GET    /api/repos/:owner/:repo/audit              -> AuditRecord[]             query beforeSeq, limit
 *   GET    /api/audit/verify                          -> AuditVerifyResponse       (maintainer of a served repository; reused 10 min)
 *   GET    /api/repos/:owner/:repo/auth-profiles      -> AuthProfileView[]         (never returns secrets)
 *   PUT    /api/repos/:owner/:repo/auth-profiles/:environment/:profileId -> AuthProfileView  body PutAuthProfileRequest (maintainer)
 *   GET    /api/repos/:owner/:repo/tokens             -> ApiTokenView[]            (maintainer)
 *   POST   /api/repos/:owner/:repo/tokens             -> CreateTokenResponse       body CreateTokenRequest  (maintainer)
 *   DELETE /api/repos/:owner/:repo/tokens/:tokenId    -> { ok: true }                                      (maintainer)
 *   POST   /webhooks/github                           -> { ok: true }  (GitHub only; signature verified before parsing)
 *   GET    /auth/github/login , /auth/github/callback , POST /auth/logout   (dashboard sign-in)
 */

export type { ApiError };

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface MeResponse {
  user: { login: string; avatarUrl: string | null };
  /** How the caller is authenticated. */
  via: 'session' | 'token' | 'local';
  repositories: { repository: string; permission: z.infer<typeof Permission>; canApprove: boolean }[];
}

export interface RepositorySummary {
  repository: string;
  configured: boolean;
  permission: z.infer<typeof Permission>;
  lastReview: ReviewSummary | null;
  awaitingApproval: number;
  /** Committed plus reserved spend this calendar month. */
  monthSpendUsd: number;
  monthBudgetUsd: number | null;
}

export interface RepositoryDetail extends RepositorySummary {
  isOrgRepo: boolean;
  defaultBranch: string | null;
  minApproverPermission: z.infer<typeof Permission>;
  /** Integrations and whether each is usable, with the reason when not (DASH-007). */
  integrations: { name: 'github' | 'browser' | 'performance' | 'visual_model' | 'reasoning_model' | 'tracing'; available: boolean; detail: string }[];
}

export interface ReviewSummary {
  id: string;
  repository: string;
  prNumber: number;
  prTitle: string | null;
  /** CLI-010: the branch a local review was run on; null for pull-request reviews. */
  branch: string | null;
  author: string;
  headSha: string;
  baseSha: string;
  state: Review['state'];
  createdAt: string;
  updatedAt: string;
  partial: boolean;
  conclusion: ReviewReport['conclusion'] | null;
  /** Finding counts by classification; null until the review has findings. */
  findings: Record<Finding['classification'], number> | null;
  evidenceCompleteness: number | null;
  costUsd: number | null;
  /** True when the caller may approve this review now. */
  canApprove: boolean;
}

export interface ReviewDetail {
  review: Review;
  summary: ReviewSummary;
  report: ReviewReport | null;
  deployments: Deployment[];
  intent: IntentRecord | null;
  scenarios: Scenario[];
  evidenceGaps: EvidenceGap[];
  /** Set while the review waits for a human to complete a login (AUTH-002). */
  humanAuth: { sessionUrl: string | null; expiresAt: string; notified: string[] } | null;
}

export type EvidenceStatus = 'verified' | 'integrity_failed' | 'expired' | 'missing';

export interface EvidenceView extends EvidenceItem {
  status: EvidenceStatus;
  /** Path of the content endpoint for this item. */
  contentUrl: string;
}

export interface FindingDetail {
  finding: Finding;
  productionEvidence: EvidenceView[];
  previewEvidence: EvidenceView[];
  /** Diff hunks of changed files related to the finding's route or component. */
  diff: { path: string; impact: 'direct' | 'speculative'; patch: string | null }[];
  /** False when any evidence the finding rests on failed verification or expired (STORE-002). */
  supported: boolean;
}

export type ReviewEvent =
  | { type: 'review'; review: Review }
  | { type: 'stage'; reviewId: string; stage: string; status: string; attempt: number; at: string; errorCode: string | null }
  | { type: 'heartbeat'; at: string };

export const StartReviewRequest = z.strictObject({
  prNumber: z.number().int().positive(),
  /** Local or agent-driven reviews may name the two deployments directly. */
  productionUrl: z.url().optional(),
  previewUrl: z.url().optional(),
  categories: z.array(z.enum(['visual', 'dom', 'accessibility', 'functional', 'performance', 'runtime'])).optional(),
  routes: z.array(z.string().startsWith('/')).optional(),
  viewports: z.array(z.string()).optional(),
});
export type StartReviewRequest = z.infer<typeof StartReviewRequest>;

export interface StartReviewResponse {
  reviewId: string;
  created: boolean;
  state: Review['state'];
  /**
   * DASH-010: what the request did, for the person who asked.
   * - `started`: the requester may approve, so the request approved the head and the review runs.
   * - `waiting_for_approval`: the review waits for a maintainer (`message` says why).
   * - `already_running`: a review of the head is already queued or running; nothing new was created.
   */
  outcome?: 'started' | 'waiting_for_approval' | 'already_running';
  /** LIFE-019: the head's previous review had finished and this one was created for the same commit. */
  rerun?: boolean;
  /** One sentence the dashboard shows. */
  message?: string;
}

export const ApproveRequest = z.strictObject({ sha: z.string().regex(/^[0-9a-f]{7,40}$/i) });
export type ApproveRequest = z.infer<typeof ApproveRequest>;
export type ApproveResponse = { ok: true; reviewId: string; headSha: string } | { ok: false; reason: string; message: string };

export const CancelRequest = z.strictObject({ reason: z.string().min(1).max(200).default('cancelled by user') });

export const PutConfigRequest = z.strictObject({ config: z.unknown() });
export interface ConfigResponse {
  version: string;
  config: RepoConfig;
  author: string;
  savedAt: string;
  /** The same configuration as a `yomorai.config.yaml` document. */
  yaml: string;
}
export type ValidateConfigResponse = { ok: true } | { ok: false; issues: { path: string; message: string }[] };

export const TestDecisionRequest = z.strictObject({ decision: z.enum(['approve', 'reject']) });
export const TestExportRequest = z.strictObject({
  candidateIds: z.array(z.string()).min(1),
  mode: z.enum(['files', 'patch', 'pull_request']),
  /** For `pull_request`: the new branch to create. It must not exist. */
  branch: z
    .string()
    .regex(/^[A-Za-z0-9._/-]{1,100}$/)
    .optional(),
  directory: z.string().default('tests/yomorai'),
});
export type TestExportRequest = z.infer<typeof TestExportRequest>;
export interface TestExportResponse {
  mode: 'files' | 'patch' | 'pull_request';
  files: { path: string; content: string }[];
  patch: string | null;
  pullRequest: { number: number; url: string; branch: string } | null;
  candidates: TestCandidate[];
}

export interface UsageResponse {
  repository: string;
  month: string;
  priceTableDate: string;
  totalUsd: number;
  byMeter: { meter: string; subject: string; quantity: number; unitPriceUsd: number; costUsd: number }[];
  byReview: { reviewId: string; prNumber: number | null; costUsd: number }[];
  budgets: { scope: string; label: string; limitUsd: number; committedUsd: number; reservedUsd: number; remainingUsd: number; warning: boolean }[];
  limits: RepoConfig['budgets']['limits'];
}

/**
 * AUDIT-008: a hash chain that kept growing faster than it could be walked. Nothing is known to be wrong: the
 * records through `verifiedThroughSeq` are intact and the newer ones were not checked. Not a chain break.
 */
export const ChainStillGrowing = z.strictObject({
  ok: z.literal(false),
  growing: z.literal(true),
  verifiedThroughSeq: z.number().int().nonnegative(),
  reason: z.string(),
});
export type ChainStillGrowing = z.infer<typeof ChainStillGrowing>;
/** A hash chain that does not verify: `brokenAtSeq` is the first position that fails (AUDIT-003, BUDGET-006). */
export const ChainBroken = z.strictObject({ ok: z.literal(false), brokenAtSeq: z.number().int(), reason: z.string() });
export type ChainBroken = z.infer<typeof ChainBroken>;
/** The result of walking a hash chain (AUDIT-003, BUDGET-006, AUDIT-008). */
export type ChainCheck<Count extends string> = ({ ok: true } & Record<Count, number>) | ChainBroken | ChainStillGrowing;
/** AUDIT-005: `checkedAt` is when the chain was walked; a result is reused for up to ten minutes. */
const checkedAt = { checkedAt: IsoTime.optional() };
export const AuditVerifyResponse = z.union([
  z.strictObject({ ok: z.literal(true), records: z.number().int().nonnegative(), ...checkedAt }),
  ChainBroken.extend(checkedAt),
  ChainStillGrowing.extend(checkedAt),
]);
export type AuditVerifyResponse = z.infer<typeof AuditVerifyResponse>;
export type { AuditRecord };

export interface AuthProfileView {
  profileId: string;
  environment: 'production' | 'preview';
  mode: 'authenticated' | 'human_assisted';
  origins: string[];
  readOnly: boolean;
  /** When a secret was last stored; null if none. The secret itself is never returned. */
  secretSetAt: string | null;
}

/** Credentials for a scripted login, or a captured storage state. Write-only. */
export const PutAuthProfileRequest = z.strictObject({
  credentials: z.record(z.string(), z.string()).optional(),
  storageState: z.unknown().optional(),
});

export interface ApiTokenView {
  id: string;
  name: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}
export const CreateTokenRequest = z.strictObject({
  name: z.string().min(1).max(80),
  scopes: z
    .array(z.enum(['read', 'review', 'approve']))
    .min(1)
    .default(['read', 'review']),
});
export interface CreateTokenResponse {
  token: ApiTokenView;
  /** Shown once. Only its hash is stored. */
  secret: string;
}
