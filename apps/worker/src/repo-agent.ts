import { Agent } from 'agents';
import { randomIds, type PullRequestEvent } from '@yomorai/core';
import type { AuditInput, ErrorCode, StageName } from '@yomorai/schemas';
import { connect } from '@cloudflare/playwright';
import { closeBrowserRunSession } from '@yomorai/adapters-cloudflare';
import { BROWSER_KEEP_ALIVE_MS, closeReviewSessions } from './browser-sessions.ts';
import { browserLimitOf, BrowserSlots, launchIntervalOf, type DrainedSession, type SessionMeter, type SlotAnswer } from './browser-slots.ts';
import type { Env } from './env.ts';
import { sqlKv } from './kv.ts';
import { clock, loggerOf, storeOf } from './platform.ts';
import { RepoCore, type RepoSetup, type StartOptions } from './repo-core.ts';

export { BROWSER_KEEP_ALIVE_MS } from './browser-sessions.ts';

export interface ReviewWorkflowParams {
  reviewId: string;
  repository: string;
  installationId: string;
  /** AUTHZ-008: this instance is a production-baseline pre-capture, not a review. */
  precapture?: { sha: string; url: string; ref: string; defaultBranch: string };
  /** An operator self-test review: its input is already prepared (no GitHub, no publication). */
  selftest?: { inputKey: string };
  /** GH-007: base URL of the links this review publishes (`DASHBOARD_URL`, or the origin the review was started from). */
  dashboardUrl?: string | null;
}

type Core = InstanceType<typeof RepoCore>;

/**
 * One agent per repository (`owner/repo`): the single writer of that
 * repository's reviews, approvals and publication decisions (design D2).
 *
 * All behaviour is in `RepoCore`. This class supplies what only the platform
 * has: the object's SQLite storage, the D1 mirror, the Workflow binding and
 * the WebSocket connections of open dashboards. A Durable Object handles one
 * event at a time, and `RepoCore` writes each transition to storage before it
 * returns, so transitions are linearizable and durable together.
 *
 * Nothing is kept in the agent's synchronized `state`: what dashboards
 * receive is exactly the review and stage events broadcast here. Budget
 * figures live in `LedgerObject` and never pass through this object.
 *
 * https://developers.cloudflare.com/agents/api-reference/agents-api/
 * https://developers.cloudflare.com/agents/api-reference/run-workflows/
 */
export class RepoAgent extends Agent<Env> {
  private built: Core | null = null;

  private slotsBuilt: BrowserSlots | null = null;

  /** BROWSER-012: the repository's browser slots and warm sessions, in this object's storage. */
  private get slots(): BrowserSlots {
    return (this.slotsBuilt ??= new BrowserSlots(sqlKv(this.ctx.storage.sql, 'yomorai_browsers'), {
      limit: browserLimitOf(this.env),
      leaseMs: 35 * 60_000,
      keepAliveMs: BROWSER_KEEP_ALIVE_MS,
      launchIntervalMs: launchIntervalOf(this.env),
    }));
  }

  private get core(): Core {
    return (this.built ??= new RepoCore({
      kv: sqlKv(this.ctx.storage.sql),
      store: storeOf(this.env),
      clock,
      ids: randomIds,
      logger: loggerOf(this.env, { component: 'repo-agent' }),
      startWorkflow: async (review, setup, options) => {
        if (!setup.installationId) throw new Error('the installation of ' + setup.repository + ' is not known');
        const params: ReviewWorkflowParams = {
          reviewId: review.id,
          repository: setup.repository,
          installationId: setup.installationId,
          ...(options.selftest ? { selftest: options.selftest } : {}),
          ...(options.dashboardUrl ? { dashboardUrl: options.dashboardUrl } : {}),
        };
        // The review id is the instance id, so a second start for the same review cannot create a second run (LIFE-004).
        await this.runWorkflow('REVIEW_WORKFLOW', params, { id: review.id, metadata: { repository: setup.repository, prNumber: review.target.prNumber } });
      },
      broadcast: (event) => this.broadcast(JSON.stringify(event)),
    }));
  }

  /** AUTHZ-008: one pre-capture per deployed commit (the instance id makes a second start a no-op). */
  async startPrecapture(input: { repository: string; installationId: string; sha: string; url: string; ref: string; defaultBranch: string }): Promise<void> {
    const id = 'pre-' + input.sha.slice(0, 20) + '-' + input.repository.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 60);
    const params: ReviewWorkflowParams = {
      reviewId: id,
      repository: input.repository,
      installationId: input.installationId,
      precapture: { sha: input.sha, url: input.url, ref: input.ref, defaultBranch: input.defaultBranch },
    };
    await this.runWorkflow('REVIEW_WORKFLOW', params, { id, metadata: { repository: input.repository, precapture: true } });
  }

  /** Finish mirroring anything a previous lifetime of this object left in its outbox. */
  override async onStart(): Promise<void> {
    await this.core.flush();
  }

  /**
   * The workflow ended in an error it could not recover from: the review must not stay `running`, and the
   * browsers it acquired are closed and metered now, not left to their keep-alive (BROWSER-018).
   */
  override async onWorkflowError(_workflowName: string, workflowId: string, error: string): Promise<void> {
    await this.core.workflowFailed(workflowId, 'The review workflow stopped: ' + error);
    await this.closeBrowsers(workflowId).catch((e: unknown) =>
      loggerOf(this.env, { component: 'repo-agent' }).warn('browsers_not_closed', { reviewId: workflowId, message: e instanceof Error ? e.message : String(e) }),
    );
  }

  /** BROWSER-018, BUDGET-011: close and meter every session the review acquired. */
  private closeBrowsers(reviewId: string) {
    const env = this.env;
    return closeReviewSessions(
      {
        drain: async (id) => this.slots.drainSessions(id),
        forget: async (ids) => this.slots.forgetSessions(ids),
        close: (sessionId) => closeBrowserRunSession(env.BROWSER, connect as never, sessionId),
        store: storeOf(env),
        settle: async (installationId, opId, usd) => {
          const ledger = env.LEDGER.get(env.LEDGER.idFromName(installationId)) as unknown as { settle(opId: string, usd: number): Promise<void> };
          await ledger.settle(opId, usd);
        },
        now: () => clock.now(),
        keepAliveMs: BROWSER_KEEP_ALIVE_MS,
      },
      reviewId,
    );
  }

  /* RPC: configuration and reads */
  configure(setup: RepoSetup) {
    return this.core.configure(setup);
  }
  getReview(reviewId: string) {
    return this.core.getReview(reviewId);
  }
  listReviews(prNumber?: number) {
    return this.core.listReviews(prNumber);
  }
  currentReview(prNumber: number) {
    return this.core.currentReview(prNumber);
  }
  getPr(prNumber: number) {
    return this.core.getPr(prNumber);
  }
  minApproverPermission() {
    return this.core.minApproverPermission();
  }
  recordAudit(record: AuditInput) {
    return this.core.audit(record);
  }

  /* RPC: the coordinator facade */
  handlePullRequestEvent(event: PullRequestEvent) {
    return this.core.handlePullRequestEvent(event);
  }
  approve(input: Parameters<Core['approve']>[0]) {
    return this.core.approve(input);
  }
  revoke(input: Parameters<Core['revoke']>[0]) {
    return this.core.revoke(input);
  }
  cancelReview(input: Parameters<Core['cancel']>[0]) {
    return this.core.cancel(input);
  }
  requestReview(input: Parameters<Core['requestReview']>[0]) {
    return this.core.requestReview(input);
  }
  resumeFromHumanAuth(reviewId: string, actor: string) {
    return this.core.resumeFromHumanAuth(reviewId, actor);
  }
  retitle(prNumber: number, title: string) {
    return this.core.retitle(prNumber, title);
  }
  startExecution(reviewId: string, options?: StartOptions) {
    return this.core.startExecution(reviewId, options);
  }

  /* RPC: browser slots and warm sessions (BROWSER-012) */
  acquireBrowser(holder: string): SlotAnswer {
    return this.slots.acquire(holder, clock.now());
  }
  releaseBrowser(holder: string): void {
    this.slots.release(holder);
  }
  takeSession(reviewId: string): string | null {
    return this.slots.takeSession(reviewId, clock.now());
  }
  registerSession(sessionId: string, reviewId: string, meter: SessionMeter | null): void {
    this.slots.registerSession(sessionId, reviewId, meter, clock.now());
  }
  giveSession(sessionId: string, busyMs: number): void {
    this.slots.giveSession(sessionId, busyMs, clock.now());
  }
  dropSession(sessionId: string, busyMs: number): void {
    this.slots.dropSession(sessionId, busyMs, clock.now());
  }
  /* RPC: the end of a review's browser work (BROWSER-018) */
  drainSessions(reviewId: string): DrainedSession[] {
    return this.slots.drainSessions(reviewId);
  }
  forgetSessions(sessionIds: string[]): void {
    this.slots.forgetSessions(sessionIds);
  }
  reserveLaunch(): number {
    return this.slots.reserveLaunch(clock.now());
  }

  /* RPC: the engine's coordinator port */
  checkpoint(reviewId: string) {
    return this.core.checkpoint(reviewId);
  }
  stageStarted(reviewId: string, stage: StageName) {
    return this.core.stageStarted(reviewId, stage);
  }
  stageFinished(reviewId: string, stage: StageName, outcome: Parameters<Core['stageFinished']>[2]) {
    return this.core.stageFinished(reviewId, stage, outcome);
  }
  failReview(reviewId: string, failure: { code: ErrorCode; message: string; stage: StageName | null }) {
    return this.core.fail(reviewId, failure);
  }
  authorizePublication(reviewId: string, opts?: { interim?: boolean; enrichment?: boolean; conclusion?: 'success' | 'failure' | 'neutral' }) {
    return this.core.authorizePublication(reviewId, opts);
  }
  completeReview(reviewId: string, opts?: { partial?: boolean }) {
    return this.core.complete(reviewId, opts);
  }
  setPartial(reviewId: string) {
    return this.core.setPartial(reviewId);
  }
  awaitHumanAuth(reviewId: string) {
    return this.core.awaitHumanAuth(reviewId);
  }
}
