import { planProfileIssues, type AccountPlan } from '@yomorai/ai';
import type { CoordinatorFacade } from '@yomorai/api';
import { iso, policyMayApprove, type Clock, type DeliveryResult, type GitHubPort, type MetadataStore, type OpResult, type PullRequestEvent, type PullRequestSnapshot } from '@yomorai/core';
import { receiveWebhook, type WebhookEvent } from '@yomorai/github';
import { CHECK_NAME, COMMENT_MARKER, md, parseRunActionIdentifier, tickedApproval } from '@yomorai/reporting';
import { deploymentModelKeyIssues, hostedConfigIssues, YomoraiError, permissionAtLeast, type ConfigIssue, type DeploymentKeyPolicy, type Permission, type Review } from '@yomorai/schemas';
import type { Logger } from '@yomorai/telemetry';
import {
  checkKind,
  markRerun,
  prOfNotReviewedCheck,
  publishConfigCheck,
  publishConfigResolved,
  publishNotReviewedCheck,
  publishReviewCheck,
  publishStatusComment,
  publishUnconfiguredCheck,
  reviewIdOfCheck,
  type SuggestionCache,
} from './checks.ts';
import { effectiveConfig, installationKey, setupFrom } from './repo-config.ts';
import type { RepoSetup } from './repo-core.ts';

/**
 * GitHub webhook intake for the Worker.
 *
 * Order of work for every delivery:
 *   1. verify the signature over the raw body (LIFE-009); a delivery that
 *      fails is answered 401 and changes nothing: it is logged and counted,
 *      never written to the audit log or anywhere else (AUDIT-004);
 *   2. parse it into one of the few events the engine acts on;
 *   3. hand it to the repository's agent, the single writer of review state.
 *
 * Every approval channel here ends in the agent's `approve`, with the
 * approver's permission fetched from GitHub at that moment (AUTHZ-004,
 * AUTHZ-006): the comment command, the check-run button and the checkbox of
 * the consolidated comment (GH-006). A person's request for a review from GitHub (`/yomorai review`, the
 * check's Run again and Run review buttons, GitHub's own Re-run) is an approval through the same validator, and is
 * refused when that person may not approve (AUTHZ-010). The one exception is the trust policy
 * (AUTHZ-009), which the agent applies to a new review given the author's
 * and the sender's (pusher's) permissions read here for that head. Execution starts only through
 * `startExecution`, which checks the approval again (AUTHZ-007).
 */

/** The repository agent as the webhook handler and the API host use it. */
export interface RepoAgentPort extends CoordinatorFacade {
  configure(setup: RepoSetup): Promise<void>;
  handlePullRequestEvent(event: PullRequestEvent): Promise<DeliveryResult>;
  /** `dashboardUrl`: the links the review's workflow publishes (GH-007). */
  startExecution(reviewId: string, options?: { dashboardUrl?: string | null }): Promise<OpResult>;
  /** AUTHZ-008: start a pre-capture Workflow for a default-branch deployment. */
  startPrecapture?(input: PrecaptureRequest): Promise<void>;
}

export interface WebhookContext {
  /** `GITHUB_WEBHOOK_SECRET`. */
  secret: string;
  store: MetadataStore;
  clock: Clock;
  logger: Logger;
  /** A GitHub client acting as the App installation. */
  githubFor(installationId: string): GitHubPort | Promise<GitHubPort>;
  agent(repository: string): RepoAgentPort;
  dashboardUrl: string | null;
  /** MODEL-015: the deployment's plan (`YOMORAI_PLAN`); a configuration's profiles must suit its default models. */
  plan?: AccountPlan | null;
  /** MODEL-019: where the deployment's model keys may go; a configuration that sends one elsewhere is refused. */
  keyPolicy?: DeploymentKeyPolicy | null;
  /** AUTHZ-008: start the production-baseline pre-capture of a default-branch deployment. */
  startPrecapture?(input: PrecaptureRequest): Promise<void>;
  /** DEPLOYOPS-011: suggestions of unconfigured repositories, reused for ten minutes; absent, none are reused. */
  suggestions?: SuggestionCache | null;
  /** AUDIT-004: the count of rejected deliveries; absent, the one this isolate keeps. */
  rejections?: RejectionCounter;
  /**
   * LIFE-009, DEPLOYOPS-005: awaited once the signature has verified, before anything is read or stored; what it
   * throws is not caught here (the API answers it: a schema that is behind is 503).
   */
  verified?: () => Promise<void>;
  /** AUDIT-007: the count of refused commands and buttons from people below `write`; absent, the one this isolate keeps. */
  outsiderRefusals?: RejectionCounter;
}

/**
 * AUDIT-004: deliveries that fail verification, counted per minute in this isolate. Anyone can send them, so
 * they are never written to the audit log (whose single head every legitimate append contends for) or to
 * any other storage. The first few of each minute are logged one by one; after that, one line per hundred
 * and a summary when the minute ends, so a flood cannot flood the logs either.
 */
export class RejectionCounter {
  static readonly LOGGED_PER_MINUTE = 20;
  private minute = -1;
  private count = 0;

  /** Count a rejection at `nowMs`. `log` says whether to log it individually; `previous` closes the minute before, if it had any. */
  note(nowMs: number): { count: number; log: boolean; previous: { minute: string; count: number } | null } {
    const minute = Math.floor(nowMs / 60_000);
    let previous: { minute: string; count: number } | null = null;
    if (minute !== this.minute) {
      if (this.count > RejectionCounter.LOGGED_PER_MINUTE) previous = { minute: new Date(this.minute * 60_000).toISOString(), count: this.count };
      this.minute = minute;
      this.count = 0;
    }
    this.count++;
    return { count: this.count, log: this.count <= RejectionCounter.LOGGED_PER_MINUTE || this.count % 100 === 0, previous };
  }
}

const isolateRejections = new RejectionCounter();
const isolateOutsiderRefusals = new RejectionCounter();

/**
 * AUDIT-007: log a refused approval or request. A refusal of someone below `write` (anyone can comment or press a
 * button on a public repository) is not audited; it is logged like a rejected delivery, a bounded number of lines
 * a minute and a summary of each minute's count. A collaborator's refusal is logged every time.
 */
function logRefusal(ctx: WebhookContext, log: Logger, permission: Permission, event: string, fields: Record<string, unknown>): void {
  if (permissionAtLeast(permission, 'write')) {
    log.info(event, fields);
    return;
  }
  const seen = (ctx.outsiderRefusals ?? isolateOutsiderRefusals).note(ctx.clock.now());
  if (seen.previous) log.info('outsider_refusals_summary', { minute: seen.previous.minute, refused: seen.previous.count });
  if (seen.log) log.info(event, { ...fields, permission, refusedThisMinute: seen.count });
}

/** LIFE-020: how long the record of a handled comment edit is kept: longer than GitHub offers a redelivery. */
const DELIVERY_RECORD_TTL_MS = 7 * 24 * 60 * 60_000;
/** LIFE-020: a claim this old whose handling never finished (the isolate died) may be taken over by a redelivery. */
const CLAIM_STALE_MS = 10 * 60_000;
const CLAIM_PENDING = 'pending';
/** LIFE-020: the key prefix of delivery records. */
const DELIVERY_KEY_PREFIX = 'delivery:';

/**
 * LIFE-020: the scheduled run removes records of handled deliveries older than seven days, in bounded
 * batches. Returns how many it removed.
 */
export async function pruneDeliveryRecords(store: Pick<MetadataStore, 'pruneState'>, nowMs: number, opts: { batch?: number; passes?: number } = {}): Promise<number> {
  const batch = opts.batch ?? 500;
  let removed = 0;
  for (let pass = 0; pass < (opts.passes ?? 20); pass++) {
    const n = await store.pruneState(DELIVERY_KEY_PREFIX, iso(nowMs - DELIVERY_RECORD_TTL_MS), batch);
    removed += n;
    if (n < batch) break;
  }
  return removed;
}

export interface PrecaptureRequest {
  repository: string;
  installationId: string;
  sha: string;
  url: string;
  ref: string;
  defaultBranch: string;
}

/**
 * AUTHZ-008: whether a deployment event starts a pre-capture. Only a successful deployment of the default
 * branch, only with the repository's setting on (off by default), and never for anything a pull request
 * deployed. The pre-capture itself checks again that production reports the commit.
 */
export function precaptureDecision(
  event: { state: string; ref?: string; defaultBranch?: string; environmentUrl: string | null; installationId: number | null },
  enabled: boolean,
): 'start' | 'disabled' | 'not_success' | 'not_default_branch' | 'unknown' {
  if (!enabled) return 'disabled';
  if (event.state !== 'success') return 'not_success';
  if (!event.ref || !event.defaultBranch || !event.environmentUrl || event.installationId === null) return 'unknown';
  if (event.ref !== event.defaultBranch && event.ref !== 'refs/heads/' + event.defaultBranch) return 'not_default_branch';
  return 'start';
}

export interface WebhookResponse {
  status: number;
  body: { ok: boolean; outcome?: string; reviewId?: string | null; reason?: string; code?: string; message?: string; retryable?: boolean };
}

const COMMAND_MARKER = 'command';
const ok = (outcome: string, extra: Partial<WebhookResponse['body']> = {}): WebhookResponse => ({ status: 200, body: { ok: true, outcome, ...extra } });

const snapshotOf = (pr: Awaited<ReturnType<GitHubPort['getPullRequest']>>): PullRequestSnapshot => ({
  number: pr.number,
  headSha: pr.headSha,
  baseSha: pr.baseSha,
  baseRef: pr.baseRef,
  author: pr.author,
  ...(pr.title ? { title: pr.title } : {}),
  isFork: pr.isFork,
  isDraft: pr.isDraft,
  labels: pr.labels,
  seq: pr.updatedAtMs,
});

export async function handleWebhook(ctx: WebhookContext, rawBody: Uint8Array, headers: Headers): Promise<WebhookResponse> {
  const received = await receiveWebhook({ secret: ctx.secret, rawBody, headers });
  if (!received.ok) {
    if (received.status === 401) {
      // AUDIT-004: logged and counted, never stored. The body was not parsed, so the only things known are
      // what the headers claim; the delivery id is reduced to a short, safe token before it is logged.
      const seen = (ctx.rejections ?? isolateRejections).note(ctx.clock.now());
      if (seen.previous) ctx.logger.warn('webhook_rejected_summary', { minute: seen.previous.minute, rejected: seen.previous.count });
      if (seen.log) {
        const delivery = (headers.get('x-github-delivery') ?? 'unknown').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64) || 'unknown';
        ctx.logger.warn('webhook_rejected', { delivery, reason: received.reason, rejectedThisMinute: seen.count });
      }
      return { status: 401, body: { ok: false, code: 'not_authorized', message: "The delivery is not signed with this deployment's webhook secret.", retryable: false, reason: received.reason } };
    }
    return { status: received.status, body: { ok: false, code: 'invalid_input', message: 'The delivery could not be read.', retryable: false, reason: received.reason } };
  }

  if (ctx.verified) await ctx.verified();
  const { event, deliveryId } = received;
  // `githubEvent`: a child's `event` field would replace the name of every line it logs.
  const log = ctx.logger.child({ deliveryId, githubEvent: received.eventName });
  try {
    switch (event.kind) {
      case 'ignored':
        return ok('ignored', { reason: event.reason });
      case 'installation':
        // One transaction for every repository of the event, however many the installation has.
        await ctx.store.putStates(event.repositories.map((repository) => [installationKey(repository), String(event.installationId)] as const));
        // STORE-006: a repository that is gone takes its production-baseline cache entries with it.
        if (event.removed?.length) await ctx.store.deleteBaselineCache(event.removed);
        log.info('installation_event', { action: event.action, installationId: event.installationId, repositories: event.repositories.length });
        return ok('installation_recorded');
      case 'deployment_status': {
        // Deployment discovery polls GitHub when a review runs. The event itself starts only the opt-in
        // pre-capture of a default-branch deployment (AUTHZ-008), and only when a maintainer turned it on.
        log.info('deployment_status', { repository: event.repository, sha: event.sha, state: event.state, environment: event.environment });
        const settings = await ctx.store.getRepoSettings(event.repository);
        const decision = precaptureDecision(event, settings.precapture.enabled);
        if (decision !== 'start' || !ctx.startPrecapture) return ok('noted', decision === 'start' ? {} : { reason: 'precapture_' + decision });
        await ctx.startPrecapture({
          repository: event.repository,
          installationId: String(event.installationId),
          sha: event.sha,
          url: event.environmentUrl!,
          ref: event.ref!,
          defaultBranch: event.defaultBranch!,
        });
        return ok('precapture_started');
      }
      case 'pull_request':
        return await onPullRequest(ctx, event, log);
      case 'command':
        return await onCommand(ctx, event, log);
      case 'check_run_action':
        return await onCheckRunAction(ctx, event, log);
      case 'rerun_requested':
        return await onRerunRequested(ctx, event, log);
      case 'comment_edited':
        return await onCommentEdited(ctx, event, log);
    }
  } catch (error) {
    const code = error instanceof YomoraiError ? error.code : 'internal';
    log.error('webhook_failed', { kind: event.kind, errorCode: code, error: error instanceof Error ? error.message : String(error) });
    // A retryable failure is answered 5xx so that GitHub's redelivery can be used; the coordinator deduplicates.
    if (error instanceof YomoraiError && !error.retryable) return ok('not_processed', { reason: code });
    return { status: 503, body: { ok: false, code: 'provider_unavailable', message: 'The delivery could not be processed now.', retryable: true } };
  }
}

interface Prepared {
  github: GitHubPort;
  agent: RepoAgentPort;
  setup: RepoSetup;
  pathTriggers: boolean;
  /** DEPLOY-008: why this deployment cannot run the configuration in force, if it cannot. */
  configIssues: ConfigIssue[];
}

/** An installed repository with no configuration file on its default branch and none saved in the dashboard. */
interface Unconfigured {
  unconfigured: true;
  github: GitHubPort;
}

/** Resolve the installation, read the configuration in force and make sure the agent has it. */
async function prepare(ctx: WebhookContext, repository: string, installationId: number | null): Promise<Prepared | Unconfigured | null> {
  const known = installationId === null ? await ctx.store.getState(installationKey(repository)) : String(installationId);
  if (!known) return null;
  if (installationId !== null && (await ctx.store.getState(installationKey(repository))) !== known) await ctx.store.putState(installationKey(repository), known);
  const github = await ctx.githubFor(known);
  const effective = await effectiveConfig(github, ctx.store, repository);
  if (!effective) return { unconfigured: true, github };
  const setup = setupFrom(repository, effective, known);
  const agent = ctx.agent(repository);
  await agent.configure(setup);
  return {
    github,
    agent,
    setup,
    pathTriggers: effective.config.triggers.paths.length > 0,
    configIssues: [
      ...hostedConfigIssues(effective.config),
      ...planProfileIssues(effective.config.models, ctx.plan ?? null),
      ...deploymentModelKeyIssues(effective.config.models, ctx.keyPolicy ?? null),
    ],
  };
}

/** A prepared repository, or null when it has no installation or no configuration. */
const configured = (p: Prepared | Unconfigured | null): Prepared | null => (p && !('unconfigured' in p) ? p : null);

/** Pull request actions after which the head commit may be new: the ones that would start a review. */
const NEW_HEAD_ACTIONS = new Set(['opened', 'reopened', 'synchronize', 'ready_for_review']);

async function publish(ctx: WebhookContext, p: Prepared, reviewId: string | null, log: Logger, reason?: string, opts: { comment?: boolean } = {}): Promise<Review | null> {
  const review = reviewId ? await p.agent.getReview(reviewId) : null;
  if (!review) return null;
  try {
    await publishReviewCheck(p.github, review, { dashboardUrl: ctx.dashboardUrl, store: ctx.store, ...(reason ? { reason } : {}) });
  } catch (error) {
    // The review state is already recorded; a check that could not be written is repaired by the next event.
    log.warn('check_run_not_published', { reviewId: review.id, error: error instanceof Error ? error.message : String(error) });
  }
  // GH-006: the consolidated comment says the review waits (and how to approve it), then that it runs.
  if (opts.comment) {
    try {
      await publishStatusComment(p.github, review, { dashboardUrl: ctx.dashboardUrl });
    } catch (error) {
      log.warn('status_comment_not_published', { reviewId: review.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return review;
}

/**
 * AUTHZ-009: the permissions of the author and of the delivery's sender (who opened the pull request or pushed
 * the head), read live from GitHub for this delivery, when the trust policy could approve it: the policy is
 * on, the head branch is in this repository, and the action is one the setting allows (policyMayApprove: any
 * of opened, reopened, ready_for_review and synchronize under `write`; only synchronize, whose sender is the
 * pusher, under `maintain` or `admin`). The agent checks the action again. A permission that could not be read is null, which never
 * approves anything. When the sender is the author, one read serves both.
 */
async function policyPermissions(p: Prepared, repository: string, event: PullRequestEvent, senderLogin: string, log: Logger): Promise<Pick<PullRequestEvent, 'author' | 'sender'> | undefined> {
  const min = p.setup.policy.trust.autoApproveAuthors;
  if (!min || event.pr.isFork || !policyMayApprove(min, event.action)) return undefined;
  const read = async (login: string, who: 'author' | 'sender'): Promise<Permission | null> => {
    if (login === '') return null;
    try {
      return await p.github.getPermission(repository, login);
    } catch (error) {
      log.warn(who + '_permission_unreadable', { repository, prNumber: event.pr.number, error: error instanceof Error ? error.name : 'error' });
      return null;
    }
  };
  const author = await read(event.pr.author, 'author');
  const sender = senderLogin === event.pr.author ? author : await read(senderLogin, 'sender');
  return { author: { login: event.pr.author, permission: author }, sender: { login: senderLogin, permission: sender } };
}

async function onPullRequest(ctx: WebhookContext, event: Extract<WebhookEvent, { kind: 'pull_request' }>, log: Logger): Promise<WebhookResponse> {
  const prepared = await prepare(ctx, event.repository, event.installationId);
  if (prepared && 'unconfigured' in prepared) {
    // DEPLOYOPS-011: no review starts; one neutral check on the head commit says what to do.
    if (!NEW_HEAD_ACTIONS.has(event.event.action)) return ok('not_configured');
    try {
      await publishUnconfiguredCheck(prepared.github, { repository: event.repository, headSha: event.event.pr.headSha, dashboardUrl: ctx.dashboardUrl }, ctx.suggestions ?? null);
    } catch (error) {
      log.warn('unconfigured_check_not_published', { error: error instanceof Error ? error.message : String(error) });
      return ok('not_configured', { reason: 'unconfigured_check_failed' });
    }
    log.info('unconfigured_check', { repository: event.repository, prNumber: event.event.pr.number });
    return ok('not_configured', { reason: 'unconfigured_check_published' });
  }
  const p = configured(prepared);
  if (!p) return ok('not_configured');
  let delivery = event.event;
  // DEPLOY-008: a configuration that can never verify the preview is reported at once, before any approval.
  if (p.configIssues.length > 0 && delivery.action !== 'closed' && (!delivery.pr.isDraft || p.setup.policy.triggers.includeDrafts)) {
    try {
      await publishConfigCheck(p.github, { repository: event.repository, headSha: delivery.pr.headSha, issues: p.configIssues });
    } catch (error) {
      log.warn('config_check_not_published', { error: error instanceof Error ? error.message : String(error) });
    }
    log.info('pull_request_event', { repository: event.repository, prNumber: delivery.pr.number, action: delivery.action, outcome: 'invalid_config' });
    return ok('invalid_config', { reason: p.configIssues.map((i) => i.path).join(', ') });
  }
  // LIFE-010: path triggers need the changed paths, which the event does not carry.
  if (p.pathTriggers && delivery.action !== 'closed') {
    const files = await p.github.listChangedFiles(event.repository, delivery.pr.number);
    delivery = { ...delivery, changedPaths: files.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path])) };
  }
  const permissions = await policyPermissions(p, event.repository, delivery, event.sender, log);
  if (permissions) delivery = { ...delivery, ...permissions };
  const result = await p.agent.handlePullRequestEvent(delivery);
  log.info('pull_request_event', {
    repository: event.repository,
    prNumber: delivery.pr.number,
    action: delivery.action,
    outcome: result.outcome,
    reviewId: result.reviewId,
    superseded: result.superseded.length,
    cancelled: result.cancelled.length,
    approvedByPolicy: result.approvedByPolicy === true,
  });
  for (const id of [...result.superseded, ...result.cancelled]) await publish(ctx, p, id, log);
  // AUTHZ-009: approved by the trust policy for exactly this head; started like any approved review.
  if (result.outcome === 'created' && result.approvedByPolicy && result.reviewId) {
    const started = await start(ctx, p, result.reviewId, log);
    return ok(result.outcome, { reviewId: result.reviewId, reason: 'approved_by_policy:' + (started.body.outcome ?? '') });
  }
  // AUTHZ-001, GH-006: a new review waits; the check and the comment say how a maintainer approves exactly this commit.
  if (result.outcome === 'created') await publish(ctx, p, result.reviewId, log, undefined, { comment: true });
  // GH-010: a new head that no trigger reviews gets one neutral check with a Run review button.
  if (result.outcome === 'not_triggered' && NEW_HEAD_ACTIONS.has(delivery.action)) {
    try {
      await publishNotReviewedCheck(
        p.github,
        { repository: event.repository, prNumber: delivery.pr.number, headSha: delivery.pr.headSha, reason: result.reason ?? null, dashboardUrl: ctx.dashboardUrl },
        ctx.store,
      );
    } catch (error) {
      log.warn('not_reviewed_check_not_published', { error: error instanceof Error ? error.message : String(error) });
    }
  }
  return ok(result.outcome, { reviewId: result.reviewId, ...(result.reason ? { reason: result.reason } : {}) });
}

/** Tell the commenter why a command did nothing. The text is ours; the login is escaped. */
async function reply(p: Prepared, repository: string, prNumber: number, actor: string, message: string, log: Logger, tag = ''): Promise<void> {
  try {
    await p.github.upsertComment(repository, prNumber, COMMAND_MARKER, 'Yomorai did not act on the last command from ' + md(actor, 60) + '.\n\n' + md(message, 600) + (tag ? '\n' + tag : ''));
  } catch (error) {
    log.warn('command_reply_not_published', { error: error instanceof Error ? error.message : String(error) });
  }
}

/** After an approval was accepted: validate it again, start the execution and its workflow, and show progress. */
async function start(ctx: WebhookContext, p: Prepared, reviewId: string, log: Logger): Promise<WebhookResponse> {
  const started = await p.agent.startExecution(reviewId, { dashboardUrl: ctx.dashboardUrl });
  log.info('execution_start', { reviewId, started: started.ok, ...(started.ok ? {} : { reason: started.reason }) });
  // GH-006: the same comment now says the review runs; no second comment.
  await publish(ctx, p, reviewId, log, undefined, { comment: true });
  return ok(started.ok ? 'approved_and_started' : 'approved_not_started', { reviewId, ...(started.ok ? {} : { reason: started.reason }) });
}

async function onCommand(ctx: WebhookContext, event: Extract<WebhookEvent, { kind: 'command' }>, log: Logger): Promise<WebhookResponse> {
  const p = configured(await prepare(ctx, event.repository, event.installationId));
  if (!p) return ok('not_configured');
  const { repository, prNumber, actor } = event;
  // AUTHZ-004: the commenter's permission as GitHub reports it now, never a cached or claimed one.
  const permission = await p.github.getPermission(repository, actor);
  const refresh = async () => p.agent.requestReview({ pr: snapshotOf(await p.github.getPullRequest(repository, prNumber)), actor, permission, trigger: 'command' });

  switch (event.command) {
    case 'review':
      // AUTHZ-010: only someone who may approve starts a review from a comment; it is the approval of the head.
      return requestFromGitHub(ctx, p, { repository, prNumber, actor, permission, deliveryId: event.deliveryId, channel: 'comment', via: 'comment' }, log);
    case 'approve': {
      // A pull request opened before the App was installed is unknown here; learn its current head first.
      if (!(await p.agent.getPr(prNumber)) && permissionAtLeast(permission, 'write')) await refresh();
      const result = await p.agent.approve({ prNumber, sha: event.sha ?? '', actor, permission, channel: 'comment' });
      if (!result.ok) {
        logRefusal(ctx, log, permission, 'approval_denied', { repository, prNumber, actor, reason: result.reason });
        if (result.reason !== 'already_approved') await reply(p, repository, prNumber, actor, result.message, log);
        return ok('denied', { reason: result.reason });
      }
      return start(ctx, p, result.reviewId, log);
    }
    case 'cancel': {
      const review = await p.agent.currentReview(prNumber);
      if (!permissionAtLeast(permission, 'write')) {
        await reply(p, repository, prNumber, actor, 'Cancelling a review needs write permission on this repository.', log);
        return ok('denied', { reason: 'insufficient_permission' });
      }
      if (!review) return ok('nothing_to_cancel');
      const result = await p.agent.cancel({ reviewId: review.id, reason: 'cancelled_by_maintainer', actor: { type: 'user', id: actor } });
      if (result.ok) await publish(ctx, p, review.id, log);
      return ok(result.ok ? 'cancelled' : 'denied', { reviewId: review.id, ...(result.ok ? {} : { reason: result.reason }) });
    }
    case 'revoke': {
      const review = await p.agent.currentReview(prNumber);
      if (!review) return ok('nothing_to_revoke');
      const result = await p.agent.revoke({ reviewId: review.id, actor, permission });
      if (!result.ok) {
        await reply(
          p,
          repository,
          prNumber,
          actor,
          result.reason === 'insufficient_permission' ? 'Revoking an approval needs the permission that approving needs.' : 'There is no approval to revoke (' + result.reason + ').',
          log,
        );
        return ok('denied', { reviewId: review.id, reason: result.reason });
      }
      await publish(ctx, p, review.id, log);
      return ok('revoked', { reviewId: review.id });
    }
  }
}

async function onCheckRunAction(ctx: WebhookContext, event: Extract<WebhookEvent, { kind: 'check_run_action' }>, log: Logger): Promise<WebhookResponse> {
  if (event.identifier.startsWith('run:')) return onRunAction(ctx, event, log);
  if (!event.identifier.startsWith('approve:')) return ok('ignored', { reason: 'unknown_action' });
  const prefix = event.identifier.slice('approve:'.length).toLowerCase();
  // The button names a commit prefix; it must be the commit this check run is on.
  if (!/^[0-9a-f]{7,40}$/.test(prefix) || !event.headSha.startsWith(prefix)) return ok('ignored', { reason: 'action_does_not_match_check' });
  const p = configured(await prepare(ctx, event.repository, event.installationId));
  if (!p) return ok('not_configured');
  const reviewId = reviewIdOfCheck(event.externalId);
  const review = reviewId ? await p.agent.getReview(reviewId) : null;
  const prNumber = review?.target.prNumber ?? event.prNumbers[0];
  if (prNumber === undefined) return ok('ignored', { reason: 'no_pull_request' });
  const permission = await p.github.getPermission(event.repository, event.actor);
  const result = await p.agent.approve({ prNumber, sha: event.headSha, actor: event.actor, permission, channel: 'check_run' });
  if (!result.ok) {
    logRefusal(ctx, log, permission, 'approval_denied', { repository: event.repository, prNumber, actor: event.actor, reason: result.reason });
    if (result.reason !== 'already_approved') await reply(p, event.repository, prNumber, event.actor, result.message, log);
    return ok('denied', { reason: result.reason });
  }
  return start(ctx, p, result.reviewId, log);
}

/**
 * GH-010: **Run again** on the check of a finished review, or **Run review** on the check of a commit no trigger
 * reviewed. The button names the pull request and a commit prefix that must be the commit of that check; a press is
 * a request for a review of that commit by the person who pressed it, an approval only if they may approve
 * (AUTHZ-010). The pull request comes from the button because a fork's check run lists none.
 */
async function onRunAction(ctx: WebhookContext, event: Extract<WebhookEvent, { kind: 'check_run_action' }>, log: Logger): Promise<WebhookResponse> {
  const run = parseRunActionIdentifier(event.identifier);
  if (!run || !event.headSha.startsWith(run.shaPrefix)) return ok('ignored', { reason: 'action_does_not_match_check' });
  const p = configured(await prepare(ctx, event.repository, event.installationId));
  if (!p) return ok('not_configured');
  const prNumber = run.prNumber ?? (await prOfCheck(p, event));
  if (prNumber === undefined) return ok('ignored', { reason: 'no_pull_request' });
  const permission = await p.github.getPermission(event.repository, event.actor);
  return requestFromGitHub(
    ctx,
    p,
    { repository: event.repository, prNumber, actor: event.actor, permission, deliveryId: event.deliveryId, channel: 'check_run', headSha: event.headSha, via: 'button', externalId: event.externalId },
    log,
  );
}

/**
 * LIFE-019: GitHub's own Re-run of one of Yomorai's checks, or of every check of a commit.
 * - A review's check, the not-reviewed check, or the whole suite: the same request as the Run again button, by the
 *   event's sender.
 * - The configuration check or the unconfigured repository's check: the configuration is read again and that check
 *   is written again; no review is started from it.
 * A check run of another App, or another check, is ignored.
 */
async function onRerunRequested(ctx: WebhookContext, event: Extract<WebhookEvent, { kind: 'rerun_requested' }>, log: Logger): Promise<WebhookResponse> {
  const kind = event.source === 'check_suite' ? 'suite' : checkKind(event.checkName, event.externalId);
  if (kind === null) return ok('ignored', { reason: 'not_our_check' });
  const prepared = await prepare(ctx, event.repository, event.installationId);
  if (kind === 'config' || kind === 'unconfigured') return reevaluateConfig(ctx, prepared, event, log);
  const p = configured(prepared);
  if (!p) return ok('not_configured');
  const prNumber = await prOfCheck(p, event);
  if (prNumber === undefined) return ok('ignored', { reason: 'no_pull_request' });
  const permission = await p.github.getPermission(event.repository, event.actor);
  return requestFromGitHub(
    ctx,
    p,
    { repository: event.repository, prNumber, actor: event.actor, permission, deliveryId: event.deliveryId, channel: 'check_run', headSha: event.headSha, via: 'rerun', externalId: event.externalId },
    log,
  );
}

/**
 * DEPLOY-008, DEPLOYOPS-011: Re-run of the configuration check or of the unconfigured check reads the configuration
 * again and writes that check again. A configuration that can run now leaves the commit with the not-reviewed check
 * and its Run review button, so a maintainer decides to start it.
 */
async function reevaluateConfig(ctx: WebhookContext, prepared: Prepared | Unconfigured | null, event: Extract<WebhookEvent, { kind: 'rerun_requested' }>, log: Logger): Promise<WebhookResponse> {
  if (!prepared) return ok('not_configured');
  if ('unconfigured' in prepared) {
    await publishUnconfiguredCheck(prepared.github, { repository: event.repository, headSha: event.headSha, dashboardUrl: ctx.dashboardUrl }, ctx.suggestions ?? null);
    return ok('not_configured', { reason: 'unconfigured_check_published' });
  }
  if (prepared.configIssues.length > 0) {
    await publishConfigCheck(prepared.github, { repository: event.repository, headSha: event.headSha, issues: prepared.configIssues });
    return ok('invalid_config', { reason: prepared.configIssues.map((i) => i.path).join(', ') });
  }
  const prNumber = event.prNumbers[0];
  if (prNumber !== undefined) {
    await publishConfigResolved(prepared.github, { repository: event.repository, headSha: event.headSha, externalId: event.externalId });
    await publishNotReviewedCheck(prepared.github, { repository: event.repository, prNumber, headSha: event.headSha, reason: 'config_fixed', dashboardUrl: ctx.dashboardUrl }, ctx.store);
  }
  log.info('configuration_reevaluated', { repository: event.repository, sha: event.headSha });
  return ok('config_ok', { reason: 'not_reviewed_check_published' });
}

/**
 * The pull request a check belongs to: the review its external id names, the not-reviewed check's own pull request,
 * else the pull requests GitHub lists for it (none for a fork's head), else the open pull request whose head is the
 * check's commit.
 */
async function prOfCheck(p: Prepared, event: { externalId: string; prNumbers: number[]; headSha: string }): Promise<number | undefined> {
  const reviewId = reviewIdOfCheck(event.externalId);
  const review = reviewId ? await p.agent.getReview(reviewId) : null;
  if (review) return review.target.prNumber;
  const notReviewed = prOfNotReviewedCheck(event.externalId);
  if (notReviewed !== null) return notReviewed;
  if (event.prNumbers[0] !== undefined) return event.prNumbers[0];
  const reviews = await p.agent.listReviews();
  for (const r of reviews.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))) {
    if (r.target.headSha !== event.headSha) continue;
    const pr = await p.agent.getPr(r.target.prNumber);
    if (pr?.open && pr.headSha === event.headSha) return pr.number;
  }
  return undefined;
}

/**
 * AUTHZ-010, LIFE-019: a person asks from GitHub for a review of the pull request's current head: the comment
 * command, a check button or GitHub's Re-run. Only someone who may approve (the approver threshold, self-approval
 * and fork rules) starts one; it is their approval of that exact commit and the review starts at once. A finished
 * review of the head is run again as a new review. Anyone else is told who can, once per person and commit, and
 * nothing is created. A configuration the deployment cannot run starts nothing, and says why (DEPLOY-008).
 *
 * LIFE-004: a delivery is handled once. The coordinator keys the request by its delivery id in its bounded delivery
 * memory; whatever is answered before it (an old commit, a closed pull request) changes no state, and its reply is
 * written once per person and commit.
 */
async function requestFromGitHub(
  ctx: WebhookContext,
  p: Prepared,
  input: {
    repository: string;
    prNumber: number;
    actor: string;
    permission: Permission;
    deliveryId: string;
    channel: 'comment' | 'check_run';
    via: 'comment' | 'button' | 'rerun';
    /** The commit of the check that was pressed; it must still be the head. */
    headSha?: string;
    externalId?: string;
  },
  log: Logger,
): Promise<WebhookResponse> {
  const answer = await handleRequest(ctx, p, input, log);
  const fields = { repository: input.repository, prNumber: input.prNumber, actor: input.actor, via: input.via, outcome: answer.body.outcome, reviewId: answer.body.reviewId ?? null };
  if (answer.body.outcome === 'denied') logRefusal(ctx, log, input.permission, 'review_requested', fields);
  else log.info('review_requested', fields);
  return answer;
}

async function handleRequest(ctx: WebhookContext, p: Prepared, input: Parameters<typeof requestFromGitHub>[2], log: Logger): Promise<WebhookResponse> {
  const { repository, prNumber, actor } = input;
  const pr = await p.github.getPullRequest(repository, prNumber);
  if (!pr.open) return ok('ignored', { reason: 'pr_closed' });
  if (input.headSha !== undefined && pr.headSha !== input.headSha) {
    // A button or Re-run on the check of an older commit: only the current head can be reviewed.
    await refuse(
      p,
      { repository, prNumber, actor, headSha: input.headSha },
      'Commit ' + input.headSha.slice(0, 7) + ' is no longer the head of this pull request, so it is not reviewed again. Run the check of the latest commit (' + pr.headSha.slice(0, 7) + ') instead.',
      log,
    );
    return ok('ignored', { reason: 'sha_not_head' });
  }
  if (p.configIssues.length > 0) {
    // DEPLOY-008: the configuration cannot verify the preview, so no review is created, whoever asks.
    const why = p.configIssues.map((i) => i.path + ': ' + i.message).join('; ');
    await refuse(p, { repository, prNumber, actor, headSha: pr.headSha }, 'The configuration on the default branch cannot be run by this deployment, so no review was started: ' + why, log);
    try {
      await publishConfigCheck(p.github, { repository, headSha: pr.headSha, issues: p.configIssues });
    } catch (error) {
      log.warn('config_check_not_published', { error: error instanceof Error ? error.message : String(error) });
    }
    return ok('invalid_config', { reason: p.configIssues.map((i) => i.path).join(', ') });
  }
  const requested = await p.agent.requestReview({
    pr: snapshotOf(pr),
    actor,
    permission: input.permission,
    trigger: 'command',
    deliveryId: input.deliveryId,
    approve: { channel: input.channel, required: true },
  });
  if (!requested.ok) {
    if (requested.duplicate) return ok('duplicate', { reason: 'delivery_already_processed' });
    const min = await p.agent.minApproverPermission();
    const who =
      requested.reason === 'insufficient_permission'
        ? 'Starting a review from GitHub needs ' +
          min +
          ' permission or more (the permission that approving a review needs); ' +
          actor +
          ' has ' +
          input.permission +
          '. Ask a maintainer to start it, or request it from the dashboard, where it waits for their approval.'
        : (requested.message ?? 'A review could not be started (' + requested.reason + ').');
    await refuse(p, { repository, prNumber, actor, headSha: pr.headSha }, who, log);
    // GH-010: a refused Run review is also explained on the check that was pressed.
    if (input.externalId !== undefined && checkKind(CHECK_NAME, input.externalId) === 'not_reviewed') {
      try {
        await publishNotReviewedCheck(p.github, { repository, prNumber, headSha: pr.headSha, refusal: { actor, message: who }, dashboardUrl: ctx.dashboardUrl }, ctx.store);
      } catch (error) {
        log.warn('not_reviewed_check_not_published', { error: error instanceof Error ? error.message : String(error) });
      }
    }
    return ok('denied', { reason: requested.reason });
  }
  if (requested.duplicate) {
    // The first delivery approved this review but did not get to start it (a retryable failure): start it now.
    const review = await p.agent.getReview(requested.reviewId);
    if (review?.state === 'queued') return start(ctx, p, requested.reviewId, log);
    return ok('duplicate', { reviewId: requested.reviewId, reason: 'delivery_already_processed' });
  }
  if (requested.rerunOf) await markRerun(p.github, ctx.store, p.agent, requested.rerunOf, requested.reviewId, ctx.dashboardUrl, log);
  if (requested.approved) {
    const started = await start(ctx, p, requested.reviewId, log);
    return ok(started.body.outcome ?? 'approved', { reviewId: requested.reviewId, ...(requested.rerun ? { reason: 'rerun' } : {}) });
  }
  // A review of the head is already queued or running: nothing new; the check and comment already show it.
  return ok('existing', { reviewId: requested.reviewId, reason: 'already_' + requested.state });
}

/**
 * Tell a person why their request started nothing, in the one command-reply comment. The same refusal of the same
 * person for the same commit is written once: a repeated press, or a redelivery, does not rewrite it.
 */
async function refuse(p: Prepared, to: { repository: string; prNumber: number; actor: string; headSha: string }, message: string, log: Logger): Promise<void> {
  const tag = '<!-- yomorai:refusal:' + to.actor.toLowerCase().replace(/[^a-z0-9-]/g, '') + ':' + to.headSha + ' -->';
  try {
    const own = p.github.ownCommentId ? await p.github.ownCommentId(to.repository, to.prNumber, COMMAND_MARKER) : null;
    if (own !== null) {
      const current = (await p.github.listComments(to.repository, to.prNumber)).find((c) => c.id === own);
      if (current?.body.includes(tag)) return;
    }
  } catch (error) {
    log.warn('command_reply_not_read', { error: error instanceof Error ? error.message : String(error) });
  }
  await reply(p, to.repository, to.prNumber, to.actor, message, log, tag);
}

/**
 * GH-006: a person edited the consolidated comment. Ticking its approval checkbox is `/yomorai approve <sha>` by
 * that person, for the SHA the checkbox is bound to, through the same validator (live permission, self-approval,
 * exact head). It counts only on this App's own comment, and only while that SHA is the head.
 */
async function onCommentEdited(ctx: WebhookContext, event: Extract<WebhookEvent, { kind: 'comment_edited' }>, log: Logger): Promise<WebhookResponse> {
  const sha = tickedApproval(event.previousBody, event.body);
  if (!sha) return ok('ignored', { reason: 'no_approval_ticked' });
  // LIFE-004, LIFE-020: a redelivered edit is answered as processed once. Pull request events are deduplicated
  // by the coordinator; a tick is deduplicated here, so a refusal is not explained twice. The delivery is
  // claimed atomically before it is handled, so of two concurrent copies exactly one is handled; a failure
  // releases the claim, so a delivery that failed retryably can still be redelivered, and a claim left by a
  // run that died is taken over after ten minutes. The scheduled run removes records after seven days.
  const seenKey = DELIVERY_KEY_PREFIX + 'comment_edited:' + event.deliveryId;
  const claimed = await ctx.store.claimState(seenKey, CLAIM_PENDING, { value: CLAIM_PENDING, before: iso(ctx.clock.now() - CLAIM_STALE_MS) });
  if (!claimed) return ok('duplicate', { reason: 'delivery_already_processed' });
  let result: WebhookResponse;
  try {
    result = await handleTick(ctx, event, sha, log);
  } catch (error) {
    await ctx.store.deleteState(seenKey).catch(() => {});
    throw error;
  }
  await ctx.store.putState(seenKey, result.body.outcome ?? 'handled');
  return result;
}

async function handleTick(ctx: WebhookContext, event: Extract<WebhookEvent, { kind: 'comment_edited' }>, sha: string, log: Logger): Promise<WebhookResponse> {
  const p = configured(await prepare(ctx, event.repository, event.installationId));
  if (!p) return ok('not_configured');
  const { repository, prNumber, actor } = event;
  // The checkbox must be on this App's own consolidated comment, never a look-alike written by someone else.
  const own = p.github.ownCommentId ? await p.github.ownCommentId(repository, prNumber, COMMENT_MARKER) : null;
  if (own === null || own !== event.commentId) return ok('ignored', { reason: 'not_own_comment' });
  // A box for a commit that is no longer the head is stale: the comment already shows the newer commit.
  const pr = await p.agent.getPr(prNumber);
  if (!pr || !pr.open || pr.headSha !== sha) return ok('ignored', { reason: 'sha_not_head' });
  const permission = await p.github.getPermission(repository, actor);
  const result = await p.agent.approve({ prNumber, sha, actor, permission, channel: 'comment' });
  if (!result.ok) {
    logRefusal(ctx, log, permission, 'approval_denied', { repository, prNumber, actor, reason: result.reason, via: 'checkbox' });
    // The box is unticked again and the refusal explained, as for the command.
    const current = await p.agent.currentReview(prNumber);
    if (current) await publish(ctx, p, current.id, log, undefined, { comment: true });
    if (result.reason !== 'already_approved') await reply(p, repository, prNumber, actor, result.message, log);
    return ok('denied', { reason: result.reason });
  }
  return start(ctx, p, result.reviewId, log);
}
