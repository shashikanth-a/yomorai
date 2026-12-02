import type { GitHubDeploymentInfo, GitHubPort } from '@yomorai/core';
import {
  CHECK_NAME,
  checkExternalId,
  COMMENT_MARKER,
  hasStatusComment,
  renderNotReviewedCheck,
  renderPendingCheck,
  renderStatusComment,
  renderUnconfiguredCheck,
  reviewLink,
  safeEnvironmentName,
  SUGGESTION_DEPLOYMENTS,
  suggestionEnvironments,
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

/** The review id carried by a check run's external id, or null when the check is not of a review of ours. */
export function reviewIdOfCheck(externalId: string): string | null {
  const prefix = checkExternalId('');
  if (externalId === NOT_REVIEWED_CHECK_ID || externalId === CONFIG_CHECK_ID || externalId === UNCONFIGURED_EXTERNAL_ID) return null;
  return externalId.startsWith(prefix) && externalId.length > prefix.length ? externalId.slice(prefix.length) : null;
}

/** Whether a check run is one this App writes: its name and an external id of ours. */
export const isOwnCheck = (name: string, externalId: string): boolean => name === CHECK_NAME && externalId.startsWith(checkExternalId(''));

/** GH-010: the external id of the check of a commit that no trigger reviewed; one per commit. */
export const NOT_REVIEWED_CHECK_ID = 'yomorai:not-reviewed';

/**
 * GH-010: a commit the repository's triggers did not review gets one neutral check saying why, with a **Run review**
 * button. The external id is fixed, so the same commit always gets the same check run (idempotent per SHA).
 */
export async function publishNotReviewedCheck(
  github: GitHubPort,
  input: { repository: string; headSha: string; reason?: string | null; refusal?: { actor: string; message: string } | null; dashboardUrl: string | null },
): Promise<number> {
  const check = renderNotReviewedCheck({ headSha: input.headSha, reason: input.reason ?? null, refusal: input.refusal ?? null, dashboardUrl: input.dashboardUrl, repository: input.repository });
  return github.upsertCheckRun({
    repository: input.repository,
    headSha: input.headSha,
    name: CHECK_NAME,
    externalId: NOT_REVIEWED_CHECK_ID,
    status: check.status,
    ...(check.conclusion ? { conclusion: check.conclusion } : {}),
    title: check.title,
    summary: check.summary,
    ...(check.actions ? { actions: check.actions } : {}),
  });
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

/** DEPLOYOPS-011: how long the suggestion of one repository is reused: every pull request event would read it again. */
export const SUGGESTION_TTL_MS = 10 * 60_000;
/** Deployments of one environment whose status is read, newest first, until one succeeded. */
const STATUSES_PER_ENVIRONMENT = 3;

type SuggestionInputs = { homepage: string | null; deployments: GitHubDeploymentInfo[] };
/** DEPLOYOPS-011: suggestions by repository, each reused for `SUGGESTION_TTL_MS`. */
export interface SuggestionCache {
  now(): number;
  entries: Map<string, { at: number; value: SuggestionInputs }>;
}
export const createSuggestionCache = (now: () => number): SuggestionCache => ({ now, entries: new Map() });

/**
 * DEPLOYOPS-011: the homepage and the deployments the suggestion uses. The newest deployments are listed once,
 * without statuses; statuses are read only for the production and preview environments the suggestion picks,
 * newest first until one succeeded. Reused from `cache` for ten minutes.
 */
async function suggestionInputs(github: GitHubPort, repository: string, cache: SuggestionCache | null): Promise<SuggestionInputs> {
  const hit = cache?.entries.get(repository);
  if (cache && hit && cache.now() - hit.at < SUGGESTION_TTL_MS) return hit.value;
  const repo = await github.getRepository(repository);
  const listed = await github.listRecentDeployments(repository, SUGGESTION_DEPLOYMENTS, { statuses: false });
  const chosen = suggestionEnvironments(listed);
  const deployments: GitHubDeploymentInfo[] = [];
  for (const name of [chosen.production, chosen.preview]) {
    if (name === null) continue;
    for (const d of listed.filter((x) => safeEnvironmentName(x.environment) === name).slice(0, STATUSES_PER_ENVIRONMENT)) {
      const latest = await github.latestDeploymentStatus(repository, d.id);
      deployments.push({ ...d, statuses: latest ? [latest] : [] });
      if (latest?.state === 'success') break;
    }
  }
  const value = { homepage: repo.homepage ?? null, deployments };
  if (cache) {
    // A Worker serves a bounded number of repositories at once; the bound only guards memory.
    if (cache.entries.size >= 500) cache.entries.clear();
    cache.entries.set(repository, { at: cache.now(), value });
  }
  return value;
}

/**
 * DEPLOYOPS-011: the neutral check of a repository that has no configuration, with a suggested configuration
 * built from what the installation can read. It reads the repository and its newest deployments (metadata and
 * deployments: read) and writes one check run (checks: write): no permission beyond what the App has (GH-004),
 * no review, no commit. The external id is fixed, so the same commit always gets the same check run.
 */
export async function publishUnconfiguredCheck(github: GitHubPort, input: { repository: string; headSha: string; dashboardUrl: string | null }, cache: SuggestionCache | null = null): Promise<number> {
  const { homepage, deployments } = await suggestionInputs(github, input.repository, cache);
  const check = renderUnconfiguredCheck({ repository: input.repository, homepage, deployments, dashboardUrl: input.dashboardUrl });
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
