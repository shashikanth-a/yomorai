import type { GitHubPort } from '@yomorai/core';
import { CHECK_NAME, checkExternalId, COMMENT_MARKER, hasStatusComment, renderPendingCheck, renderStatusComment, reviewLink } from '@yomorai/reporting';
import type { Review } from '@yomorai/schemas';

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
