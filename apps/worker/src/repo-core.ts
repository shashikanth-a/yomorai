import { reviewEvents, type CoordinatorFacade } from '@yomorai/api';
import {
  Coordinator,
  emptyState,
  iso,
  type ApproveResult,
  type Checkpoint,
  type Clock,
  type CoordinatorState,
  type DeliveryResult,
  type IdGenerator,
  type MetadataStore,
  type OpResult,
  type Policy,
  type PrState,
  type PullRequestEvent,
  type StageBegin,
} from '@yomorai/core';
import type { EngineCoordinator } from '@yomorai/engine';
import type { AuditInput, ErrorCode, Permission, Review, ReviewEvent, StageName } from '@yomorai/schemas';
import type { Logger } from '@yomorai/telemetry';
import type { SyncKv } from './kv.ts';

/**
 * The state and behaviour of one repository's agent, without the platform
 * around it: a `Coordinator` whose every change is written to the agent's
 * durable storage in the same synchronous turn, then mirrored to the
 * database for the dashboard (design D2).
 *
 * The Durable Object class in `repo-agent.ts` is a thin shell over this, so
 * everything here runs in tests on a map instead of a Durable Object.
 *
 * Storage layout (all JSON):
 *   meta                 repository, policy and configuration version in force
 *   state                the coordinator state without its reviews
 *   review:<id>          one review
 *   outbox:audit:<n>     an audit record not yet in the database
 *   outbox:review:<id>   a review whose latest state is not yet in the database
 */

export interface RepoSetup {
  repository: string;
  isOrgRepo: boolean;
  policy: Policy;
  configVersion: string;
  /** GitHub App installation of the repository; null until a webhook has told us. */
  installationId: string | null;
}

export interface RepoCoreDeps {
  kv: SyncKv;
  /** The database mirror. Only these two writes are made, and only from the outbox. */
  store: Pick<MetadataStore, 'saveReview' | 'appendAudit'>;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
  /** Start the durable workflow that runs this review. Called once, when the review becomes `running`. */
  startWorkflow(review: Review, setup: RepoSetup, options: StartOptions): Promise<void>;
  /** Push an event to connected dashboards. Carries review and stage data only. */
  broadcast(event: ReviewEvent): void;
}

/**
 * How a review's workflow starts. `selftest`: an operator self-test review (selftest-review.ts), whose
 * prepared input is already stored under `inputKey`; it reads nothing from GitHub and publishes nowhere.
 */
export interface StartOptions {
  selftest?: { inputKey: string };
  /** GH-007: the dashboard URL in force for the request that started the review; its workflow's links use it. */
  dashboardUrl?: string | null;
}

const META = 'meta';
const STATE = 'state';
const REVIEW = 'review:';
const OUTBOX_AUDIT = 'outbox:audit:';
const OUTBOX_REVIEW = 'outbox:review:';
/** Delivery ids remembered for deduplication. Kept modest because the list is rewritten when it changes. */
const DELIVERY_MEMORY = 1000;

const NOT_CONFIGURED = 'not_configured';

export class RepoCore implements CoordinatorFacade, EngineCoordinator {
  private readonly d: RepoCoreDeps;
  private setup: RepoSetup | null = null;
  private coordinator: Coordinator | null = null;
  /** What storage holds, as written, so that only what changed is written again. */
  private readonly written = new Map<string, string>();
  private writtenState = '';
  private readonly lastBroadcast = new Map<string, Review>();
  private auditSeq = 0;
  private flushing: Promise<void> = Promise.resolve();

  constructor(deps: RepoCoreDeps) {
    this.d = deps;
    this.load();
  }

  /* ------------------------------------------------------- persistence */

  /** Rebuild the coordinator from storage. Runs when the object wakes; nothing is kept only in memory. */
  private load(): void {
    const meta = this.d.kv.get(META);
    if (!meta) return;
    this.setup = JSON.parse(meta) as RepoSetup;
    const rest = this.d.kv.get(STATE);
    const state: CoordinatorState = { ...emptyState(this.setup.repository, this.setup.isOrgRepo), ...(rest ? (JSON.parse(rest) as Partial<CoordinatorState>) : {}), reviews: {} };
    this.writtenState = rest ?? '';
    for (const [key, value] of this.d.kv.list(REVIEW)) {
      const review = JSON.parse(value) as Review;
      state.reviews[review.id] = review;
      this.written.set(key, value);
      this.lastBroadcast.set(review.id, review);
    }
    const pending = this.d.kv.list(OUTBOX_AUDIT);
    this.auditSeq = pending.length ? Number(pending[pending.length - 1]![0].slice(OUTBOX_AUDIT.length)) : 0;
    this.coordinator = this.build(state, this.setup);
  }

  private build(state: CoordinatorState, setup: RepoSetup): Coordinator {
    return new Coordinator(state, setup.policy, {
      clock: this.d.clock,
      ids: this.d.ids,
      configVersion: setup.configVersion,
      deliveryMemory: DELIVERY_MEMORY,
      audit: (record) => this.queueAudit(record),
      onChange: (next) => this.persist(next),
    });
  }

  /** Synchronous: by the time a coordinator method returns, its effect is in storage. */
  private persist(state: CoordinatorState): void {
    const { reviews, ...rest } = state;
    const restJson = JSON.stringify(rest);
    if (restJson !== this.writtenState) {
      this.d.kv.put(STATE, restJson);
      this.writtenState = restJson;
    }
    for (const review of Object.values(reviews)) {
      const key = REVIEW + review.id;
      const json = JSON.stringify(review);
      if (this.written.get(key) === json) continue;
      this.d.kv.put(key, json);
      this.written.set(key, json);
      this.d.kv.put(OUTBOX_REVIEW + review.id, '1');
      const copy = JSON.parse(json) as Review;
      for (const event of reviewEvents(this.lastBroadcast.get(review.id) ?? null, copy, iso(this.d.clock.now()))) {
        try {
          this.d.broadcast(event);
        } catch {
          // A dashboard that cannot be reached must not affect a transition.
        }
      }
      this.lastBroadcast.set(review.id, copy);
    }
  }

  private queueAudit(record: AuditInput): void {
    const key = OUTBOX_AUDIT + String(++this.auditSeq).padStart(12, '0');
    this.d.kv.put(key, JSON.stringify({ ...record, timestamp: record.timestamp ?? iso(this.d.clock.now()) }));
  }

  /** Record something that happened outside the coordinator (a rejected webhook, for example). */
  async audit(record: AuditInput): Promise<void> {
    this.queueAudit(record);
    await this.flush();
  }

  /**
   * Copy what the outbox holds to the database, oldest first. An entry is
   * removed only after its write succeeded, so a failure or a restart leaves
   * it for the next call.
   */
  flush(): Promise<void> {
    const run = async (): Promise<void> => {
      try {
        for (const [key, value] of this.d.kv.list(OUTBOX_AUDIT)) {
          await this.d.store.appendAudit(JSON.parse(value) as AuditInput);
          this.d.kv.delete(key);
        }
        for (const [key] of this.d.kv.list(OUTBOX_REVIEW)) {
          const json = this.d.kv.get(REVIEW + key.slice(OUTBOX_REVIEW.length));
          if (json) await this.d.store.saveReview(JSON.parse(json) as Review);
          // Changed again while it was being written: keep the marker for the next pass.
          if (this.d.kv.get(REVIEW + key.slice(OUTBOX_REVIEW.length)) === json) this.d.kv.delete(key);
        }
      } catch (error) {
        this.d.logger.error('mirror_to_database_failed', { repository: this.setup?.repository, error: error instanceof Error ? error.message : String(error) });
      }
    };
    this.flushing = this.flushing.then(run, run);
    return this.flushing;
  }

  /** Entries waiting to reach the database. */
  outboxSize(): number {
    return this.d.kv.list('outbox:').length;
  }

  /* ----------------------------------------------------- configuration */

  /**
   * Tell the agent which repository it is and which policy is in force.
   * Idempotent; a changed policy applies from the next decision on.
   */
  async configure(setup: RepoSetup): Promise<void> {
    const next: RepoSetup = { ...setup, installationId: setup.installationId ?? this.setup?.installationId ?? null };
    const json = JSON.stringify(next);
    if (this.setup && this.coordinator) {
      if (JSON.stringify(this.setup) === json) return;
      if (this.setup.repository.toLowerCase() !== next.repository.toLowerCase()) throw new Error('this agent already serves ' + this.setup.repository);
      this.coordinator.setPolicy(next.policy, next.configVersion);
    } else {
      this.coordinator = this.build(emptyState(next.repository, next.isOrgRepo), next);
    }
    this.setup = next;
    this.d.kv.put(META, json);
  }

  configured(): RepoSetup | null {
    return this.setup ? structuredClone(this.setup) : null;
  }

  private async done<T>(value: T): Promise<T> {
    await this.flush();
    return value;
  }

  /* ------------------------------------------------------------- reads */

  async getReview(reviewId: string): Promise<Review | null> {
    return this.coordinator?.getReview(reviewId) ?? null;
  }

  async listReviews(prNumber?: number): Promise<Review[]> {
    return this.coordinator?.listReviews(prNumber) ?? [];
  }

  async currentReview(prNumber: number): Promise<Review | null> {
    return this.coordinator?.currentReview(prNumber) ?? null;
  }

  async getPr(prNumber: number): Promise<PrState | null> {
    return this.coordinator?.getPr(prNumber) ?? null;
  }

  /** Until the repository is configured nobody below `admin` can approve anything. */
  async minApproverPermission(): Promise<Permission> {
    return this.coordinator?.minApproverPermission() ?? 'admin';
  }

  /* --------------------------------------------------------- mutations */

  async handlePullRequestEvent(event: PullRequestEvent): Promise<DeliveryResult> {
    if (!this.coordinator) return { outcome: 'ignored', reviewId: null, superseded: [], cancelled: [], reason: NOT_CONFIGURED };
    return this.done(this.coordinator.handlePullRequestEvent(event));
  }

  async approve(input: Parameters<Coordinator['approve']>[0]): Promise<ApproveResult> {
    if (!this.coordinator) return { ok: false, reason: 'pr_not_found', message: 'This repository is not configured for reviews yet.' };
    return this.done(this.coordinator.approve(input));
  }

  async revoke(input: Parameters<Coordinator['revoke']>[0]): Promise<OpResult> {
    return this.coordinator ? this.done(this.coordinator.revoke(input)) : { ok: false, reason: NOT_CONFIGURED };
  }

  async cancel(input: Parameters<Coordinator['cancel']>[0]): Promise<OpResult> {
    return this.coordinator ? this.done(this.coordinator.cancel(input)) : { ok: false, reason: NOT_CONFIGURED };
  }

  async requestReview(input: Parameters<Coordinator['requestReview']>[0]): Promise<ReturnType<Coordinator['requestReview']>> {
    return this.coordinator ? this.done(this.coordinator.requestReview(input)) : { ok: false, reason: NOT_CONFIGURED };
  }

  /** DASH-011: see Coordinator.backfillTitle. */
  async retitle(prNumber: number, title: string): Promise<void> {
    if (this.coordinator && this.coordinator.backfillTitle(prNumber, title) > 0) await this.flush();
  }

  async resumeFromHumanAuth(reviewId: string, actor: string): Promise<OpResult> {
    return this.coordinator ? this.done(this.coordinator.resumeFromHumanAuth(reviewId, actor)) : { ok: false, reason: NOT_CONFIGURED };
  }

  /**
   * AUTHZ-007: validate the approval again and move the review to `running`;
   * only then start its workflow. A review that cannot get a workflow fails
   * rather than staying `running` with nothing behind it.
   */
  async startExecution(reviewId: string, options: StartOptions = {}): Promise<OpResult> {
    if (!this.coordinator || !this.setup) return { ok: false, reason: NOT_CONFIGURED };
    const started = this.coordinator.startExecution(reviewId);
    if (!started.ok) return this.done(started);
    try {
      await this.d.startWorkflow(this.coordinator.getReview(reviewId)!, this.setup, options);
    } catch (error) {
      this.d.logger.error('workflow_start_failed', { reviewId, error: error instanceof Error ? error.message : String(error) });
      this.coordinator.fail(reviewId, { code: 'provider_unavailable', message: 'The review workflow could not be started.', stage: null });
      return this.done({ ok: false, reason: 'workflow_not_started' });
    }
    return this.done(started);
  }

  /** The workflow ended without finishing the review (it threw past its retries, or was terminated). */
  async workflowFailed(reviewId: string, message: string): Promise<void> {
    if (!this.coordinator) return;
    const review = this.coordinator.getReview(reviewId);
    if (!review || (review.state !== 'running' && review.state !== 'awaiting_human_auth')) return;
    this.coordinator.fail(reviewId, { code: 'internal', message: message.slice(0, 300), stage: review.stages.find((s) => s.status === 'running')?.stage ?? null });
    await this.flush();
  }

  /* -------------------------------------------- the engine's coordinator */

  private readonly gone = { ok: false as const, reason: 'not_found' };

  async checkpoint(reviewId: string): Promise<Checkpoint> {
    if (!this.coordinator) return { action: 'stop', reason: 'not_found', state: 'failed' };
    return this.done(this.coordinator.checkpoint(reviewId));
  }

  async stageStarted(reviewId: string, stage: StageName): Promise<{ run: true; attempt: number } | { run: false; reason: string }> {
    if (!this.coordinator) return { run: false, reason: 'not_found' };
    return this.done(this.coordinator.stageStarted(reviewId, stage));
  }

  /** LIFE-013: the checkpoint and, when it says continue, the stage's start, in one call and one flush. */
  async beginStage(reviewId: string, stage: StageName): Promise<StageBegin> {
    if (!this.coordinator) return { checkpoint: { action: 'stop', reason: 'not_found', state: 'failed' } };
    const checkpoint = this.coordinator.checkpoint(reviewId);
    return this.done(checkpoint.action === 'continue' ? { checkpoint, started: this.coordinator.stageStarted(reviewId, stage) } : { checkpoint });
  }

  async stageFinished(reviewId: string, stage: StageName, outcome: Parameters<Coordinator['stageFinished']>[2]): Promise<OpResult> {
    return this.coordinator ? this.done(this.coordinator.stageFinished(reviewId, stage, outcome)) : this.gone;
  }

  async fail(reviewId: string, failure: { code: ErrorCode; message: string; stage: StageName | null }): Promise<OpResult> {
    return this.coordinator ? this.done(this.coordinator.fail(reviewId, failure)) : this.gone;
  }

  async authorizePublication(
    reviewId: string,
    opts?: { interim?: boolean; enrichment?: boolean; conclusion?: 'success' | 'failure' | 'neutral' },
  ): Promise<{ ok: true; sha: string } | { ok: false; reason: string }> {
    return this.coordinator ? this.done(this.coordinator.authorizePublication(reviewId, opts)) : this.gone;
  }

  async complete(reviewId: string, opts?: { partial?: boolean }): Promise<OpResult> {
    return this.coordinator ? this.done(this.coordinator.complete(reviewId, opts)) : this.gone;
  }

  async setPartial(reviewId: string): Promise<void> {
    this.coordinator?.setPartial(reviewId);
    await this.flush();
  }

  async awaitHumanAuth(reviewId: string): Promise<OpResult> {
    return this.coordinator ? this.done(this.coordinator.awaitHumanAuth(reviewId)) : this.gone;
  }
}
