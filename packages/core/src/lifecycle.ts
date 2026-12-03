import { STAGES, TERMINAL_STATES, type ReviewState, type StageName, type StageRecord } from '@yomorai/schemas';

/**
 * LIFE-002: the review state machine. This table is the single definition of
 * legal transitions; formal/execution/Execution.tla models the same machine.
 *
 *   pending_approval -> queued            a maintainer, or the trust policy (AUTHZ-009), approved the head SHA
 *   queued -> pending_approval            the approval was revoked before start
 *   queued -> running                     execution started
 *   running <-> awaiting_human_auth       a human must complete a login
 *   running -> succeeded | failed | budget_exhausted
 *   any non-terminal -> cancelled | superseded
 */
export const TRANSITIONS: Record<ReviewState, readonly ReviewState[]> = {
  pending_approval: ['queued', 'cancelled', 'superseded'],
  queued: ['running', 'pending_approval', 'cancelled', 'superseded'],
  running: ['succeeded', 'failed', 'cancelled', 'superseded', 'awaiting_human_auth', 'budget_exhausted'],
  awaiting_human_auth: ['running', 'failed', 'cancelled', 'superseded'],
  succeeded: [],
  failed: [],
  cancelled: [],
  superseded: [],
  budget_exhausted: [],
};

export const isTerminal = (state: ReviewState): boolean => TERMINAL_STATES.includes(state);
export const canTransition = (from: ReviewState, to: ReviewState): boolean => TRANSITIONS[from].includes(to);

/** States in which a review counts as live work for its pull request. */
export const LIVE_STATES: readonly ReviewState[] = ['pending_approval', 'queued', 'running', 'awaiting_human_auth'];

export const initialStages = (): StageRecord[] => STAGES.map((stage) => ({ stage, status: 'pending', attempts: 0, startedAt: null, endedAt: null, errorCode: null, message: null }));

export const stageIndex = (stage: StageName): number => STAGES.indexOf(stage);

/**
 * TESTGEN-005: a stage that follows the publication (test candidates). It starts only once the verdict is
 * published, runs once, and its outcome never changes what was published.
 */
export const afterPublication = (stage: StageName): boolean => stageIndex(stage) > stageIndex('publish');
