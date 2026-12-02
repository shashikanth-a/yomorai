import type { CoordinatorFacade } from '@yomorai/api';
import { iso, type Clock, type DeliveryResult, type GitHubPort, type MetadataStore, type OpResult, type PullRequestEvent, type PullRequestSnapshot } from '@yomorai/core';
import { receiveWebhook, type WebhookEvent } from '@yomorai/github';
import { YomoraiError, permissionAtLeast, type AuditInput, type Review } from '@yomorai/schemas';
import { escapeMarkdown } from '@yomorai/security';
import type { Logger } from '@yomorai/telemetry';
import { publishReviewCheck, publishUnconfiguredCheck, reviewIdOfCheck } from './checks.ts';
import { effectiveConfig, installationKey, setupFrom } from './repo-config.ts';
import type { RepoSetup } from './repo-core.ts';

/**
 * GitHub webhook intake for the Worker.
 *
 * Order of work for every delivery:
 *   1. verify the signature over the raw body (LIFE-009); a delivery that
 *      fails is audited, answered 401 and changes nothing;
 *   2. parse it into one of the few events the engine acts on;
 *   3. hand it to the repository's agent, the single writer of review state.
 *
 * Every approval channel here ends in the agent's `approve`, with the
 * approver's permission fetched from GitHub at that moment (AUTHZ-004,
 * AUTHZ-006). Execution starts only through `startExecution`, which checks
 * the approval again (AUTHZ-007).
 */

/** The repository agent as the webhook handler and the API host use it. */
export interface RepoAgentPort extends CoordinatorFacade {
  configure(setup: RepoSetup): Promise<void>;
  handlePullRequestEvent(event: PullRequestEvent): Promise<DeliveryResult>;
  startExecution(reviewId: string): Promise<OpResult>;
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
  /** AUTHZ-008: start the production-baseline pre-capture of a default-branch deployment. */
  startPrecapture?(input: PrecaptureRequest): Promise<void>;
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
  isFork: pr.isFork,
  isDraft: pr.isDraft,
  labels: pr.labels,
  seq: pr.updatedAtMs,
});

export async function handleWebhook(ctx: WebhookContext, rawBody: Uint8Array, headers: Headers): Promise<WebhookResponse> {
  const received = await receiveWebhook({ secret: ctx.secret, rawBody, headers });
  if (!received.ok) {
    if (received.status === 401) {
      // The body was not parsed, so the only things known are what the headers claim.
      const delivery = (headers.get('x-github-delivery') ?? 'unknown').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64) || 'unknown';
      const record: AuditInput = {
        timestamp: iso(ctx.clock.now()),
        actor: { type: 'system', id: 'webhook' },
        action: 'webhook_rejected',
        target: { subject: 'delivery:' + delivery },
        outcome: 'denied',
        reason: received.reason,
      };
      await ctx.store.appendAudit(record);
      ctx.logger.warn('webhook_rejected', { delivery, reason: received.reason });
      return { status: 401, body: { ok: false, code: 'not_authorized', message: "The delivery is not signed with this deployment's webhook secret.", retryable: false, reason: received.reason } };
    }
    return { status: received.status, body: { ok: false, code: 'invalid_input', message: 'The delivery could not be read.', retryable: false, reason: received.reason } };
  }

  const { event, deliveryId } = received;
  const log = ctx.logger.child({ deliveryId, event: received.eventName });
  try {
    switch (event.kind) {
      case 'ignored':
        return ok('ignored', { reason: event.reason });
      case 'installation':
        for (const repository of event.repositories) await ctx.store.putState(installationKey(repository), String(event.installationId));
        // STORE-006: a repository that is gone takes its production-baseline cache entries with it.
        for (const repository of event.removed ?? []) await ctx.store.deleteBaselineCache(repository);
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
  return { github, agent, setup, pathTriggers: effective.config.triggers.paths.length > 0 };
}

/** A prepared repository, or null when it has no installation or no configuration. */
const configured = (p: Prepared | Unconfigured | null): Prepared | null => (p && !('unconfigured' in p) ? p : null);

/** Pull request actions after which the head commit may be new: the ones that would start a review. */
const NEW_HEAD_ACTIONS = new Set(['opened', 'reopened', 'synchronize', 'ready_for_review']);

async function publish(ctx: WebhookContext, p: Prepared, reviewId: string | null, log: Logger, reason?: string): Promise<Review | null> {
  const review = reviewId ? await p.agent.getReview(reviewId) : null;
  if (!review) return null;
  try {
    await publishReviewCheck(p.github, review, { dashboardUrl: ctx.dashboardUrl, ...(reason ? { reason } : {}) });
  } catch (error) {
    // The review state is already recorded; a check that could not be written is repaired by the next event.
    log.warn('check_run_not_published', { reviewId: review.id, error: error instanceof Error ? error.message : String(error) });
  }
  return review;
}

async function onPullRequest(ctx: WebhookContext, event: Extract<WebhookEvent, { kind: 'pull_request' }>, log: Logger): Promise<WebhookResponse> {
  const prepared = await prepare(ctx, event.repository, event.installationId);
  if (prepared && 'unconfigured' in prepared) {
    // DEPLOYOPS-011: no review starts; one neutral check on the head commit says what to do.
    if (!NEW_HEAD_ACTIONS.has(event.event.action)) return ok('not_configured');
    await publishUnconfiguredCheck(prepared.github, { repository: event.repository, headSha: event.event.pr.headSha, dashboardUrl: ctx.dashboardUrl });
    log.info('unconfigured_check', { repository: event.repository, prNumber: event.event.pr.number });
    return ok('not_configured', { reason: 'unconfigured_check_published' });
  }
  const p = configured(prepared);
  if (!p) return ok('not_configured');
  let delivery = event.event;
  // LIFE-010: path triggers need the changed paths, which the event does not carry.
  if (p.pathTriggers && delivery.action !== 'closed') {
    const files = await p.github.listChangedFiles(event.repository, delivery.pr.number);
    delivery = { ...delivery, changedPaths: files.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path])) };
  }
  const result = await p.agent.handlePullRequestEvent(delivery);
  log.info('pull_request_event', {
    repository: event.repository,
    prNumber: delivery.pr.number,
    action: delivery.action,
    outcome: result.outcome,
    reviewId: result.reviewId,
    superseded: result.superseded.length,
    cancelled: result.cancelled.length,
  });
  // AUTHZ-001: a new review waits; the check says how a maintainer approves exactly this commit.
  if (result.outcome === 'created') await publish(ctx, p, result.reviewId, log);
  for (const id of [...result.superseded, ...result.cancelled]) await publish(ctx, p, id, log);
  return ok(result.outcome, { reviewId: result.reviewId, ...(result.reason ? { reason: result.reason } : {}) });
}

/** Tell the commenter why a command did nothing. The text is ours; the login is escaped. */
async function reply(p: Prepared, repository: string, prNumber: number, actor: string, message: string, log: Logger): Promise<void> {
  try {
    await p.github.upsertComment(repository, prNumber, COMMAND_MARKER, 'Yomorai did not act on the last command from ' + escapeMarkdown(actor, 60) + '.\n\n' + escapeMarkdown(message, 600));
  } catch (error) {
    log.warn('command_reply_not_published', { error: error instanceof Error ? error.message : String(error) });
  }
}

/** After an approval was accepted: validate it again, start the execution and its workflow, and show progress. */
async function start(ctx: WebhookContext, p: Prepared, reviewId: string, log: Logger): Promise<WebhookResponse> {
  const started = await p.agent.startExecution(reviewId);
  log.info('execution_start', { reviewId, started: started.ok, ...(started.ok ? {} : { reason: started.reason }) });
  await publish(ctx, p, reviewId, log);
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
    case 'review': {
      const requested = await refresh();
      if (!requested.ok) {
        await reply(
          p,
          repository,
          prNumber,
          actor,
          requested.reason === 'insufficient_permission' ? 'Requesting a review needs write permission on this repository.' : 'A review could not be requested (' + requested.reason + ').',
          log,
        );
        return ok('denied', { reason: requested.reason });
      }
      const review = await publish(ctx, p, requested.reviewId, log);
      return ok(requested.created ? 'created' : 'existing', { reviewId: review?.id ?? requested.reviewId });
    }
    case 'approve': {
      // A pull request opened before the App was installed is unknown here; learn its current head first.
      if (!(await p.agent.getPr(prNumber)) && permissionAtLeast(permission, 'write')) await refresh();
      const result = await p.agent.approve({ prNumber, sha: event.sha ?? '', actor, permission, channel: 'comment' });
      if (!result.ok) {
        log.info('approval_denied', { repository, prNumber, actor, reason: result.reason });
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
    log.info('approval_denied', { repository: event.repository, prNumber, actor: event.actor, reason: result.reason });
    if (result.reason !== 'already_approved') await reply(p, event.repository, prNumber, event.actor, result.message, log);
    return ok('denied', { reason: result.reason });
  }
  return start(ctx, p, result.reviewId, log);
}
