import type { GitHubPort } from '@yomorai/core';
import { CHECK_NAME, checkExternalId, renderPendingCheck, reviewLink } from '@yomorai/reporting';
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
