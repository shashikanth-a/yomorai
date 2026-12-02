/**
 * Check-run output for every review state (GH-001). Pure: the caller adds the
 * repository, SHA, name and external id and sends it through `GitHubPort`.
 */
import type { CheckRunInput } from '@yomorai/core';
import type { Review, ReviewReport, ReviewState } from '@yomorai/schemas';
import { generatedAt, readerCounts, renderDetails, renderSummary, type CommentOptions } from './comment.ts';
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

/**
 * GH-010: the identifier of the **Run again** and **Run review** buttons. GitHub allows 20 characters. It names the
 * pull request (a fork's check run lists none) and a prefix of the SHA, at least 7 characters:
 * `run:<pr>:<sha prefix>`. The receiver matches the prefix against the check run's own head SHA, and acts only if
 * that pull request is open with that head; a press is a request for a review of that commit by whoever pressed it
 * (AUTHZ-010). Without a pull request number (or one too long to leave 7 characters of the SHA) it is
 * `run:<sha prefix>`.
 */
export function runActionIdentifier(headSha: string, prNumber?: number | null): string {
  const pr = prNumber !== undefined && prNumber !== null && prNumber > 0 ? String(prNumber) : '';
  const withPr = 'run:' + pr + ':';
  if (pr && ACTION_IDENTIFIER_MAX - withPr.length >= 7) return (withPr + headSha).slice(0, ACTION_IDENTIFIER_MAX);
  return ('run:' + headSha).slice(0, ACTION_IDENTIFIER_MAX);
}

/** What a Run identifier names: the pull request (when it carries one) and the SHA prefix; null if it is not one. */
export function parseRunActionIdentifier(identifier: string): { prNumber: number | null; shaPrefix: string } | null {
  const m = /^run:(?:([1-9][0-9]{0,8}):)?([0-9a-f]{7,40})$/.exec(identifier.toLowerCase());
  return m ? { prNumber: m[1] ? Number(m[1]) : null, shaPrefix: m[2]! } : null;
}

/** GH-010: the button on the check of a finished review: review the same commit again (LIFE-019). */
export const runAgainAction = (headSha: string, prNumber?: number | null): NonNullable<CheckOutput['actions']>[number] => ({
  label: 'Run again',
  description: 'Review this commit again',
  identifier: runActionIdentifier(headSha, prNumber),
});

/** The Run again button, on a check of a known commit only. */
const again = (headSha: string, prNumber?: number | null): Pick<CheckOutput, 'actions'> => (/^[0-9a-f]{40}$/.test(headSha) ? { actions: [runAgainAction(headSha, prNumber)] } : {});

const rerunHint = "\n\nA maintainer can press **Run again** on this check (or GitHub's **Re-run**) to review this commit again.";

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
  /** The pull request, which the Run again button names (GH-010). */
  prNumber?: number | null;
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
      // GH-011: a time in words, in UTC ("2 Dec 2026, 21:00 UTC"), never an ISO timestamp.
      const expires = input.humanAuth?.expiresAt ? ` The session expires at ${generatedAt(input.humanAuth.expiresAt)}.` : '';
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
        summary: `The review of commit ${commit} was cancelled. No result was produced for it.` + reasonLine(input.reason) + rerunHint + more,
        ...again(input.headSha, input.prNumber),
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
          rerunHint +
          more,
        ...again(input.headSha, input.prNumber),
      };
    }
    case 'budget_exhausted':
      return {
        status: 'completed',
        conclusion: 'neutral',
        title: 'Partial review: budget exhausted',
        summary:
          `**◌ Partial review** — the budget was exhausted before the review of commit ${commit} finished. Whatever was produced is partial and supports no verdict.` +
          reasonLine(input.reason) +
          rerunHint +
          more,
        ...again(input.headSha, input.prNumber),
      };
    case 'succeeded':
    default:
      return {
        status: 'completed',
        conclusion: 'neutral',
        title: 'Review finished',
        summary: `The review of commit ${commit} finished, but no report is available to show here.` + reasonLine(input.reason) + rerunHint + more,
        ...again(input.headSha, input.prNumber),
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
  const counted = readerCounts(report, view);
  if (counted.attention > 0) return `Worth a look: ${plural(counted.attention, 'change')} not in the description`;
  if (counted.intended > 0) return 'Looks as intended';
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
    // GH-010: a finished review can be run again for the same commit from the check itself.
    ...again(report.target.headSha, report.target.prNumber),
  };
}

/** Why no review was created for a commit, in words (LIFE-010 trigger reasons). */
const NOT_TRIGGERED: Record<string, string> = {
  draft: 'the pull request is a draft and drafts are not reviewed automatically',
  labels: 'the pull request has none of the labels that start a review',
  paths: 'the pull request changes none of the paths that start a review',
  paths_unknown: 'the changed files could not be read',
  base_branch: 'its base branch is not one that starts a review',
  event_not_enabled: 'this event does not start a review in this repository',
  config_fixed: 'the configuration could not run it when it arrived; it can now',
};

export interface NotReviewedCheckInput extends LinkOptions {
  headSha: string;
  /** The trigger's reason (LIFE-010), when known. */
  reason?: string | null;
  /** A press of **Run review** that was refused, explained to whoever looks at the check. */
  refusal?: { actor: string; message: string } | null;
  /** The pull request the Run review button names (GH-010). */
  prNumber?: number | null;
  /** GH-010: a review of this commit was created since; the check is retired and points to it, without a button. */
  reviewedIn?: string | null;
}

/**
 * GH-010: the neutral check of a commit that the repository's triggers did not review. It says why and carries a
 * **Run review** button: a press by someone who may approve starts the review of exactly this commit (AUTHZ-010).
 */
export function renderNotReviewedCheck(input: NotReviewedCheckInput): CheckOutput {
  const sha7 = shortSha(input.headSha);
  if (input.reviewedIn) {
    const url = reviewLink(input.reviewedIn, input);
    return {
      status: 'completed',
      conclusion: 'neutral',
      title: 'Reviewed in the Yomorai check',
      summary: `A review of commit ${code(sha7)} was started after this check was written; its own Yomorai check shows it.` + (url ? '\n\n' + link('Open the review in the dashboard', url) : ''),
      // An empty list removes the Run review button.
      actions: [],
    };
  }
  const why = input.reason ? (NOT_TRIGGERED[input.reason] ?? 'no trigger of this repository matched it') : 'no trigger of this repository matched it';
  const refused = input.refusal ? `\n\n**Not started:** ${md(input.refusal.actor, 60)} pressed **Run review**, but ${md(input.refusal.message, 400)}` : '';
  return {
    status: 'completed',
    conclusion: 'neutral',
    title: `Not reviewed yet: ${sha7}`,
    summary:
      [
        `Yomorai has not reviewed commit ${code(sha7)}: ${why}.`,
        '',
        'To review it now, someone with permission to approve reviews can do one of the following:',
        '',
        `- Press **Run review** on this check.`,
        `- Comment ${code('/yomorai review')} on the pull request.`,
        '',
        `Either one approves exactly this commit (${code(input.headSha, 64)}) and starts the review.`,
      ].join('\n') + refused,
    actions: [{ label: 'Run review', description: 'Review this commit now', identifier: runActionIdentifier(input.headSha, input.prNumber) }],
  };
}
