import type { GitHubPort } from '@yomorai/core';
import {
  CHECK_NAME,
  checkExternalId,
  COMMENT_MARKER,
  hasStatusComment,
  renderPendingCheck,
  renderStatusComment,
  renderUnconfiguredCheck,
  reviewLink,
  SUGGESTION_DEPLOYMENTS,
  UNCONFIGURED_EXTERNAL_ID,
} from '@yomorai/reporting';
import type { ConfigIssue, Review } from '@yomorai/schemas';
import { escapeMarkdown } from '@yomorai/security';

/**
 * The check run of a review that has no report yet (GH-001): waiting for
 * approval (`action_required`, with the command and the button that approve
 * exactly this commit, AUTHZ-001), queued, running, cancelled, replaced or
 * failed. The finished report is published by the engine's publisher.
 */
export async function publishReviewCheck(github: GitHubPort, review: Review, opts: { dashboardUrl: string | null; reason?: string | null }): Promise<number> {
  const check = renderPendingCheck({
    state: review.state,
    headSha: review.target.headSha,
    reviewId: review.id,
    dashboardUrl: opts.dashboardUrl,
    repository: review.target.repository,
    reason: opts.reason ?? review.cancelReason,
    failure: review.failure,
  });
  const detailsUrl = reviewLink(review.id, { dashboardUrl: opts.dashboardUrl, repository: review.target.repository });
  return github.upsertCheckRun({
    repository: review.target.repository,
    headSha: review.target.headSha,
    name: CHECK_NAME,
    externalId: checkExternalId(review.id),
    status: check.status,
    ...(check.conclusion ? { conclusion: check.conclusion } : {}),
    title: check.title,
    summary: check.summary,
    ...(check.text === undefined ? {} : { text: check.text }),
    ...(check.actions ? { actions: check.actions } : {}),
    ...(detailsUrl ? { detailsUrl } : {}),
  });
}

/**
 * GH-006: the single consolidated pull-request comment (the report's marker) while the review has no report:
 * waiting for approval, with the SHA, the approval checkbox, the dashboard link and the command; then queued
 * or running. Any other state leaves the comment alone (the report, or the check, says what happened).
 * Returns false when nothing was written.
 */
export async function publishStatusComment(github: GitHubPort, review: Review, opts: { dashboardUrl: string | null }): Promise<boolean> {
  if (!hasStatusComment(review.state)) return false;
  const body = renderStatusComment({
    state: review.state,
    headSha: review.target.headSha,
    reviewId: review.id,
    repository: review.target.repository,
    dashboardUrl: opts.dashboardUrl,
    approver: review.approval?.approver ?? null,
    channel: review.approval?.channel ?? null,
  });
  await github.upsertComment(review.target.repository, review.target.prNumber, COMMENT_MARKER, body);
  return true;
}

/**
 * GH-007: the dashboard URL used in links. `DASHBOARD_URL` when it is set; otherwise the origin the deployment
 * was reached at (the request being served), which on Cloudflare is always one of the Worker's own routes:
 * its workers.dev hostname or a custom domain. Null only when neither is known.
 */
export function dashboardUrlOf(configured: string | null | undefined, requestUrl?: string | null): string | null {
  const set = configured?.trim();
  if (set) return set;
  if (!requestUrl) return null;
  try {
    const u = new URL(requestUrl);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch {
    return null;
  }
}

/** The review id carried by a check run's external id, or null when the check is not ours. */
export function reviewIdOfCheck(externalId: string): string | null {
  const prefix = checkExternalId('');
  return externalId.startsWith(prefix) && externalId.length > prefix.length ? externalId.slice(prefix.length) : null;
}

/** The external id of the check that reports a configuration problem of a commit, not of a review. */
export const CONFIG_CHECK_ID = 'yomorai:config';

/**
 * DEPLOY-008: a configuration the deployment cannot run, reported on the pull request's commit as soon as the
 * pull request arrives: no review is created, nothing waits for approval and nothing is spent.
 */
export async function publishConfigCheck(github: GitHubPort, input: { repository: string; headSha: string; issues: ConfigIssue[] }): Promise<number> {
  const lines = input.issues.map((i) => '- `' + escapeMarkdown(i.path, 120) + '`: ' + escapeMarkdown(i.message, 600));
  return github.upsertCheckRun({
    repository: input.repository,
    headSha: input.headSha,
    name: CHECK_NAME,
    externalId: CONFIG_CHECK_ID,
    status: 'completed',
    conclusion: 'failure',
    title: 'Configuration cannot verify the preview',
    summary:
      'Yomorai did not start a review of this commit: the configuration on the default branch cannot be run by this deployment.\n\n' +
      lines.join('\n') +
      '\n\nFix the configuration on the default branch, then push a new commit.',
  });
}

/**
 * DEPLOYOPS-011: the neutral check of a repository that has no configuration, with a suggested configuration
 * built from what the installation can read. It reads the repository and its newest deployments (metadata and
 * deployments: read) and writes one check run (checks: write): no permission beyond what the App has (GH-004),
 * no review, no commit. The external id is fixed, so the same commit always gets the same check run.
 */
export async function publishUnconfiguredCheck(github: GitHubPort, input: { repository: string; headSha: string; dashboardUrl: string | null }): Promise<number> {
  const repo = await github.getRepository(input.repository);
  const deployments = await github.listRecentDeployments(input.repository, SUGGESTION_DEPLOYMENTS);
  const check = renderUnconfiguredCheck({ repository: input.repository, homepage: repo.homepage ?? null, deployments, dashboardUrl: input.dashboardUrl });
  return github.upsertCheckRun({
    repository: input.repository,
    headSha: input.headSha,
    name: CHECK_NAME,
    externalId: UNCONFIGURED_EXTERNAL_ID,
    status: 'completed',
    conclusion: 'neutral',
    title: check.title,
    summary: check.summary,
    text: check.text,
    ...(check.configUrl ? { detailsUrl: check.configUrl } : {}),
  });
}
