import type { RequestReviewResult } from '@yomorai/core';
import type { ReviewState, StartReviewResponse } from '@yomorai/schemas';

/**
 * DASH-010: what a request for a review did, in the words the dashboard shows. Every answer names the outcome:
 * the review started, it waits for a maintainer (and why), or a review of the head was already queued or running.
 * `state` is the review's state after the host acted on the request (it may have started it).
 */
export function startReviewResponse(result: Extract<RequestReviewResult, { ok: true }>, headSha: string, state: ReviewState): StartReviewResponse {
  const commit = headSha.slice(0, 7);
  const base = { reviewId: result.reviewId, created: result.created, state, rerun: result.rerun };
  if (state === 'pending_approval') {
    const why = result.waiting ? ' ' + result.waiting.message : '';
    return {
      ...base,
      outcome: 'waiting_for_approval',
      message: (result.created ? 'A new review of ' + commit + ' was created and is' : 'The review of ' + commit + ' is') + ' waiting for a maintainer to approve it.' + why,
    };
  }
  if (result.created || result.approved) {
    return { ...base, outcome: 'started', message: (result.rerun ? 'Reviewing ' + commit + ' again' : 'The review of ' + commit + ' started') + (state === 'queued' ? ' (queued).' : '.') };
  }
  return { ...base, outcome: 'already_running', message: 'A review of ' + commit + ' is already ' + state.replace(/_/g, ' ') + '; nothing new was started.' };
}
