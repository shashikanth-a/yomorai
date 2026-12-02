/**
 * Publication to GitHub (GH-001, GH-002). The engine calls this only with the
 * coordinator's permit; this module holds no credentials of its own (GH-003).
 */
import type { GitHubPort } from '@yomorai/core';
import type { Publisher } from '@yomorai/engine';
import { renderCheck } from './check.ts';
import { renderComment, type FindingImages } from './comment.ts';
import type { CommentImageRef, ReviewReport } from '@yomorai/schemas';
import { reviewLink, type LinkOptions } from './markdown.ts';

export const CHECK_NAME = 'Yomorai';
/** Marker of the one consolidated comment per pull request. */
export const COMMENT_MARKER = 'review';
export const checkExternalId = (reviewId: string): string => 'yomorai:' + reviewId;

export interface PublisherOptions {
  /** Base URL of the dashboard; evidence links are added when it is set. */
  dashboardUrl?: string | null;
  /** Overrides how a review's dashboard URL is built. */
  reviewUrlFor?: (reviewId: string) => string | null;
  checkName?: string;
  /**
   * GH-008: the capability URL of a stored crop. Absent: the comment has links only. A crop whose URL cannot
   * be made is left out; without a preview URL the finding has no images.
   */
  imageUrlFor?: (ref: CommentImageRef) => Promise<string | null>;
}

async function imagesOf(report: ReviewReport, urlFor: PublisherOptions['imageUrlFor']): Promise<Record<string, FindingImages> | null> {
  if (!urlFor || !report.commentImages?.length) return null;
  const out: Record<string, FindingImages> = {};
  for (const c of report.commentImages) {
    const preview = await urlFor(c.preview);
    if (!preview) continue;
    out[c.findingId] = { preview, production: c.production ? await urlFor(c.production) : null };
  }
  return out;
}

/** A `Publisher` that upserts the check run on the reviewed SHA and the single comment on the pull request. */
export function publisher(github: GitHubPort, opts: PublisherOptions = {}): Publisher {
  return async ({ report, reviewId, target, partial, interim, enrichment, spend }) => {
    const links: LinkOptions = { dashboardUrl: opts.dashboardUrl ?? null, reviewUrl: opts.reviewUrlFor?.(reviewId) ?? null, repository: target.repository };
    const comment = async () => {
      const images = await imagesOf(report, opts.imageUrlFor);
      return github.upsertComment(
        target.repository,
        target.prNumber,
        COMMENT_MARKER,
        renderComment(partial && !report.partial ? { ...report, partial: true } : report, { ...links, ...(spend ? { spend } : {}), ...(images ? { images } : {}) }),
      );
    };
    // LIFE-015, GH-005: the edit after the verdict adds visual descriptions to the comment and never touches the check run.
    if (enrichment) return void (await comment());
    // PERF-006: an interim publication shows the results so far on the same check run, without a conclusion.
    const check = renderCheck(report, { state: interim ? 'running' : 'succeeded', partial }, { ...links, ...(interim ? { interim: true } : {}) });
    const detailsUrl = reviewLink(reviewId, links);
    await github.upsertCheckRun({
      repository: target.repository,
      headSha: target.headSha,
      name: opts.checkName ?? CHECK_NAME,
      externalId: checkExternalId(reviewId),
      status: check.status,
      ...(check.conclusion ? { conclusion: check.conclusion } : {}),
      title: check.title,
      summary: check.summary,
      ...(check.text === undefined ? {} : { text: check.text }),
      ...(check.actions ? { actions: check.actions } : {}),
      ...(detailsUrl ? { detailsUrl } : {}),
    });
    // BUDGET-008: the cost footer only when the repository turned it on (the engine passes `spend` then).
    await comment();
  };
}
