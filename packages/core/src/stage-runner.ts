import { STAGES, YomoraiError, type ErrorCode, type StageName } from '@yomorai/schemas';
import type { Logger, Metrics, Span } from '@yomorai/telemetry';
import type { Checkpoint, OpResult } from './coordinator.ts';
import type { Clock } from './ports.ts';

/**
 * Runs one durable stage of a review (LIFE-003, LIFE-005, LIFE-006, LIFE-008).
 *
 * - A stage whose result is already stored is not executed again.
 * - The coordinator is consulted before every attempt; anything but
 *   `continue` stops the review without running the stage.
 * - Retryable errors are retried with bounded exponential backoff; permanent
 *   errors fail the review at once.
 * - Side effects inside a stage are keyed by (review, stage, attempt) by the
 *   stage itself, using the attempt number passed in.
 */

/** The coordinator as seen from the orchestrator. Calls may cross a process boundary. */
export interface CoordinatorPort {
  checkpoint(reviewId: string): Promise<Checkpoint>;
  stageStarted(reviewId: string, stage: StageName): Promise<{ run: true; attempt: number } | { run: false; reason: string }>;
  /**
   * `checkpoint`, then `stageStarted` only when it says continue, in one call (LIFE-013): one round trip per
   * stage attempt instead of two where the coordinator is across a process boundary. Optional.
   */
  beginStage?(reviewId: string, stage: StageName): Promise<StageBegin>;
  stageFinished(
    reviewId: string,
    stage: StageName,
    outcome: { status: 'succeeded' } | { status: 'skipped'; message: string } | { status: 'failed'; errorCode: ErrorCode; message: string },
  ): Promise<OpResult>;
  fail(reviewId: string, failure: { code: ErrorCode; message: string; stage: StageName | null }): Promise<OpResult>;
  cancel(input: { reviewId: string; reason: string; actor: { type: 'user' | 'system' | 'github_app'; id: string } }): Promise<OpResult>;
}

/** What `beginStage` answers: the checkpoint, and the start of the attempt when the checkpoint let it start. */
export type StageBegin = { checkpoint: Checkpoint; started?: { run: true; attempt: number } | { run: false; reason: string } };

/** Durable storage of stage results. */
export interface StageResultStore {
  get(reviewId: string, stage: StageName): Promise<{ value: unknown } | null>;
  /** The stored results of several whole stages in one read (LIFE-013); a stage without one is absent. Optional. */
  getMany?(reviewId: string, stages: readonly StageName[]): Promise<Map<StageName, { value: unknown }>>;
  put(reviewId: string, stage: StageName, value: unknown): Promise<void>;
  /**
   * Results of finished parts of a stage (one browser execution, one scenario's comparison), so that a
   * restarted stage repeats only the parts that did not finish (LIFE-008, BROWSER-009). Optional: without
   * them a restarted stage repeats all of its work.
   */
  getPart?(reviewId: string, stage: StageName, part: string): Promise<{ value: unknown } | null>;
  putPart?(reviewId: string, stage: StageName, part: string, value: unknown): Promise<void>;
}

/** Part names: stable identifiers such as `<scenario>:<environment>:<pass>`. */
export const PART_NAME = /^[A-Za-z0-9_.:|-]{1,200}$/;

export class MemoryStageResults implements StageResultStore {
  private readonly m = new Map<string, unknown>();
  async get(reviewId: string, stage: StageName) {
    const k = reviewId + ':' + stage;
    return this.m.has(k) ? { value: structuredClone(this.m.get(k)) } : null;
  }
  async getMany(reviewId: string, stages: readonly StageName[]) {
    const out = new Map<StageName, { value: unknown }>();
    for (const stage of stages) {
      const k = reviewId + ':' + stage;
      if (this.m.has(k)) out.set(stage, { value: structuredClone(this.m.get(k)) });
    }
    return out;
  }
  async put(reviewId: string, stage: StageName, value: unknown) {
    this.m.set(reviewId + ':' + stage, structuredClone(value));
  }
  async getPart(reviewId: string, stage: StageName, part: string) {
    const k = reviewId + ':' + stage + '#' + part;
    return this.m.has(k) ? { value: structuredClone(this.m.get(k)) } : null;
  }
  async putPart(reviewId: string, stage: StageName, part: string, value: unknown) {
    if (!PART_NAME.test(part)) throw new YomoraiError('internal', 'invalid stage part name: ' + part.slice(0, 80));
    this.m.set(reviewId + ':' + stage + '#' + part, structuredClone(value));
  }
}

/**
 * LIFE-013: the stored results as one run of the engine (one Workflow step) reads them. The first read of a
 * whole stage loads every stage of the review in one `getMany`; a result found there is final (LIFE-008: a
 * completed stage is never run, so never written, again) and is served from it, a copy each time, as the
 * store would. A stage without a result then, or one this run wrote, is read from the store each time it is
 * asked for, since another step may finish it meanwhile. Writes and parts go to the store.
 */
export function preloadedResults(store: StageResultStore, reviewId: string): StageResultStore {
  if (!store.getMany) return store;
  const getMany = store.getMany.bind(store);
  let loaded: Promise<Map<StageName, { value: unknown }>> | null = null;
  const settled = new Set<StageName>();
  const view: StageResultStore = {
    get: async (id, stage) => {
      if (id !== reviewId || settled.has(stage)) return store.get(id, stage);
      const first = !loaded;
      loaded ??= getMany(reviewId, STAGES).catch((error: unknown) => {
        loaded = null;
        throw error;
      });
      const found = (await loaded).get(stage);
      if (found) return { value: structuredClone(found.value) };
      // Absent in the read just made: that is the store's answer. Absent in an earlier one: ask again.
      return first ? null : store.get(id, stage);
    },
    put: async (id, stage, value) => {
      if (id === reviewId) settled.add(stage);
      return store.put(id, stage, value);
    },
  };
  if (store.getPart) view.getPart = store.getPart.bind(store);
  if (store.putPart) view.putPart = store.putPart.bind(store);
  return view;
}

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 20_000 };

export interface StageHost {
  coordinator: CoordinatorPort;
  results: StageResultStore;
  clock: Clock;
  sleep(ms: number): Promise<void>;
  logger: Logger;
  metrics?: Metrics;
  /** Parent span for stage spans (the review's root observation). */
  trace?: Span;
  retry?: RetryPolicy;
  /** Review deadline in epoch milliseconds (BUDGET-004 duration limit). */
  deadlineMs?: number;
  /** Deterministic jitter source for tests; defaults to Math.random. */
  random?: () => number;
}

export interface StageContext {
  attempt: number;
  span?: Span;
}

export type StageResult<T> = { status: 'succeeded'; value: T; cached: boolean } | { status: 'stopped'; reason: string } | { status: 'failed'; code: ErrorCode; message: string };

export function isRetryable(error: unknown): boolean {
  return error instanceof YomoraiError && error.retryable;
}

export function backoffDelay(policy: RetryPolicy, attempt: number, random: () => number): number {
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  return Math.round(exp / 2 + (exp / 2) * random());
}

const toError = (error: unknown): { code: ErrorCode; message: string } =>
  error instanceof YomoraiError ? { code: error.code, message: error.message } : { code: 'internal', message: error instanceof Error ? error.message : String(error) };

export async function runStage<T>(host: StageHost, reviewId: string, stage: StageName, fn: (ctx: StageContext) => Promise<T>): Promise<StageResult<T>> {
  const log = host.logger.child({ reviewId, stage });
  const policy = host.retry ?? DEFAULT_RETRY;
  const random = host.random ?? Math.random;

  // LIFE-008: a completed stage is never executed again.
  const stored = await host.results.get(reviewId, stage);
  if (stored) {
    log.info('stage_skipped_already_completed', { outcome: 'cached' });
    return { status: 'succeeded', value: stored.value as T, cached: true };
  }

  for (let n = 1; ; n++) {
    if (host.deadlineMs !== undefined && host.clock.now() > host.deadlineMs) {
      await host.coordinator.cancel({ reviewId, reason: 'duration_limit', actor: { type: 'system', id: 'orchestrator' } });
      log.warn('review_duration_limit', { outcome: 'cancelled' });
      return { status: 'stopped', reason: 'duration_limit' };
    }
    const begun = await beginStage(host.coordinator, reviewId, stage);
    const cp = begun.checkpoint;
    if (cp.action !== 'continue') {
      log.info('stage_not_started', { outcome: 'stopped', reason: cp.reason });
      return { status: 'stopped', reason: cp.reason };
    }
    const started = begun.started ?? (await host.coordinator.stageStarted(reviewId, stage));
    if (!started.run) {
      log.info('stage_not_started', { outcome: 'stopped', reason: started.reason });
      return { status: 'stopped', reason: started.reason };
    }
    const attempt = started.attempt;
    const span = host.trace?.child('stage:' + stage, { metadata: { attempt, stage } });
    const t0 = host.clock.now();
    host.metrics?.count('stage_attempts', { stage });
    log.info('stage_started', { attempt });
    try {
      const value = await fn({ attempt, span });
      await host.results.put(reviewId, stage, value);
      const done = await host.coordinator.stageFinished(reviewId, stage, { status: 'succeeded' });
      const durationMs = host.clock.now() - t0;
      host.metrics?.duration('stage_ms', durationMs, { stage, outcome: 'succeeded' });
      span?.end({ metadata: { outcome: 'succeeded', durationMs } });
      log.info('stage_finished', { attempt, outcome: 'succeeded', durationMs });
      if (!done.ok && done.reason !== 'already_completed') return { status: 'stopped', reason: done.reason };
      return { status: 'succeeded', value, cached: false };
    } catch (error) {
      const e = toError(error);
      const durationMs = host.clock.now() - t0;
      host.metrics?.duration('stage_ms', durationMs, { stage, outcome: 'failed' });
      const retry = isRetryable(error) && n < policy.maxAttempts;
      span?.end({ level: retry ? 'WARNING' : 'ERROR', statusMessage: e.code + ': ' + e.message, metadata: { outcome: retry ? 'retrying' : 'failed', durationMs } });
      log.log(retry ? 'warn' : 'error', 'stage_finished', { attempt, outcome: retry ? 'retrying' : 'failed', errorCode: e.code, message: e.message, durationMs });
      if (retry) {
        await host.sleep(backoffDelay(policy, n, random));
        continue;
      }
      await host.coordinator.stageFinished(reviewId, stage, { status: 'failed', errorCode: e.code, message: e.message });
      if (e.code === 'cancelled' || e.code === 'stale_review') return { status: 'stopped', reason: e.code };
      await host.coordinator.fail(reviewId, { code: e.code, message: e.message, stage });
      return { status: 'failed', code: e.code, message: e.message };
    }
  }
}

/** The checkpoint and, if it says continue, the attempt's start: in one call where the coordinator offers it. */
async function beginStage(coordinator: CoordinatorPort, reviewId: string, stage: StageName): Promise<StageBegin> {
  if (coordinator.beginStage) return coordinator.beginStage(reviewId, stage);
  return { checkpoint: await coordinator.checkpoint(reviewId) };
}

/** Record a stage that does not apply to this review, with the reason. */
export async function skipStage(host: StageHost, reviewId: string, stage: StageName, message: string): Promise<void> {
  const stored = await host.results.get(reviewId, stage);
  if (stored) return;
  await host.results.put(reviewId, stage, { skipped: true, message });
  await host.coordinator.stageFinished(reviewId, stage, { status: 'skipped', message });
  host.logger.info('stage_skipped', { reviewId, stage, outcome: 'skipped', message });
}

/** Adapt an in-process coordinator to the asynchronous port. */
export function localCoordinatorPort(c: {
  checkpoint: (id: string) => Checkpoint;
  stageStarted: (id: string, s: StageName) => { run: true; attempt: number } | { run: false; reason: string };
  stageFinished: CoordinatorPortSync['stageFinished'];
  fail: CoordinatorPortSync['fail'];
  cancel: CoordinatorPortSync['cancel'];
}): CoordinatorPort {
  return {
    checkpoint: async (id) => c.checkpoint(id),
    stageStarted: async (id, s) => c.stageStarted(id, s),
    stageFinished: async (id, s, o) => c.stageFinished(id, s, o),
    fail: async (id, f) => c.fail(id, f),
    cancel: async (i) => c.cancel(i),
  };
}

interface CoordinatorPortSync {
  stageFinished(reviewId: string, stage: StageName, outcome: { status: 'succeeded' } | { status: 'skipped'; message: string } | { status: 'failed'; errorCode: ErrorCode; message: string }): OpResult;
  fail(reviewId: string, failure: { code: ErrorCode; message: string; stage: StageName | null }): OpResult;
  cancel(input: { reviewId: string; reason: string; actor: { type: 'user' | 'system' | 'github_app'; id: string } }): OpResult;
}
