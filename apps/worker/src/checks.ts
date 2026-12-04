import type { GitHubDeploymentInfo, GitHubPort, MetadataStore } from '@yomorai/core';
import {
  CHECK_NAME,
  checkExternalId,
  code,
  COMMENT_MARKER,
  hasStatusComment,
  md,
  plainAuthorText,
  renderNotReviewedCheck,
  renderCheck,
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

/**
 * The check run of a review that has no report yet (GH-001): waiting for
 * approval (`action_required`, with the command and the button that approve
 * exactly this commit, AUTHZ-001), queued, running, cancelled, replaced or
 * failed. The finished report is published by the engine's publisher.
 */
export async function publishReviewCheck(github: GitHubPort, review: Review, opts: { dashboardUrl: string | null; reason?: string | null; store?: MetadataStore | null }): Promise<number> {
  const check = renderPendingCheck({
    state: review.state,
    headSha: review.target.headSha,
    reviewId: review.id,
    prNumber: review.target.prNumber,
    dashboardUrl: opts.dashboardUrl,
    repository: review.target.repository,
    reason: opts.reason ?? review.cancelReason,
    failure: review.failure,
  });
  const detailsUrl = reviewLink(review.id, { dashboardUrl: opts.dashboardUrl, repository: review.target.repository });
  const id = await github.upsertCheckRun({
    repository: review.target.repository,
    headSha: review.target.headSha,
    name: CHECK_NAME,
    externalId: checkExternalId(review.id),
    status: check.status,
    ...(check.conclusion ? { conclusion: check.conclusion } : {}),
    title: check.title,
    summary: check.summary,
    // An empty list removes a button an earlier state of this check carried.
    actions: check.actions ?? [],
    ...(check.text === undefined ? {} : { text: check.text }),
    ...(detailsUrl ? { detailsUrl } : {}),
  });
  if (opts.store) await retireNotReviewedCheck(github, opts.store, review, opts.dashboardUrl);
  return id;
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
  if (externalId.startsWith(NOT_REVIEWED_CHECK_ID) || externalId === CONFIG_CHECK_ID || externalId === UNCONFIGURED_EXTERNAL_ID) return null;
  return externalId.startsWith(prefix) && externalId.length > prefix.length ? externalId.slice(prefix.length) : null;
}

/** GH-010: the prefix of the external id of the check of a commit that no trigger reviewed (`<prefix>:<pr>`). */
export const NOT_REVIEWED_CHECK_ID = 'yomorai:not-reviewed';
/** One not-reviewed check per pull request and commit; the pull request is in the id, since a fork's check lists none. */
export const notReviewedCheckId = (prNumber: number): string => NOT_REVIEWED_CHECK_ID + ':' + prNumber;
/** The pull request a not-reviewed check belongs to, or null when the external id is not one. */
export function prOfNotReviewedCheck(externalId: string): number | null {
  const m = /^yomorai:not-reviewed:([1-9][0-9]{0,8})$/.exec(externalId);
  return m ? Number(m[1]) : null;
}
/** LIFE-020: the key prefix of the records of open not-reviewed checks in host state. */
export const NOT_REVIEWED_KEY_PREFIX = 'not-reviewed:';
const notReviewedKey = (repository: string, prNumber: number, headSha: string) => NOT_REVIEWED_KEY_PREFIX + repository + '#' + prNumber + '@' + headSha;
/**
 * LIFE-020: how long the record of an open not-reviewed check is kept. A commit first reviewed later than this
 * keeps its old not-reviewed check as it was (its Run review button then starts the review that already exists).
 */
const NOT_REVIEWED_RECORD_TTL_MS = 30 * 24 * 60 * 60_000;

/**
 * LIFE-020: the scheduled run removes not-reviewed check records older than thirty days, in bounded batches, so
 * commits that are never reviewed do not accumulate host state. Returns how many it removed.
 */
export async function pruneNotReviewedRecords(store: Pick<MetadataStore, 'pruneState'>, nowMs: number, opts: { batch?: number; passes?: number } = {}): Promise<number> {
  const batch = opts.batch ?? 500;
  const before = new Date(nowMs - NOT_REVIEWED_RECORD_TTL_MS).toISOString();
  let removed = 0;
  for (let pass = 0; pass < (opts.passes ?? 10); pass++) {
    const n = await store.pruneState(NOT_REVIEWED_KEY_PREFIX, before, batch);
    removed += n;
    if (n < batch) break;
  }
  return removed;
}

/**
 * What a check run of this App is, by its name and external id: a review's check (Run again, GitHub's Re-run), the
 * not-reviewed check (Run review), the configuration check or the unconfigured repository's check (re-evaluated, never
 * a review), or not ours.
 */
export function checkKind(name: string, externalId: string): 'review' | 'not_reviewed' | 'config' | 'unconfigured' | null {
  if (name !== CHECK_NAME) return null;
  if (externalId === CONFIG_CHECK_ID) return 'config';
  if (externalId === UNCONFIGURED_EXTERNAL_ID) return 'unconfigured';
  if (externalId === NOT_REVIEWED_CHECK_ID || prOfNotReviewedCheck(externalId) !== null) return 'not_reviewed';
  return reviewIdOfCheck(externalId) ? 'review' : null;
}

/**
 * GH-010: a commit the repository's triggers did not review gets one neutral check saying why, with a **Run review**
 * button naming the pull request. The external id is fixed per pull request, so the same commit always gets the same
 * check run. The check is remembered so that the first review of the commit retires it.
 */
export async function publishNotReviewedCheck(
  github: GitHubPort,
  input: { repository: string; prNumber: number; headSha: string; reason?: string | null; refusal?: { actor: string; message: string } | null; dashboardUrl: string | null },
  store: MetadataStore | null,
): Promise<number> {
  const check = renderNotReviewedCheck({
    headSha: input.headSha,
    prNumber: input.prNumber,
    reason: input.reason ?? null,
    refusal: input.refusal ?? null,
    dashboardUrl: input.dashboardUrl,
    repository: input.repository,
  });
  const id = await github.upsertCheckRun({
    repository: input.repository,
    headSha: input.headSha,
    name: CHECK_NAME,
    externalId: notReviewedCheckId(input.prNumber),
    status: check.status,
    ...(check.conclusion ? { conclusion: check.conclusion } : {}),
    title: check.title,
    summary: check.summary,
    ...(check.actions ? { actions: check.actions } : {}),
  });
  await store?.putState(notReviewedKey(input.repository, input.prNumber, input.headSha), 'open');
  return id;
}

/**
 * GH-010: once a review of a commit exists, its not-reviewed check (if one was written) says so and loses its Run
 * review button, so the commit does not show a stale "Not reviewed yet" beside the review's own check.
 */
async function retireNotReviewedCheck(github: GitHubPort, store: MetadataStore, review: Review, dashboardUrl: string | null): Promise<void> {
  const key = notReviewedKey(review.target.repository, review.target.prNumber, review.target.headSha);
  if ((await store.getState(key)) !== 'open') return;
  const check = renderNotReviewedCheck({ headSha: review.target.headSha, reviewedIn: review.id, dashboardUrl, repository: review.target.repository });
  await github.upsertCheckRun({
    repository: review.target.repository,
    headSha: review.target.headSha,
    name: CHECK_NAME,
    externalId: notReviewedCheckId(review.target.prNumber),
    status: check.status,
    ...(check.conclusion ? { conclusion: check.conclusion } : {}),
    title: check.title,
    summary: check.summary,
    actions: [],
  });
  // Retired: nothing more to do for this commit, so the record goes (LIFE-020).
  await store.deleteState(key);
}

/** The title of a finished review's check once its commit was reviewed again (LIFE-019). */
export const RERUN_TITLE = 'Superseded by a re-run of this commit';

/**
 * LIFE-019: after a re-run, the earlier review's check keeps its conclusion and its result, but its title says it was
 * superseded by the re-run, its summary links the new review, and its Run again button is gone. Two Yomorai checks on
 * one commit then read as history and current.
 */
export async function markRerun(
  github: GitHubPort,
  store: MetadataStore,
  agent: { getReview(id: string): Promise<Review | null> },
  previousId: string,
  rerunId: string,
  dashboardUrl: string | null,
  logger: { warn(event: string, fields: Record<string, unknown>): void },
): Promise<void> {
  try {
    const previous = await agent.getReview(previousId);
    if (!previous) return;
    const links = { dashboardUrl, repository: previous.target.repository };
    const report = await store.getReport(previous.id);
    const check = report
      ? renderCheck(report, { state: previous.state, partial: previous.partial, failure: previous.failure, cancelReason: previous.cancelReason }, links)
      : renderPendingCheck({ state: previous.state, headSha: previous.target.headSha, reviewId: previous.id, reason: previous.cancelReason, failure: previous.failure, ...links });
    const url = reviewLink(rerunId, links);
    const detailsUrl = reviewLink(previous.id, links);
    await github.upsertCheckRun({
      repository: previous.target.repository,
      headSha: previous.target.headSha,
      name: CHECK_NAME,
      externalId: checkExternalId(previous.id),
      status: 'completed',
      ...(check.conclusion ? { conclusion: check.conclusion } : {}),
      title: RERUN_TITLE,
      summary: '**Re-run:** this commit was reviewed again' + (url ? ' in [the newer review](' + url + ')' : '') + '. This check keeps the earlier result.\n\n' + check.summary,
      ...(check.text === undefined ? {} : { text: check.text }),
      actions: [],
      ...(detailsUrl ? { detailsUrl } : {}),
    });
  } catch (error) {
    logger.warn('rerun_check_not_updated', { reviewId: previousId, error: error instanceof Error ? error.message : String(error) });
  }
}

/** The external id of the check that reports a configuration problem of a commit, not of a review. */
export const CONFIG_CHECK_ID = 'yomorai:config';

/**
 * DEPLOY-008: a configuration the deployment cannot run, reported on the pull request's commit as soon as the
 * pull request arrives: no review is created, nothing waits for approval and nothing is spent.
 */
export async function publishConfigCheck(github: GitHubPort, input: { repository: string; headSha: string; issues: ConfigIssue[] }): Promise<number> {
  // GH-011: the path in a code span (shown as written: escapes inside one would show), the message as plain words.
  const lines = input.issues.map((i) => '- ' + code(i.path, 120) + ': ' + md(plainAuthorText(i.message), 600));
  return github.upsertCheckRun({
    repository: input.repository,
    headSha: input.headSha,
    name: CHECK_NAME,
    externalId: CONFIG_CHECK_ID,
    status: 'completed',
    conclusion: 'failure',
    // DEPLOY-008's preview issues keep their title; others (MODEL-015 profiles, MODEL-019 keys) get a general one.
    title: input.issues.every((i) => i.path.startsWith('environments.')) ? 'Configuration cannot verify the preview' : 'Configuration cannot run on this deployment',
    summary:
      'Yomorai did not start a review of this commit: the configuration on the default branch cannot be run by this deployment.\n\n' +
      lines.join('\n') +
      '\n\nFix the configuration on the default branch, then push a new commit.',
  });
}

/**
 * DEPLOY-008, DEPLOYOPS-011: Re-run of the configuration check (or of the unconfigured check) found a configuration
 * this deployment can run. That check says so; the commit's not-reviewed check carries the Run review button.
 */
export async function publishConfigResolved(github: GitHubPort, input: { repository: string; headSha: string; externalId: string }): Promise<number> {
  return github.upsertCheckRun({
    repository: input.repository,
    headSha: input.headSha,
    name: CHECK_NAME,
    externalId: input.externalId,
    status: 'completed',
    conclusion: 'neutral',
    title: 'Configuration can run now',
    summary:
      'The configuration on the default branch was read again and this deployment can run it. Nothing was started: press **Run review** on the "Not reviewed yet" check of this commit, comment `/yomorai review`, or push a new commit.',
    actions: [],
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
