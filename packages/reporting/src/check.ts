/**
 * Check-run output for every review state (GH-001). Pure: the caller adds the
 * repository, SHA, name and external id and sends it through `GitHubPort`.
 */
import type { CheckRunInput } from '@yomorai/core';
import type { Review, ReviewReport, ReviewState } from '@yomorai/schemas';
import { renderDetails, renderSummary, type CommentOptions } from './comment.ts';
import { code, link, md, reviewLink, safeUrl, type LinkOptions } from './markdown.ts';
import { plural, shortSha, viewOf } from './model.ts';

export type CheckOutput = Pick<CheckRunInput, 'status' | 'conclusion' | 'title' | 'summary' | 'text' | 'actions'>;

/** GitHub's documented maximum for a check action identifier. */
const ACTION_IDENTIFIER_MAX = 20;

/**
 * The identifier GitHub sends back when the Approve button is pressed. GitHub
 * limits it to 20 characters, so it carries the first 12 of the SHA; the
 * webhook also delivers the check run's full head SHA, which the receiver
 * must match against this prefix before approving.
 */
export function approveActionIdentifier(headSha: string): string {
  return ('approve:' + headSha).slice(0, ACTION_IDENTIFIER_MAX);
}

export interface PendingCheckInput extends LinkOptions {
  state: ReviewState;
  headSha: string;
  /** Why the review is in this state, when known. */
  reason?: string | null;
  /** Where a person completes the sign-in (state `awaiting_human_auth`). */
  humanAuth?: { url: string; expiresAt?: string | null } | null;
  /** The failing stage and stable error code (state `failed`). */
  failure?: { code: string; stage: string | null; message?: string | null } | null;
  reviewId?: string | null;
}

const reasonLine = (reason: string | null | undefined): string => (reason?.trim() ? `\n\nReason: ${md(reason, 400)}` : '');

/** Check output for a review that has no finished report. */
export function renderPendingCheck(input: PendingCheckInput): CheckOutput {
  const sha7 = shortSha(input.headSha);
  const commit = code(sha7);
  const dashboard = input.reviewId ? reviewLink(input.reviewId, input) : null;
  const more = dashboard ? '\n\n' + link('Open the review in the dashboard', dashboard) : '';
  switch (input.state) {
    case 'pending_approval':
      return {
        status: 'completed',
        conclusion: 'action_required',
        title: `Approval required for ${sha7}`,
        summary:
          [
            `This review has not started. Someone with permission to approve must approve commit ${commit} before any page is opened.`,
            '',
            'To approve, do one of the following:',
            '',
            `- Comment ${code('/yomorai approve ' + sha7)} on the pull request.`,
            `- Press **Approve ${sha7}** on this check.`,
            '',
            `The approval covers this commit only (${code(input.headSha, 64)}). A new commit needs a new approval.`,
          ].join('\n') +
          reasonLine(input.reason) +
          more,
        actions: [{ label: `Approve ${sha7}`, description: 'Review exactly this commit', identifier: approveActionIdentifier(input.headSha) }],
      };
    case 'queued':
      return { status: 'in_progress', title: 'Review queued', summary: `The review of commit ${commit} is queued and has not produced results yet.` + reasonLine(input.reason) + more };
    case 'running':
      return { status: 'in_progress', title: 'Review in progress', summary: `The review of commit ${commit} is running. Results appear here when it finishes.` + reasonLine(input.reason) + more };
    case 'awaiting_human_auth': {
      const url = safeUrl(input.humanAuth?.url);
      const expires = input.humanAuth?.expiresAt ? ` The session expires at ${md(input.humanAuth.expiresAt, 40)}.` : '';
      return {
        status: 'completed',
        conclusion: 'action_required',
        title: 'Sign-in required to continue',
        summary:
          `The review of commit ${commit} is paused: a scenario needs a person to complete a sign-in.\n\n` +
          (url ? `${link('Open the sign-in session', url)}.${expires}` : 'No sign-in session link is available; open the review in the dashboard to continue.') +
          '\n\nThe review resumes when the sign-in is completed and stops when the session expires.' +
          reasonLine(input.reason) +
          more,
      };
    }
    case 'cancelled':
      return {
        status: 'completed',
        conclusion: 'cancelled',
        title: 'Review cancelled',
        summary: `The review of commit ${commit} was cancelled. No result was produced for it.` + reasonLine(input.reason) + more,
      };
    case 'superseded':
      return {
        status: 'completed',
        conclusion: 'neutral',
        title: 'Replaced by a newer commit',
        summary: `A newer commit replaced the review of ${commit}. This commit was not reviewed to completion; see the check on the latest commit.` + reasonLine(input.reason) + more,
      };
    case 'failed': {
      const f = input.failure;
      const stage = f?.stage ? code(f.stage, 64) : 'an unknown stage';
      const codeText = f?.code ? code(f.code, 64) : code('internal');
      return {
        status: 'completed',
        conclusion: 'failure',
        title: f?.stage
          ? `Review failed at ${String(f.stage)
              .replace(/[^a-z0-9_]/gi, '')
              .slice(0, 40)}`
          : 'Review failed',
        summary:
          `The review of commit ${commit} did not finish: stage ${stage} failed with error code ${codeText}.` +
          (f?.message?.trim() ? `\n\n${md(f.message, 400)}` : '') +
          '\n\nThis is a failure of the review itself, not a finding about the pull request.' +
          reasonLine(input.reason) +
          more,
      };
    }
    case 'budget_exhausted':
      return {
        status: 'completed',
        conclusion: 'neutral',
        title: 'Partial review: budget exhausted',
        summary:
          `**◌ Partial review** — the budget was exhausted before the review of commit ${commit} finished. Whatever was produced is partial and supports no verdict.` + reasonLine(input.reason) + more,
      };
    case 'succeeded':
    default:
      return {
        status: 'completed',
        conclusion: 'neutral',
        title: 'Review finished',
        summary: `The review of commit ${commit} finished, but no report is available to show here.` + reasonLine(input.reason) + more,
      };
  }
}

/** The parts of a review record the check needs. A full `Review` fits. */
export type CheckReview = Pick<Review, 'state'> & Partial<Pick<Review, 'failure' | 'cancelReason' | 'partial'>>;

export interface CheckOptions extends CommentOptions {
  reason?: string | null;
  humanAuth?: PendingCheckInput['humanAuth'];
  /**
   * PERF-006: the report is published while performance measurement still runs. The check stays
   * `in_progress` with no conclusion until the final publication replaces it.
   */
  interim?: boolean;
}

function finishedTitle(report: ReviewReport, conclusion: ReviewReport['conclusion'], budgetExhausted: boolean): string {
  const view = viewOf(report);
  if (budgetExhausted) return 'Partial review: budget exhausted';
  if (conclusion === 'failure') return `${plural(view.counts.confirmed_regression, 'confirmed regression')}, ${plural(view.counts.unintended_change, 'unintended change')}`;
  if (conclusion === 'neutral') return report.partial ? 'No verdict: partial review' : `No verdict: ${view.counts.inconclusive} inconclusive`;
  // GH-009: the title agrees with the comment's verdict sentence.
  const undescribed = view.counts.unintended_change + view.counts.inconclusive;
  if (undescribed > 0) return `Worth a look: ${plural(undescribed, 'change')} not in the description`;
  if (view.counts.intended_change > 0) return 'Looks as intended';
  return 'No differences';
}

/**
 * Check output for a review. A finished review maps the report's conclusion to
 * `success`, `failure` or `neutral`; a partial review is never `success`.
 * Every other state is rendered by `renderPendingCheck`.
 */
export function renderCheck(report: ReviewReport | null, review: CheckReview, opts: CheckOptions = {}): CheckOutput {
  const finished = review.state === 'succeeded' || review.state === 'budget_exhausted' || (opts.interim === true && review.state === 'running');
  if (!report || !finished) {
    return renderPendingCheck({
      state: review.state,
      headSha: report?.target.headSha ?? '',
      reason: opts.reason ?? review.cancelReason ?? null,
      humanAuth: opts.humanAuth ?? null,
      failure: review.failure ?? null,
      reviewId: report?.reviewId ?? null,
      dashboardUrl: opts.dashboardUrl,
      reviewUrl: opts.reviewUrl,
      repository: opts.repository ?? report?.target.repository ?? null,
    });
  }
  if (opts.interim) {
    return {
      status: 'in_progress',
      title: 'Performance measurement still running',
      summary: '**◌ Results so far** — performance measurement has not finished; this check concludes when it does.\n\n' + renderSummary(report, opts),
      text: renderDetails(report, opts),
    };
  }
  const budgetExhausted = review.state === 'budget_exhausted';
  const partial = report.partial || review.partial === true || budgetExhausted;
  const conclusion: ReviewReport['conclusion'] = budgetExhausted ? 'neutral' : report.conclusion === 'success' && partial ? 'neutral' : report.conclusion;
  const shown: ReviewReport =
    partial && !report.partial
      ? {
          ...report,
          partial: true,
          conclusion,
          partialReasons: report.partialReasons?.length ? report.partialReasons : [budgetExhausted ? 'the budget was exhausted before the review finished' : 'the review was marked partial'],
        }
      : { ...report, conclusion };
  return {
    status: 'completed',
    conclusion,
    title: finishedTitle(shown, conclusion, budgetExhausted),
    summary: renderSummary(shown, opts),
    text: renderDetails(shown, opts),
  };
}
