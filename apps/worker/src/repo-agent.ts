import { Agent } from 'agents';
import { isTerminal, randomIds, type PullRequestEvent } from '@yomorai/core';
import type { AuditInput, ErrorCode, StageName } from '@yomorai/schemas';
import { connect } from '@cloudflare/playwright';
import { closeBrowserRunSession } from '@yomorai/adapters-cloudflare';
import { BROWSER_KEEP_ALIVE_MS, closeSessions, settleUnusedTickets, type SessionCloseDeps } from './browser-sessions.ts';
import { browserLimitOf, BrowserSlots, launchIntervalOf, type DrainedSession, type SessionMeter, type SlotAnswer } from './browser-slots.ts';
import type { Env } from './env.ts';
import { sqlKv } from './kv.ts';
import { clock, loggerOf, storeOf } from './platform.ts';
import { RepoCore, type RepoSetup, type StartOptions } from './repo-core.ts';
import { placedStub, placedWorkflow, probeHere, withBindings, type AgentPlacement, type ProbeReport } from './placement.ts';
import { probeDepsOf, probeInstanceOptions } from './placement-probe.ts';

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

  /**
   * DEPLOYOPS-014: the Workflow instances this agent starts (reviews, and the placement probe) are created with the
   * deployment's location hint, near D1, wherever this object itself runs. The SDK's `runWorkflow` creates instances
   * through `this.env[name]` and passes no hint, so those two bindings are replaced in the environment the base class
   * keeps; `withBindings` carries every other binding over exactly (descriptors and prototype, not a spread).
   */
  constructor(ctx: DurableObjectState, env: Env) {
    super(
      ctx,
      withBindings(env, {
        REVIEW_WORKFLOW: placedWorkflow(env.REVIEW_WORKFLOW, env),
        ...(env.PLACEMENT_PROBE ? { PLACEMENT_PROBE: placedWorkflow(env.PLACEMENT_PROBE, env) } : {}),
      }),
    );
  }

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
    await this.closeBrowsers(workflowId, true).catch((e: unknown) => this.browsersNotClosed(workflowId, e));
  }

  private browsersNotClosed(reviewId: string | null, e: unknown): void {
    loggerOf(this.env, { component: 'repo-agent' }).warn('browsers_not_closed', { reviewId, message: e instanceof Error ? e.message : String(e) });
  }

  private closeDeps(): SessionCloseDeps {
    const env = this.env;
    return {
      drain: async (id) => this.slots.drainSessions(id, clock.now()),
      forget: async (ids) => this.slots.forgetSessions(ids),
      close: (sessionId) => closeBrowserRunSession(env.BROWSER, connect as never, sessionId),
      store: storeOf(env),
      settle: async (installationId, opId, usd) => {
        const ledger = (await placedStub(env, env.LEDGER, installationId)) as unknown as { settle(opId: string, usd: number): Promise<void> };
        await ledger.settle(opId, usd);
      },
      now: () => clock.now(),
      keepAliveMs: BROWSER_KEEP_ALIVE_MS,
    };
  }

  /**
   * BROWSER-018, BUDGET-011: close and meter every session the review acquired. `ended`: the review is over (its
   * Workflow stopped, or it was cancelled or superseded), so a session one of its steps still registers is drained
   * as it registers.
   */
  private closeBrowsers(reviewId: string, ended: boolean) {
    const sessions = ended ? this.slots.endReview(reviewId, clock.now()) : this.slots.drainSessions(reviewId, clock.now());
    return closeSessions(this.closeDeps(), sessions);
  }

  /**
   * BROWSER-018: reviews that may have just ended outside their Workflow (cancelled by a person, a push, a closed pull
   * request or a revoked approval). A Workflow cancelled or terminated mid-wave may never reach its own closing
   * steps, so the sessions of each review that did end are closed and metered now, in the background.
   */
  private reviewsMayHaveEnded(reviewIds: readonly string[]): void {
    for (const id of reviewIds) {
      this.ctx.waitUntil(
        (async () => {
          const review = await this.core.getReview(id);
          if (review && isTerminal(review.state)) await this.closeBrowsers(id, true);
        })().catch((e: unknown) => this.browsersNotClosed(id, e)),
      );
    }
  }

  /**
   * BROWSER-018, BUDGET-012: what no closer came back for (`BrowserSlots.sweep`) is closed, metered and settled, in the
   * background; reservations no session took are settled at nothing.
   */
  private sweepBrowsers(): void {
    const swept = this.slots.sweep(clock.now());
    if (swept.sessions.length === 0 && swept.tickets.length === 0) return;
    const deps = this.closeDeps();
    this.ctx.waitUntil(Promise.all([closeSessions(deps, swept.sessions), settleUnusedTickets(deps, swept.tickets)]).catch((e: unknown) => this.browsersNotClosed(null, e)));
  }

  /**
   * DEPLOYOPS-013: where this object runs, where its installation's ledger runs, and a probe Workflow started the way
   * review Workflows are. Reads no review data; the answer carries no ids.
   */
  async placementProbe(): Promise<AgentPlacement> {
    const env = this.env;
    const agent = await probeHere(probeDepsOf(env));
    const installationId = this.core.configured()?.installationId ?? null;
    let ledger: ProbeReport | null = null;
    let ledgerError: string | null = null;
    if (installationId) {
      try {
        ledger = await ((await placedStub(env, env.LEDGER, installationId)) as unknown as { placementProbe(): Promise<ProbeReport> }).placementProbe();
      } catch (e) {
        ledgerError = e instanceof Error ? e.message.slice(0, 200) : 'failed';
      }
    } else ledgerError = 'the repository has no installation recorded';
    let workflow: string | null = null;
    let workflowError: string | null = null;
    if (!env.PLACEMENT_PROBE) workflowError = 'this deployment has no PLACEMENT_PROBE Workflow binding';
    else {
      try {
        workflow = ((await env.PLACEMENT_PROBE.create(probeInstanceOptions())) as { id: string }).id;
      } catch (e) {
        workflowError = e instanceof Error ? e.message.slice(0, 200) : 'failed';
      }
    }
    return { agent, ledger, ledgerError, workflow, workflowError };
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
  async handlePullRequestEvent(event: PullRequestEvent) {
    const result = await this.core.handlePullRequestEvent(event);
    this.reviewsMayHaveEnded([...result.superseded, ...result.cancelled]);
    return result;
  }
  approve(input: Parameters<Core['approve']>[0]) {
    return this.core.approve(input);
  }
  async revoke(input: Parameters<Core['revoke']>[0]) {
    const result = await this.core.revoke(input);
    if (result.ok) this.reviewsMayHaveEnded([input.reviewId]);
    return result;
  }
  async cancelReview(input: Parameters<Core['cancel']>[0]) {
    const result = await this.core.cancel(input);
    if (result.ok) this.reviewsMayHaveEnded([input.reviewId]);
    return result;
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
  holdTicket(reviewId: string, meter: SessionMeter): void {
    this.slots.holdTicket(reviewId, meter, clock.now());
  }
  registerSession(sessionId: string, reviewId: string, ticket: string | null): boolean {
    const ended = this.slots.registerSession(sessionId, reviewId, ticket, clock.now());
    // A step of a review that has ended registered a session: it is closed and metered now.
    if (ended) this.ctx.waitUntil(this.closeBrowsers(reviewId, true).catch((e: unknown) => this.browsersNotClosed(reviewId, e)));
    this.sweepBrowsers();
    return ended;
  }
  giveSession(sessionId: string, busyMs: number): void {
    this.slots.giveSession(sessionId, busyMs, clock.now());
  }
  dropSession(sessionId: string, busyMs: number): void {
    this.slots.dropSession(sessionId, busyMs, clock.now());
  }
  /* RPC: the end of a review's browser work (BROWSER-018) */
  drainSessions(reviewId: string): DrainedSession[] {
    const drained = this.slots.drainSessions(reviewId, clock.now());
    this.sweepBrowsers();
    return drained;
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
  beginStage(reviewId: string, stage: StageName) {
    return this.core.beginStage(reviewId, stage);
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
