import type { GitHubPort } from '@yomorai/core';
import { CHECK_NAME, checkExternalId, renderPendingCheck, renderUnconfiguredCheck, reviewLink, SUGGESTION_DEPLOYMENTS, UNCONFIGURED_EXTERNAL_ID } from '@yomorai/reporting';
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
    reason: opts.reason ?? review.cancelReason,
    failure: review.failure,
  });
  const detailsUrl = reviewLink(review.id, { dashboardUrl: opts.dashboardUrl });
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

/** The review id carried by a check run's external id, or null when the check is not ours. */
export function reviewIdOfCheck(externalId: string): string | null {
  const prefix = checkExternalId('');
  return externalId.startsWith(prefix) && externalId.length > prefix.length ? externalId.slice(prefix.length) : null;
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
